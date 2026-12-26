/**
 * Antigravity（agy）额度（只读）。
 *
 * 两条路并行：
 * - cloudcode HTTP（`retrieveUserQuotaSummary` + `retrieveUserQuota` 并发）约 1–2 秒，
 *   给出第三方组（Claude / GPT）的周 + 5 小时和 Gemini 的 5 小时，缺 Gemini 周限额；
 *   请求必须带 `User-Agent: antigravity`，否则上游 403。
 * - CLI `agy -p "/quota" --output-format json` 是本地命令，不跑模型、不写会话
 *   （`num_turns` 为 0），约 5-8 秒；面板里 Gemini 组的周限额只有 CLI 算得出来
 *   （走 AICode 那条链路，普通 OAuth 调用拿不到），后台用它补全，结果最多复用 5 分钟。
 *
 * CLI 还没补全时先返回 HTTP 的 `partial` 结果，客户端短间隔轮询直到补齐；
 * 下一轮用新鲜 HTTP 数据拼上缓存的 Gemini 周限额。请求带强制刷新头时重跑 CLI。
 *
 * HTTP 那条路的凭据来自 macOS 钥匙串（service `gemini` / account `antigravity`），
 * 过期时若配置了 `ANTIGRAVITY_OAUTH_CLIENT_SECRET` 则用 OAuth 刷新，结果只留在进程内，
 * 不回写钥匙串；未配置时提示重新打开 `agy` 登录刷新。
 *
 * @module dsh-acp-client/quota/agy
 */

import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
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
const CLI_TIMEOUT_MS = 20_000;
const REFRESH_SKEW_MS = 60 * 1000;
const CLI_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;
/** CLI 完整结果最多复用 5 分钟：避免自动刷新每 60 秒都冷启动 7 秒的 CLI。 */
const CLI_CACHE_MS = 5 * 60 * 1000;
/** CLI 刚补全后短期内直接返回它，避免 pending 轮询结束后再白打一次 HTTP。 */
const CLI_FRESH_RETURN_MS = 15 * 1000;
/** CLI 仍在跑时，HTTP 快速结果只在同一轮 pending 轮询里短暂复用。 */
const HTTP_PENDING_CACHE_MS = 2 * 1000;

/** 进程内缓存刷新后的 token，钥匙串永远不写。 */
let cachedCredential;
/** CLI 失败后短期内只走 HTTP，避免超时的 agy 进程被反复拉起。 */
let cliFailedAt = 0;
let cliLastError;
/** 最近一次完整的 CLI 结果，以及正在跑的 CLI 刷新 / HTTP 快速结果。 */
let cachedCli;
let cliVersion = 0;
let cliEpoch = 0;
let cliInflight;
let cachedHttp;
let httpInflight;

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
      child = execFile(command, args, {
        maxBuffer: 1024 * 1024,
        env: agySubprocessEnv(process.env),
        ...execOptions,
        timeout: 0,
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
  if (text === "5h" || text.includes("five")) return "5h";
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

async function readKeychainCredential() {
  if (process.platform !== "darwin") return undefined;
  let text;
  try {
    text = await run("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"], {
      env: minimalOsEnv(process.env),
    });
  } catch {
    return undefined;
  }
  return parseCredentialDocument(decodeKeychainValue(text));
}

/** 本机登录态：环境变量优先，其次 macOS 钥匙串。 */
async function readCredential() {
  const envToken = process.env[ACCESS_TOKEN_ENV];
  if (typeof envToken === "string" && envToken.trim() !== "") {
    const envRefresh = process.env[REFRESH_TOKEN_ENV];
    return {
      accessToken: envToken.trim(),
      ...typeof envRefresh === "string" && envRefresh.trim() !== "" ? { refreshToken: envRefresh.trim() } : {},
    };
  }
  return readKeychainCredential();
}

export async function refreshAccess(credential, fetcher, env = process.env, now = () => Date.now()) {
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
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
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

async function postJson(url, token, fetcher) {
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
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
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

async function loadFromHttp(fetcher, now = () => Date.now()) {
  const stored = await readCredential().catch(() => undefined);
  let credential = selectCredential(stored, cachedCredential);
  if (credential === undefined) {
    cachedCredential = undefined;
    return { status: "signed-out" };
  }
  if (credential === stored && cachedCredential !== undefined && cachedCredential !== stored) {
    cachedCredential = undefined;
  }
  let refreshAttempted = false;
  let lastRefreshError;
  const tryRefresh = async () => {
    if (refreshAttempted) return false;
    refreshAttempted = true;
    try {
      credential = await refreshAccess(credential, fetcher, process.env, now);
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
  const fetchBoth = () => Promise.all([
    postJson(QUOTA_SUMMARY_URL, credential.accessToken, fetcher),
    postJson(USER_QUOTA_URL, credential.accessToken, fetcher).catch(() => undefined),
  ]);
  let [summary, userQuota] = await fetchBoth();
  if (!summary.ok && (summary.status === 401 || summary.status === 403)) {
    if (credential.refreshToken !== undefined && !refreshAttempted) {
      if (await tryRefresh()) {
        [summary, userQuota] = await fetchBoth();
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

function startCliRefresh(now, cliLoader, force = false) {
  if (cliInflight !== undefined) return cliInflight;
  const t = now();
  if (!force && cliFailedAt !== 0 && t >= cliFailedAt && t - cliFailedAt < CLI_FAILURE_COOLDOWN_MS) {
    return Promise.resolve(undefined);
  }
  const epoch = cliEpoch;
  const pending = Promise.resolve()
    .then(() => cliLoader())
    .then((value) => {
      if (epoch !== cliEpoch) return undefined;
      cachedCli = { value, at: now() };
      cliVersion++;
      cliFailedAt = 0;
      cliLastError = undefined;
      return value;
    })
    .catch((error) => {
      if (epoch !== cliEpoch) return undefined;
      // CLI 没装、没登录或超时，冷却期内只走 HTTP；HTTP 拿不到 Gemini 的周限额，但其余照常。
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

function loadFastHttp(fetcher, now, useCache) {
  const t = now();
  if (useCache && cachedHttp !== undefined && t >= cachedHttp.at && t - cachedHttp.at < HTTP_PENDING_CACHE_MS) {
    return Promise.resolve(cachedHttp.value);
  }
  if (httpInflight !== undefined) return httpInflight;
  const pending = Promise.resolve()
    .then(() => loadFromHttp(fetcher, now))
    .then((value) => {
      cachedHttp = { value, at: now() };
      return value;
    })
    .catch((error) => {
      const value = { status: "error", message: errorText(error) };
      cachedHttp = { value, at: now() };
      return value;
    })
    .finally(() => {
      if (httpInflight === pending) httpInflight = undefined;
    });
  httpInflight = pending;
  return pending;
}

function cachedCliFresh(now, ttl) {
  return cachedCli !== undefined && now >= cachedCli.at && now - cachedCli.at < ttl;
}

/**
 * HTTP 快速结果只带 Gemini 当前更紧的那一条窗口（可能是 `week` 也可能是 `5h`）；
 * 从最近一次 CLI 缓存里只补「缺失的那一种窗口」，不拿旧缓存覆盖新鲜 HTTP 数据，
 * 同时保持 Gemini 组内「周在前、5 小时在后」并跳过已过重置时间的过期缓存。
 */
function withCachedGeminiWindows(windows, nowMs) {
  if (!Array.isArray(windows)) return windows;
  const freshGemini = windows.filter((item) => item && item.group === "Gemini");
  const rest = windows.filter((item) => !(item && item.group === "Gemini"));
  const freshByKind = new Map();
  for (const item of freshGemini) {
    if (item.kind && !freshByKind.has(item.kind)) freshByKind.set(item.kind, item);
  }
  const cachedByKind = new Map();
  if (cachedCli && cachedCli.value && Array.isArray(cachedCli.value.windows)) {
    const checkExpiry = typeof nowMs === "number" && Number.isFinite(nowMs) && nowMs > REAL_CLOCK_EPOCH_MS;
    for (const item of cachedCli.value.windows) {
      if (!item || item.group !== "Gemini" || !item.kind) continue;
      if (checkExpiry && typeof item.resetsAtMs === "number" && item.resetsAtMs <= nowMs) continue;
      if (!cachedByKind.has(item.kind)) cachedByKind.set(item.kind, item);
    }
  }
  const mergedGemini = [];
  for (const kind of ["week", "5h"]) {
    const pick = freshByKind.get(kind) ?? cachedByKind.get(kind);
    if (pick !== undefined) mergedGemini.push(pick);
  }
  for (const item of freshGemini) {
    if (item.kind !== "week" && item.kind !== "5h") mergedGemini.push(item);
  }
  return [...mergedGemini, ...rest];
}

/**
 * 读一次 Antigravity 额度：
 * - HTTP 快速结果（summary + userQuota 并行，约 1–2 秒）作为实时数据；
 * - CLI 在后台补全 Gemini 周限额，最多复用 5 分钟；手动刷新会强制重跑 CLI；
 * - CLI 还没补全时返回 `partial: true`，客户端短间隔轮询直到 pending 结束。
 *
 * @returns {{status: "ok", windows: object[], partial?: boolean} | {status: "signed-out"} | {status: "error", message: string}}
 */
export async function loadAgy(fetcher = fetch, now = () => Date.now(), cliLoader = loadFromCli, force = false) {
  const startedAt = now();
  const startVersion = cliVersion;
  if (!force && cachedCliFresh(startedAt, CLI_FRESH_RETURN_MS)) {
    return cachedCli.value;
  }
  const needCli = force || cliInflight !== undefined || !cachedCliFresh(startedAt, CLI_CACHE_MS);
  const cliPromise = needCli ? startCliRefresh(now, cliLoader, force) : Promise.resolve(undefined);
  const fast = await loadFastHttp(fetcher, now, cliInflight !== undefined && !force);
  if (fast !== undefined && fast.status === "signed-out") {
    cliEpoch++;
    cliInflight = undefined;
    cachedCli = undefined;
    cliLastError = undefined;
    return fast;
  }
  if (cliVersion !== startVersion && cachedCli !== undefined) {
    cliLastError = undefined;
    return cachedCli.value;
  }
  if (fast !== undefined && fast.status === "ok") {
    cliLastError = undefined;
    const current = now();
    const windows = withCachedGeminiWindows(fast.windows, current);
    const coolingDown = cliFailedAt !== 0 && current >= cliFailedAt && current - cliFailedAt < CLI_FAILURE_COOLDOWN_MS;
    if (needCli && cliInflight !== undefined && (force || !coolingDown)) {
      return { ...fast, windows, partial: true };
    }
    return { ...fast, windows };
  }
  const cli = await cliPromise;
  if (cli !== undefined) return cli;
  if (cliVersion !== startVersion && cachedCli !== undefined) return cachedCli.value;
  const cliReason = cliLastError && typeof cliLastError.message === "string" && cliLastError.message !== ""
    ? cliLastError.message
    : undefined;
  if (fast !== undefined && fast.status === "error") {
    const base = fast.message || "quota unavailable";
    return {
      status: "error",
      message: cliReason === undefined ? base : `${base} (CLI: ${cliReason})`,
      ...(fast.statusCode !== undefined ? { statusCode: fast.statusCode } : {}),
      ...(fast.retryAfterMs !== undefined ? { retryAfterMs: fast.retryAfterMs } : {}),
    };
  }
  return fast;
}
