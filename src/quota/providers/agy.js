/**
 * Antigravity（agy）额度（只读）。
 *
 * 优先复用一个常驻的 `agy acp` 子进程，通过 ACP JSON-RPC stdio 发送 `/usage`
 * （不跑模型、0 token，预热一次约 3 秒，后续每次约 0.3–0.5 秒；空闲 12 小时自动退出）。
 * 启动时固定 `TZ=UTC` 确保重置时间无歧义，并在 macOS 上隔离 `--gemini-dir` 到临时目录
 * 避免向 `~/.gemini/antigravity-cli/conversations/` 堆积会话库。
 * 常驻进程不可用、失败或冷却期内，回退到单次 `agy -p "/quota" --output-format json`，
 * 再失败则回退到 cloudcode HTTP（`retrieveUserQuotaSummary` + `retrieveUserQuota` 并发，
 * 需带 `User-Agent: antigravity`）。
 *
 * HTTP 回退路径的凭据来自 macOS 钥匙串（service `gemini` / account `antigravity`），
 * 过期时若配置了 `ANTIGRAVITY_OAUTH_CLIENT_SECRET` 则用 OAuth 刷新，结果只留在进程内，
 * 不回写钥匙串；未配置时提示重新打开 `agy` 登录刷新。
 *
 * @module dsh-acp-client/quota/agy
 */

import { execFile, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSpawnCommand } from "../../protocol/launch-command.js";
import { clampPercent, parseExpiresAt, parseRetryAfterMs, refreshError } from "../shared.js";

/** cloudcode：第三方模型额度（周 + 5 小时）。 */
const QUOTA_SUMMARY_URL = "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary";
/** cloudcode：Gemini 模型各自的 5 小时余额。 */
const USER_QUOTA_URL = "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota";

const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const DEFAULT_CLIENT_ID = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";

const KEYCHAIN_SERVICE = "gemini";
const KEYCHAIN_ACCOUNT = "antigravity";
const KEYCHAIN_PREFIX = "go-keyring-base64:";

const ACCESS_TOKEN_ENV = "ANTIGRAVITY_ACCESS_TOKEN";
const REFRESH_TOKEN_ENV = "ANTIGRAVITY_REFRESH_TOKEN";
const OAUTH_CLIENT_ID_ENV = "ANTIGRAVITY_OAUTH_CLIENT_ID";
const OAUTH_CLIENT_SECRET_ENV = "ANTIGRAVITY_OAUTH_CLIENT_SECRET";
const BIN_ENV = "AGY_BIN";

const REQUEST_TIMEOUT_MS = 8_000;
const CLI_TIMEOUT_MS = 15_000;
const RESIDENT_QUERY_TIMEOUT_MS = 10_000;
const RESIDENT_IDLE_TTL_MS = 12 * 60 * 60 * 1000;
const RESIDENT_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;
const RESIDENT_KILL_GRACE_MS = 2_000;
const MAX_RESIDENT_BUFFER_BYTES = 2 * 1024 * 1024;
const HTTP_FALLBACK_BUDGET_MS = 12_000;
const REFRESH_SKEW_MS = 60 * 1000;
const CLI_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;

/** 进程内缓存刷新后的 token，钥匙串永远不写。 */
let cachedCredential;
/** CLI 失败后短期内只走 HTTP，避免超时的 agy 进程被反复拉起。 */
let cliFailedAt = 0;
let cliLastError;
/** 正在跑的 CLI 刷新，避免并发请求重复拉起 agy。 */
let cliInflight;
/** 常驻 agy acp 进程失败时间戳与退出钩子标记。 */
let residentFailedAt = 0;
let residentExitHookBound = false;

const OS_ENV_ALLOW = [
  /^PATH$/i,
  /^HOME$/i,
  /^USER$/i,
  /^LOGNAME$/i,
  /^SHELL$/i,
  /^TMPDIR$/i,
  /^TEMP$/i,
  /^TMP$/i,
  /^LANG$/i,
  /^LC_[A-Z0-9_]+$/i,
  /^TZ$/i,
  /^XDG_[A-Z_]+$/i,
  /^SystemRoot$/i,
  /^SystemDrive$/i,
  /^COMSPEC$/i,
  /^PATHEXT$/i,
  /^USERPROFILE$/i,
  /^APPDATA$/i,
  /^LOCALAPPDATA$/i,
  /^PROGRAMDATA$/i,
  /^PROGRAMFILES(?:\(X86\))?$/i,
  /^HOMEDRIVE$/i,
  /^HOMEPATH$/i,
];

const AGY_ENV_ALLOW = [
  ...OS_ENV_ALLOW,
  /^NODE_EXTRA_CA_CERTS$/i,
  /^HTTPS?_PROXY$/i,
  /^ALL_PROXY$/i,
  /^NO_PROXY$/i,
  /^(?:AGY|ANTIGRAVITY|GOOGLE|GEMINI)_/i,
];

export function agySubprocessEnv(source = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(source || {})) {
    if (value === undefined) continue;
    if (AGY_ENV_ALLOW.some((re) => re.test(key))) env[key] = value;
  }
  return env;
}

function minimalOsEnv(source = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(source || {})) {
    if (value === undefined) continue;
    if (OS_ENV_ALLOW.some((re) => re.test(key))) env[key] = value;
  }
  return env;
}

/**
 * 跑一个短命令并保证在 `timeout` 后 settle：
 * execFile 自带的 timeout 只发 SIGTERM，且要等 stdio 全部关闭才回调；
 * 子进程忽略信号或留下继承管道的孙进程时会永远挂住，连带让 agy 永远 pending。
 * 这里超时直接 SIGKILL 并立即 reject。
 */
export function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const timeoutMs = typeof options.timeout === "number" && options.timeout > 0
      ? options.timeout
      : REQUEST_TIMEOUT_MS;
    const { timeout: _timeout, ...execOptions } = options;
    let settled = false;
    let timer;
    let child;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    try {
      const execEnv = execOptions.env ?? agySubprocessEnv(process.env);
      const resolved = resolveSpawnCommand(command, args, execEnv);
      child = execFile(resolved.command, resolved.args, {
        maxBuffer: 1024 * 1024,
        ...execOptions,
        env: execEnv,
        timeout: 0,
        ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      }, (error, stdout) => {
        if (error !== null) {
          finish(reject, error);
          return;
        }
        finish(resolve, stdout);
      });
    } catch (error) {
      finish(reject, error);
      return;
    }
    timer = setTimeout(() => {
      if (settled) return;
      const error = new Error(`${command} timed out after ${timeoutMs}ms`);
      error.code = "ETIMEDOUT";
      error.killed = true;
      try { child.kill("SIGKILL"); } catch {}
      finish(reject, error);
    }, timeoutMs);
    timer.unref?.();
  });
}

/* -------------------------------------------------------------------------
 * CLI
 * ---------------------------------------------------------------------- */

/** CLI 候选：显式覆盖 → PATH 里的 agy → 默认安装位置。 */
export function agyCandidates(env = process.env, home = homedir()) {
  const list = [];
  const override = typeof env[BIN_ENV] === "string" ? env[BIN_ENV].trim() : "";
  if (override !== "") list.push(override);
  list.push("agy", join(home, ".local/bin", "agy"), join(home, ".local/bin", "agy.real"));
  return [...new Set(list)];
}

function windowKind(window) {
  const text = typeof window === "string" ? window.toLowerCase() : "";
  if (text === "5h" || text.includes("five") || /\b5[\s-]?h(?:our)?\b/.test(text)) return "5h";
  if (text.includes("week")) return "week";
  if (text.includes("month")) return "month";
  if (text.includes("day")) return "day";
  return "span";
}

function shortGroupName(name) {
  if (typeof name !== "string") return "";
  return name.replace(/\s+models?$/iu, "").trim();
}

function resetToMs(value) {
  if (typeof value !== "string" || value === "") return undefined;
  const ms = Date.parse(value);
  // 上游用 1970 表示「这个窗口当前没有重置时间」。
  return Number.isFinite(ms) && ms > Date.UTC(2000, 0, 1) ? ms : undefined;
}

/** `/quota` 的 JSON 输出 → 芯片窗口（保持组内「周在前、5 小时在后」的顺序）。 */
export function parseCliQuota(text) {
  let document;
  try {
    document = JSON.parse(text);
  } catch {
    throw new Error("quota command did not return JSON");
  }
  if (document === null || typeof document !== "object") throw new Error("unexpected quota payload");
  if (typeof document.status === "string" && document.status !== "SUCCESS") {
    throw new Error(`quota command status ${document.status}`);
  }
  const groups = document.command && document.command.data && Array.isArray(document.command.data.groups)
    ? document.command.data.groups
    : [];
  const windows = [];
  for (const group of groups) {
    if (group === null || typeof group !== "object") continue;
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    for (const bucket of buckets) {
      if (bucket === null || typeof bucket !== "object") continue;
      // 周限额用尽时 5 小时窗口会被标成 disabled（「does not currently apply」），
      // 既没有重置时间也不是真的用掉 0%，别当成一条窗口显示。
      if (bucket.disabled === true) continue;
      if (typeof bucket.remaining_fraction !== "number" || !Number.isFinite(bucket.remaining_fraction)) continue;
      const resetsAtMs = resetToMs(bucket.reset_time);
      windows.push({
        kind: windowKind(bucket.window),
        remainingPercent: clampPercent(bucket.remaining_fraction * 100),
        ...resetsAtMs === undefined ? {} : { resetsAtMs },
        group: shortGroupName(group.name),
      });
    }
  }
  if (windows.length === 0) throw new Error("quota command returned no windows");
  return { status: "ok", windows };
}

function isMissingBinaryError(error) {
  const code = error && typeof error === "object" ? error.code : undefined;
  return code === "ENOENT" || code === "EACCES" || code === "ENOTDIR";
}

export async function loadFromCli(runner = run, candidates = agyCandidates()) {
  let lastError;
  for (const command of candidates) {
    let stdout;
    const logDir = mkdtempSync(join(tmpdir(), "dsh-quota-agy-"));
    try {
      try { chmodSync(logDir, 0o700); } catch {}
      stdout = await runner(command, [
        "-p", "/quota",
        "--output-format", "json",
        // 别往用户的 ~/.gemini/antigravity-cli/log 里一次次堆日志。
        "--log-file", join(logDir, "agy.log"),
      ], {
        timeout: CLI_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        cwd: tmpdir(),
        env: agySubprocessEnv(process.env),
      });
    } catch (error) {
      lastError = error;
      // 只有二进制不存在/不可执行时才试下一个候选，避免对同一程序超时重试 3 遍（最长 120s）。
      if (isMissingBinaryError(error)) continue;
      break;
    } finally {
      try { rmSync(logDir, { recursive: true, force: true }); } catch {}
    }
    return parseCliQuota(stdout);
  }
  throw lastError ?? new Error("Antigravity CLI not found");
}

/* -------------------------------------------------------------------------
 * 常驻 ACP `/usage` 客户端
 * ---------------------------------------------------------------------- */

function parseUsageResetTime(raw) {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  // 拒绝 CST 等有歧义的时区缩写，只接受 UTC/GMT/Z 或显式数字偏移。
  const utcMatch = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)\s*(?:UTC|GMT|Z)$/i.exec(trimmed);
  if (utcMatch !== null) {
    const time = utcMatch[2].length === 5 ? `${utcMatch[2]}:00` : utcMatch[2];
    return resetToMs(`${utcMatch[1]}T${time}Z`);
  }
  const offsetMatch = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)\s*([+-]\d{2}:?\d{2})$/.exec(trimmed);
  if (offsetMatch !== null) {
    const time = offsetMatch[2].length === 5 ? `${offsetMatch[2]}:00` : offsetMatch[2];
    const offset = offsetMatch[3].includes(":")
      ? offsetMatch[3]
      : `${offsetMatch[3].slice(0, 3)}:${offsetMatch[3].slice(3)}`;
    return resetToMs(`${offsetMatch[1]}T${time}${offset}`);
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
    return resetToMs(trimmed);
  }
  return undefined;
}

/** 解析 `agy acp` 的 `/usage` Markdown 输出 → `{ status: "ok", windows }`。 */
export function parseAcpUsage(text) {
  if (typeof text !== "string" || text.trim() === "") {
    throw new Error("usage response is empty");
  }
  const lines = text.split(/\r?\n/);
  let inQuota = false;
  let currentGroup = "";
  const windows = [];
  for (const line of lines) {
    const heading = /^###\s+(.+?)\s*$/.exec(line);
    if (heading !== null) {
      inQuota = heading[1].toLowerCase() === "quota";
      currentGroup = "";
      continue;
    }
    if (!inQuota) continue;
    const groupMatch = /^-\s+\*\*(.+?)\*\*\s*$/.exec(line);
    if (groupMatch !== null) {
      currentGroup = shortGroupName(groupMatch[1]);
      continue;
    }
    const itemMatch = /^\s+-\s+([^:]+):\s*(\d+(?:\.\d+)?)%(?:\s*\(resets\s+([^)]+)\))?/i.exec(line);
    if (itemMatch === null) continue;
    const percent = Number(itemMatch[2]);
    if (!Number.isFinite(percent)) continue;
    const resetsAtMs = itemMatch[3] !== undefined ? parseUsageResetTime(itemMatch[3]) : undefined;
    windows.push({
      kind: windowKind(itemMatch[1].trim()),
      remainingPercent: clampPercent(percent),
      ...(resetsAtMs === undefined ? {} : { resetsAtMs }),
      group: currentGroup,
    });
  }
  if (windows.length === 0) throw new Error("usage response returned no quota windows");
  return { status: "ok", windows };
}

function makeTimeoutError(message) {
  const err = new Error(message);
  err.code = "ETIMEDOUT";
  err.killed = true;
  return err;
}

export function createAgyResidentClient(options = {}) {
  const spawner = options.spawner ?? spawn;
  const candidatesOf = options.candidatesOf ?? (() => agyCandidates());
  const envOf = options.envOf ?? (() => ({ ...agySubprocessEnv(process.env), TZ: "UTC" }));
  const platform = options.platform ?? process.platform;
  const startupTimeoutMs = typeof options.startupTimeoutMs === "number" && options.startupTimeoutMs > 0
    ? options.startupTimeoutMs
    : CLI_TIMEOUT_MS;
  const queryTimeoutMs = typeof options.queryTimeoutMs === "number" && options.queryTimeoutMs > 0
    ? options.queryTimeoutMs
    : RESIDENT_QUERY_TIMEOUT_MS;
  const idleTtlMs = typeof options.idleTtlMs === "number" && options.idleTtlMs >= 0
    ? options.idleTtlMs
    : RESIDENT_IDLE_TTL_MS;
  const killGraceMs = typeof options.killGraceMs === "number" && options.killGraceMs >= 0
    ? options.killGraceMs
    : RESIDENT_KILL_GRACE_MS;

  let proc = null;
  let stateDir = null;
  let sessionId = null;
  let ready = false;
  let nextId = 1;
  let stdoutBuf = "";
  let stderrTail = "";
  let idleTimer = null;
  let killTimer = null;
  let startPromise = null;
  let queryPromise = null;
  let activeUsage = null;
  const pending = new Map();

  const clearIdleTimer = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const clearKillTimer = () => {
    if (killTimer !== null) {
      clearTimeout(killTimer);
      killTimer = null;
    }
  };

  const removeStateDir = (dir) => {
    if (!dir) return;
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  };

  const rejectAllPending = (error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };

  const scheduleIdleDispose = () => {
    clearIdleTimer();
    if (idleTtlMs <= 0 || proc === null || !ready) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (queryPromise === null && pending.size === 0) dispose();
    }, idleTtlMs);
    idleTimer.unref?.();
  };

  const handleClose = (targetProc, targetDir, code, signal) => {
    if (proc === targetProc) {
      clearIdleTimer();
      clearKillTimer();
      proc = null;
      stateDir = null;
      sessionId = null;
      ready = false;
      activeUsage = null;
      stdoutBuf = "";
      const detail = stderrTail.trim();
      stderrTail = "";
      const suffix = detail !== "" ? `: ${detail}` : "";
      const reason = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
      rejectAllPending(new Error(`agy acp exited (${reason})${suffix}`));
    }
    removeStateDir(targetDir);
  };

  const abortWithError = (error) => {
    rejectAllPending(error);
    dispose({ immediate: true });
  };

  function dispose({ immediate = false } = {}) {
    clearIdleTimer();
    clearKillTimer();
    const targetProc = proc;
    const targetDir = stateDir;
    proc = null;
    stateDir = null;
    sessionId = null;
    ready = false;
    activeUsage = null;
    stdoutBuf = "";
    stderrTail = "";
    rejectAllPending(new Error("agy acp client disposed"));
    if (targetProc !== null) {
      try { targetProc.stdin?.end(); } catch {}
      if (immediate) {
        try { targetProc.kill("SIGKILL"); } catch {}
        removeStateDir(targetDir);
      } else {
        try { targetProc.kill("SIGTERM"); } catch {}
        killTimer = setTimeout(() => {
          killTimer = null;
          try { targetProc.kill("SIGKILL"); } catch {}
          removeStateDir(targetDir);
        }, killGraceMs);
        killTimer.unref?.();
      }
    } else if (targetDir) {
      removeStateDir(targetDir);
    }
  }

  const handleMessage = (msg) => {
    if (msg === null || typeof msg !== "object") return;
    if (msg.id !== undefined && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error !== undefined && msg.error !== null) {
        const message = typeof msg.error.message === "string" && msg.error.message !== ""
          ? msg.error.message
          : JSON.stringify(msg.error);
        entry.reject(new Error(`agy acp RPC error: ${message}`));
        return;
      }
      entry.resolve(msg.result);
      return;
    }
    if (msg.method === "session/update") {
      if (activeUsage === null) return;
      const update = msg.params && msg.params.update;
      if (!update || typeof update !== "object") return;
      const kind = update.sessionUpdate;
      if (kind === "tool_call" || kind === "agent_thought_chunk") {
        abortWithError(new Error(`unexpected ACP update during /usage: ${kind}`));
        return;
      }
      if (kind === "agent_message_chunk" && update.content && typeof update.content.text === "string") {
        activeUsage.chunks.push(update.content.text);
      }
      return;
    }
    if (msg.id !== undefined && typeof msg.method === "string") {
      // 查额度期间不应出现任何服务端发起的交互请求（例如权限询问）。
      abortWithError(new Error(`unexpected ACP server request during /usage: ${msg.method}`));
    }
  };

  const handleStdout = (chunk) => {
    stdoutBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (Buffer.byteLength(stdoutBuf, "utf8") > MAX_RESIDENT_BUFFER_BYTES) {
      abortWithError(new Error("agy acp stdout buffer exceeded limit"));
      return;
    }
    let idx;
    while ((idx = stdoutBuf.indexOf("\n")) >= 0) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (line === "") continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      handleMessage(msg);
      if (proc === null) return;
    }
  };

  const sendRpc = (method, params, timeoutMs) => {
    const targetProc = proc;
    if (targetProc === null || !targetProc.stdin || targetProc.stdin.destroyed) {
      return Promise.reject(new Error("agy acp process is not running"));
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        const err = makeTimeoutError(`agy acp ${method} timed out after ${timeoutMs}ms`);
        reject(err);
        dispose({ immediate: true });
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      try {
        targetProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  };

  const spawnAndHandshake = async (command, deadlineMs) => {
    const dir = mkdtempSync(join(tmpdir(), "dsh-quota-agy-acp-"));
    try { chmodSync(dir, 0o700); } catch {}
    const args = [
      "acp",
      ...(platform === "darwin" ? ["--gemini-dir", join(dir, ".gemini"), "--app-data-dir", "quota"] : []),
      "--disable-telemetry",
      "--include-default-customizations=false",
      "--log-file", join(dir, "acp.log"),
      "--cli_log_file", join(dir, "cli.log"),
    ];
    let child;
    let spawnErr;
    try {
      const execEnv = envOf();
      const resolved = resolveSpawnCommand(command, args, execEnv);
      child = spawner(resolved.command, resolved.args, {
        cwd: dir,
        env: execEnv,
        stdio: ["pipe", "pipe", "pipe"],
        ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
    } catch (error) {
      removeStateDir(dir);
      throw error;
    }
    proc = child;
    stateDir = dir;
    sessionId = null;
    ready = false;
    stdoutBuf = "";
    stderrTail = "";

    const earlyError = new Promise((_, reject) => {
      child.once("error", (err) => {
        spawnErr = err;
        reject(err);
        if (proc === child) {
          handleClose(child, dir, null, null);
        } else {
          removeStateDir(dir);
        }
      });
    });
    child.stdin?.on("error", () => {});
    child.stdout?.on("data", (chunk) => {
      if (proc === child) handleStdout(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      if (proc !== child) return;
      stderrTail += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (stderrTail.length > 512) stderrTail = stderrTail.slice(-512);
    });
    child.once("close", (code, signal) => {
      handleClose(child, dir, code, signal);
    });

    try {
      const remaining = () => Math.max(1, deadlineMs - Date.now());
      await Promise.race([
        earlyError,
        sendRpc("initialize", { protocolVersion: 1, clientCapabilities: {} }, remaining()),
      ]);
      const created = await Promise.race([
        earlyError,
        sendRpc("session/new", { cwd: dir, mcpServers: [] }, remaining()),
      ]);
      const sid = created && typeof created.sessionId === "string" ? created.sessionId : "";
      if (sid === "") throw new Error("agy acp session/new did not return sessionId");
      sessionId = sid;
      ready = true;
    } catch (error) {
      const err = spawnErr ?? error;
      if (proc === child) dispose({ immediate: true });
      else removeStateDir(dir);
      throw err;
    }
  };

  const ensureReady = () => {
    if (ready && proc !== null && sessionId !== null) return Promise.resolve();
    if (startPromise !== null) return startPromise;
    const deadlineMs = Date.now() + startupTimeoutMs;
    const pendingStart = (async () => {
      let lastError;
      for (const command of candidatesOf()) {
        try {
          await spawnAndHandshake(command, deadlineMs);
          return;
        } catch (error) {
          lastError = error;
          if (isMissingBinaryError(error)) continue;
          break;
        }
      }
      throw lastError ?? new Error("Antigravity CLI not found");
    })().finally(() => {
      if (startPromise === pendingStart) startPromise = null;
    });
    startPromise = pendingStart;
    return pendingStart;
  };

  const runUsageOnce = async () => {
    clearIdleTimer();
    const wasReady = ready && proc !== null && sessionId !== null;
    try {
      await ensureReady();
      activeUsage = { chunks: [] };
      await sendRpc("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "/usage" }],
      }, queryTimeoutMs);
      const text = activeUsage.chunks.join("");
      activeUsage = null;
      const parsed = parseAcpUsage(text);
      scheduleIdleDispose();
      return parsed;
    } catch (error) {
      activeUsage = null;
      if (wasReady && error && error.code !== "ETIMEDOUT") {
        dispose({ immediate: true });
        await ensureReady();
        activeUsage = { chunks: [] };
        try {
          await sendRpc("session/prompt", {
            sessionId,
            prompt: [{ type: "text", text: "/usage" }],
          }, queryTimeoutMs);
          const text = activeUsage.chunks.join("");
          activeUsage = null;
          const parsed = parseAcpUsage(text);
          scheduleIdleDispose();
          return parsed;
        } catch (retryError) {
          activeUsage = null;
          throw retryError;
        }
      }
      throw error;
    }
  };

  const query = () => {
    if (queryPromise !== null) return queryPromise;
    const p = runUsageOnce().finally(() => {
      if (queryPromise === p) queryPromise = null;
    });
    queryPromise = p;
    return p;
  };

  return { query, dispose };
}

const defaultResidentClient = createAgyResidentClient();

function bindResidentExitHook() {
  if (residentExitHookBound) return;
  residentExitHookBound = true;
  try {
    process.once("exit", () => {
      defaultResidentClient.dispose({ immediate: true });
    });
  } catch {}
}

export function disposeAgyResident(options) {
  defaultResidentClient.dispose(options);
}

async function loadFromResidentOrCli(now = () => Date.now(), force = false) {
  const t = now();
  const inCooldown = !force && residentFailedAt !== 0 && t >= residentFailedAt && t - residentFailedAt < RESIDENT_FAILURE_COOLDOWN_MS;
  if (!inCooldown) {
    bindResidentExitHook();
    try {
      const value = await defaultResidentClient.query();
      residentFailedAt = 0;
      return value;
    } catch (error) {
      residentFailedAt = now();
      if ((error && error.code === "ETIMEDOUT") || isMissingBinaryError(error)) {
        throw error;
      }
    }
  }
  return loadFromCli();
}

/* -------------------------------------------------------------------------
 * HTTP 兜底
 * ---------------------------------------------------------------------- */

/** 解出钥匙串里的 JSON（`go-keyring-base64:` 包装或裸 JSON）。 */
export function decodeKeychainValue(text) {
  if (typeof text !== "string") return undefined;
  let raw = text.trim();
  if (raw === "") return undefined;
  if (raw.startsWith(KEYCHAIN_PREFIX)) {
    try {
      raw = Buffer.from(raw.slice(KEYCHAIN_PREFIX.length), "base64").toString("utf8");
    } catch {
      return undefined;
    }
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** 把钥匙串文档压成一份可用的凭据。 */
export function parseCredentialDocument(document) {
  const token = document && typeof document.token === "object" && document.token !== null
    ? document.token
    : document;
  if (token === null || typeof token !== "object") return undefined;
  const accessToken = typeof token.access_token === "string" && token.access_token !== ""
    ? token.access_token
    : typeof token.accessToken === "string" && token.accessToken !== "" ? token.accessToken : undefined;
  if (accessToken === undefined) return undefined;
  const refreshToken = typeof token.refresh_token === "string" && token.refresh_token !== ""
    ? token.refresh_token
    : typeof token.refreshToken === "string" && token.refreshToken !== "" ? token.refreshToken : undefined;
  const expiresAtMs = parseExpiresAt(token.expiry);
  return {
    accessToken,
    ...refreshToken === undefined ? {} : { refreshToken },
    ...expiresAtMs === 0 ? {} : { expiresAtMs },
  };
}

/**
 * 合并本机读到的凭据与进程内刷新缓存。
 * - 本机已登出（`stored === undefined`）时不能继续用旧缓存；
 * - 只有同一登录态（相同 refreshToken）且缓存更晚到期时才沿用缓存。
 */
export function selectCredential(stored, cached) {
  if (stored === undefined) return undefined;
  if (cached === undefined) return stored;
  const cachedOrigin = cached.originRefreshToken ?? cached.refreshToken;
  const sameSession = stored.refreshToken !== undefined && cachedOrigin !== undefined
    ? stored.refreshToken === cachedOrigin
    : stored.accessToken === cached.accessToken;
  if (!sameSession) return stored;
  return (cached.expiresAtMs ?? 0) > (stored.expiresAtMs ?? 0) ? cached : stored;
}

async function readKeychainCredential(timeoutMs = REQUEST_TIMEOUT_MS) {
  if (process.platform !== "darwin") return undefined;
  let text;
  try {
    text = await run("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"], {
      env: minimalOsEnv(process.env),
      timeout: timeoutMs,
    });
  } catch {
    return undefined;
  }
  return parseCredentialDocument(decodeKeychainValue(text));
}

/** 本机登录态：环境变量优先，其次 macOS 钥匙串。 */
async function readCredential(timeoutMs = REQUEST_TIMEOUT_MS) {
  const envToken = process.env[ACCESS_TOKEN_ENV];
  if (typeof envToken === "string" && envToken.trim() !== "") {
    const envRefresh = process.env[REFRESH_TOKEN_ENV];
    return {
      accessToken: envToken.trim(),
      ...typeof envRefresh === "string" && envRefresh.trim() !== "" ? { refreshToken: envRefresh.trim() } : {},
    };
  }
  return readKeychainCredential(timeoutMs);
}

export async function refreshAccess(credential, fetcher, env = process.env, now = () => Date.now(), timeoutMs = REQUEST_TIMEOUT_MS) {
  if (credential.refreshToken === undefined) {
    throw refreshError("Antigravity session expired — open agy to sign in again", "auth");
  }
  const clientSecret = typeof env[OAUTH_CLIENT_SECRET_ENV] === "string" ? env[OAUTH_CLIENT_SECRET_ENV].trim() : "";
  if (clientSecret === "") {
    throw refreshError("Antigravity session expired — open agy to refresh, or set ANTIGRAVITY_OAUTH_CLIENT_SECRET", "config");
  }
  const clientIdOverride = typeof env[OAUTH_CLIENT_ID_ENV] === "string" ? env[OAUTH_CLIENT_ID_ENV].trim() : "";
  const clientId = clientIdOverride !== "" ? clientIdOverride : DEFAULT_CLIENT_ID;
  let response;
  try {
    response = await fetcher(OAUTH_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "refresh_token",
        refresh_token: credential.refreshToken,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw refreshError(`Antigravity token refresh failed: ${error && error.message ? error.message : error}`, "transient");
  }
  const body = await response.json().catch(() => ({}));
  const accessToken = typeof body.access_token === "string" ? body.access_token.trim() : "";
  const expiresIn = body.expires_in;
  if (!response.ok || accessToken === "" || typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    const kind = response.status === 400 || response.status === 401 ? "auth" : "transient";
    throw refreshError(`Antigravity token refresh failed (HTTP ${response.status})`, kind);
  }
  const next = {
    ...credential,
    accessToken,
    expiresAtMs: now() + expiresIn * 1000,
    originRefreshToken: credential.originRefreshToken ?? credential.refreshToken,
  };
  const refreshedToken = typeof body.refresh_token === "string" ? body.refresh_token.trim() : "";
  if (refreshedToken !== "") next.refreshToken = refreshedToken;
  cachedCredential = next;
  return next;
}

async function postJson(url, token, fetcher, timeoutMs = REQUEST_TIMEOUT_MS) {
  const response = await fetcher(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      // 上游按 UA 认客户端；少了它一律 403「no valid license」。
      "User-Agent": "antigravity",
    },
    body: "{}",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, body, retryAfterMs: parseRetryAfterMs(response.headers) };
}

/** 第三方组（Claude / GPT）的周 + 5 小时。 */
export function parseQuotaSummary(body) {
  const groups = body && Array.isArray(body.groups) ? body.groups : [];
  const windows = [];
  for (const group of groups) {
    if (group === null || typeof group !== "object") continue;
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    for (const bucket of buckets) {
      if (bucket === null || typeof bucket !== "object") continue;
      if (bucket.disabled === true) continue;
      // 缺字段和 0 是两回事：null 不能被 Number() 当成 0% 剩余。
      if (typeof bucket.remainingFraction !== "number" || !Number.isFinite(bucket.remainingFraction)) continue;
      const resetsAtMs = resetToMs(bucket.resetTime);
      windows.push({
        kind: windowKind(bucket.window),
        remainingPercent: clampPercent(bucket.remainingFraction * 100),
        ...resetsAtMs === undefined ? {} : { resetsAtMs },
        group: shortGroupName(group.displayName),
      });
    }
  }
  return windows;
}

/** 超过 6 小时后才重置的 Gemini 桶视为周限额（5h 窗口含时钟偏差不会超过 6 小时）。 */
const FIVE_HOUR_MAX_MS = 6 * 60 * 60 * 1000;
const REAL_CLOCK_EPOCH_MS = Date.UTC(2000, 0, 1);

function inferGeminiWindowKind(resetsAtMs, nowMs) {
  if (typeof nowMs === "number" && Number.isFinite(nowMs) && nowMs > REAL_CLOCK_EPOCH_MS
    && typeof resetsAtMs === "number" && Number.isFinite(resetsAtMs)) {
    return resetsAtMs - nowMs > FIVE_HOUR_MAX_MS ? "week" : "5h";
  }
  return "5h";
}

/** Gemini 组：`retrieveUserQuota` 里 Gemini 模型最紧的那条当前瓶颈余额（可能是 5h 或周限额）。 */
export function parseGeminiQuota(body, nowMs = Date.now()) {
  const buckets = body && Array.isArray(body.buckets) ? body.buckets : [];
  let best;
  for (const bucket of buckets) {
    if (bucket === null || typeof bucket !== "object") continue;
    const model = typeof bucket.modelId === "string" ? bucket.modelId.toLowerCase() : "";
    if (model.startsWith("claude") || model.startsWith("gpt")) continue;
    if (typeof bucket.remainingFraction !== "number" || !Number.isFinite(bucket.remainingFraction)) continue;
    // 没有 resetTime 的是长期不消耗的辅助模型（tab 补全之类），不参与。
    const resetsAtMs = resetToMs(bucket.resetTime);
    if (resetsAtMs === undefined) continue;
    const fraction = bucket.remainingFraction;
    if (best === undefined || fraction < best.fraction) best = { fraction, resetsAtMs };
  }
  if (best === undefined) return undefined;
  return {
    kind: inferGeminiWindowKind(best.resetsAtMs, nowMs),
    remainingPercent: clampPercent(best.fraction * 100),
    resetsAtMs: best.resetsAtMs,
    group: "Gemini",
  };
}

async function loadFromHttp(fetcher, now = () => Date.now(), credentialReader = readCredential, budgetMs = HTTP_FALLBACK_BUDGET_MS) {
  const deadline = Date.now() + budgetMs;
  const nextTimeout = () => Math.min(REQUEST_TIMEOUT_MS, deadline - Date.now());
  const credTimeout = nextTimeout();
  if (credTimeout <= 0) return { status: "error", message: "quota HTTP timed out" };
  const stored = await credentialReader(credTimeout).catch(() => undefined);
  let credential = selectCredential(stored, cachedCredential);
  if (credential === undefined) {
    cachedCredential = undefined;
    return { status: "signed-out", noCredential: true };
  }
  if (credential === stored && cachedCredential !== undefined && cachedCredential !== stored) {
    cachedCredential = undefined;
  }
  let refreshAttempted = false;
  let lastRefreshError;
  const tryRefresh = async () => {
    if (refreshAttempted) return false;
    const stepTimeout = nextTimeout();
    if (stepTimeout <= 0) {
      lastRefreshError = refreshError("quota HTTP timed out", "transient");
      return false;
    }
    refreshAttempted = true;
    try {
      credential = await refreshAccess(credential, fetcher, process.env, now, stepTimeout);
      return true;
    } catch (error) {
      lastRefreshError = error;
      return false;
    }
  };
  if (credential.refreshToken !== undefined && credential.expiresAtMs !== undefined
    && credential.expiresAtMs - now() <= REFRESH_SKEW_MS) {
    // 刷新失败但旧 token 可能还没过期，继续试一次。
    await tryRefresh();
  }
  const fetchBoth = async () => {
    const stepTimeout = nextTimeout();
    if (stepTimeout <= 0) return [undefined, undefined];
    return Promise.all([
      postJson(QUOTA_SUMMARY_URL, credential.accessToken, fetcher, stepTimeout),
      postJson(USER_QUOTA_URL, credential.accessToken, fetcher, stepTimeout).catch(() => undefined),
    ]);
  };
  let [summary, userQuota] = await fetchBoth();
  if (summary === undefined) return { status: "error", message: "quota HTTP timed out" };
  if (!summary.ok && (summary.status === 401 || summary.status === 403)) {
    if (credential.refreshToken !== undefined && !refreshAttempted) {
      if (await tryRefresh()) {
        const retried = await fetchBoth();
        if (retried[0] === undefined) return { status: "error", message: "quota HTTP timed out" };
        [summary, userQuota] = retried;
      }
    }
    if (!summary.ok && (summary.status === 401 || summary.status === 403)) {
      if (lastRefreshError && (lastRefreshError.kind === "config" || lastRefreshError.kind === "transient")) {
        return { status: "error", message: lastRefreshError.message };
      }
      cachedCredential = undefined;
      return { status: "signed-out" };
    }
  }
  if (!summary.ok) {
    return {
      status: "error",
      message: `quota HTTP ${summary.status}`,
      statusCode: summary.status,
      ...(summary.retryAfterMs !== undefined ? { retryAfterMs: summary.retryAfterMs } : {}),
    };
  }
  const windows = parseQuotaSummary(summary.body);
  const gemini = userQuota && userQuota.ok ? parseGeminiQuota(userQuota.body, now()) : undefined;
  if (gemini !== undefined) windows.unshift(gemini);
  if (windows.length === 0) return { status: "error", message: "no quota windows returned" };
  return { status: "ok", windows };
}

function errorText(error) {
  return error && typeof error.message === "string" && error.message !== "" ? error.message : String(error);
}

function isCliAuthError(error) {
  const msg = errorText(error);
  return /\b(?:unauthenticated|unauthorized|not\s+logged\s+in|signed\s*out|login\s+required|auth(?:entication)?\s+required)\b|未登录/i.test(msg);
}

function isCliUnavailableError(error) {
  if (isMissingBinaryError(error)) return true;
  return /Antigravity CLI not found/i.test(errorText(error));
}

function runCli(now, cliLoader, force = false) {
  if (cliInflight !== undefined) return cliInflight;
  const t = now();
  if (!force && cliFailedAt !== 0 && t >= cliFailedAt && t - cliFailedAt < CLI_FAILURE_COOLDOWN_MS) {
    return Promise.resolve(undefined);
  }
  const pending = Promise.resolve()
    .then(() => cliLoader())
    .then((value) => {
      cliFailedAt = 0;
      cliLastError = undefined;
      return value;
    })
    .catch((error) => {
      cliFailedAt = now();
      cliLastError = error;
      return undefined;
    })
    .finally(() => {
      if (cliInflight === pending) cliInflight = undefined;
    });
  cliInflight = pending;
  return pending;
}

/**
 * 读一次 Antigravity 额度：
 * - 优先复用常驻 `agy acp` 进程跑 `/usage`（预热后约 0.3–0.5 秒，含 Gemini 周 + 5 小时）；
 * - 常驻进程失败则回退到单次 `agy -p "/quota"`，再失败或冷却期内回退到 cloudcode HTTP。
 *
 * @returns {{status: "ok", windows: object[]} | {status: "signed-out"} | {status: "error", message: string}}
 */
export async function loadAgy(fetcher = fetch, now = () => Date.now(), cliLoader = undefined, force = false, credentialReader = readCredential, httpBudgetMs = HTTP_FALLBACK_BUDGET_MS) {
  const loader = cliLoader ?? (() => loadFromResidentOrCli(now, force));
  const cli = await runCli(now, loader, force);
  if (cli !== undefined) return cli;
  let http;
  try {
    http = await loadFromHttp(fetcher, now, credentialReader, httpBudgetMs);
  } catch (error) {
    http = { status: "error", message: errorText(error) };
  }
  if (http !== undefined && http.status === "signed-out") {
    if (http.noCredential === true && cliLastError !== undefined && !isCliUnavailableError(cliLastError) && !isCliAuthError(cliLastError)) {
      return { status: "error", message: errorText(cliLastError) };
    }
    return { status: "signed-out" };
  }
  if (http !== undefined && http.status === "error") {
    const cliReason = cliLastError && typeof cliLastError.message === "string" && cliLastError.message !== ""
      ? cliLastError.message
      : undefined;
    const base = http.message || "quota unavailable";
    return {
      status: "error",
      message: cliReason === undefined ? base : `${base} (CLI: ${cliReason})`,
      ...(http.statusCode !== undefined ? { statusCode: http.statusCode } : {}),
      ...(http.retryAfterMs !== undefined ? { retryAfterMs: http.retryAfterMs } : {}),
    };
  }
  return http;
}
