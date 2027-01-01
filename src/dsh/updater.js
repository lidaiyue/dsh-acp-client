/**
 * ACP plugin + CLI/adapter version checker and allowlisted one-click updater.
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveSpawnCommand, terminateProcessTree } from "../protocol/launch-command.js";
import { agentEnv } from "../protocol/runtime.js";
import { isObject, redact, tailText, trimmed, writeJsonAtomic } from "../util.js";
import {
  AGY_ID,
  CODEBUDDY_ID,
  CLAUDE_ID,
  CODEX_ID,
  DOUBAO_ID,
  GLM_ID,
  GROK_ID,
  KIMI_ID,
  MINIMAX_ID,
  QIANWEN_ID,
  clearResolutionCache,
  isOfficialCodexAcp,
  overlayFor,
  readPackageJsonNear,
  unwrapWindowsShimTarget,
  whichSync
} from "./agents.js";

export const PLUGIN_TARGET_ID = "dsh-acp-client";
const DEFAULT_UPDATE_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";
const PLUGIN_REMOTE_PACKAGE_URL = "https://raw.githubusercontent.com/lidaiyue/dsh-acp-client/main/package.json";
const PLUGIN_NPM_SPEC = "dsh-acp-client@latest";
const PLUGIN_GITHUB_SPEC = "github:lidaiyue/dsh-acp-client";

const CHECK_TIMEOUT_MS = 8_000;
const UPDATE_TIMEOUT_MS = 180_000;
const MAX_CAPTURE_BYTES = 64 * 1024;
const MAX_FETCH_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 3;

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_ROOT = resolve(HERE, "../..");

function defaultUpdateCachePath() {
  return join(homedir(), ".dsh", "dsh-acp-client", "update-cache.json");
}

export function extractSemver(text) {
  if (typeof text !== "string" || text.trim() === "") return null;
  const m = text.match(/\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/);
  return m ? m[1] : null;
}

function parseSemver(v) {
  const clean = extractSemver(String(v ?? "").trim());
  if (!clean) return null;
  const dash = clean.indexOf("-");
  const core = dash === -1 ? clean : clean.slice(0, dash);
  const preStr = dash === -1 ? "" : clean.slice(dash + 1);
  const parts = core.split(".").map((n) => Number(n));
  if (parts.length !== 3 || parts.some((n) => !Number.isSafeInteger(n) || n < 0)) return null;
  const pre = preStr === "" ? [] : preStr.split(".").map((id) => (/^\d+$/.test(id) ? Number(id) : id));
  return { major: parts[0], minor: parts[1], patch: parts[2], pre };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= pa.pre.length) return -1;
    if (i >= pb.pre.length) return 1;
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === y) continue;
    const xNum = typeof x === "number";
    const yNum = typeof y === "number";
    if (xNum && yNum) return x < y ? -1 : 1;
    if (xNum !== yNum) return xNum ? -1 : 1;
    return String(x) < String(y) ? -1 : 1;
  }
  return 0;
}

export function detectPackageManager(binRealpath) {
  const p = String(binRealpath || "").toLowerCase().replace(/\\/g, "/");
  if (p.includes("/pnpm/") || p.includes("/.pnpm/") || p.includes("/pnpm-global/")) return "pnpm";
  if (p.includes("/node_modules/")) return "npm";
  return "native";
}

function parseIpv4Octets(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const octets = m.slice(1).map((p) => Number(p));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return octets;
}

function normalizeHostForIpCheck(hostname) {
  const raw = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (raw === "") return "";
  // Strip IPv6 zone ID if present (e.g. fe80::1%eth0) and trailing DNS dot(s) (e.g. localhost.)
  const host = raw.split("%")[0].replace(/\.+$/, "");
  // Normalize IPv4-mapped IPv6 in dotted form: ::ffff:127.0.0.1
  const mappedDotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(host);
  if (mappedDotted) return mappedDotted[1];
  // Normalize IPv4-mapped IPv6 in hex form (WHATWG URL normalizes ::ffff:127.0.0.1 to ::ffff:7f00:1)
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return host;
}

function isLoopbackHost(hostname) {
  const host = normalizeHostForIpCheck(hostname);
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
  const v4 = parseIpv4Octets(host);
  return v4 !== null && v4[0] === 127;
}

function isPrivateOrLoopbackHost(hostname) {
  const host = normalizeHostForIpCheck(hostname);
  if (host === "") return false;
  if (isLoopbackHost(host) || host === "::") return true;
  const v4 = parseIpv4Octets(host);
  if (v4 !== null) {
    const [a, b] = v4;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }
  // IPv6 ULA (fc00::/7 -> fc/fd prefix) and link-local (fe80::/10 -> fe8..feb prefix)
  if (host.includes(":")) {
    const first = host.split(":")[0];
    if (/^[0-9a-f]{4}$/.test(first)) {
      const val = parseInt(first, 16);
      if ((val & 0xfe00) === 0xfc00) return true;
      if ((val & 0xffc0) === 0xfe80) return true;
    }
  }
  return false;
}

function isAllowedUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") {
    return isLoopbackHost(url.hostname);
  }
  return false;
}

function stripNpmrcComment(line) {
  let quote = "";
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if ((ch === '"' || ch === "'") && (i === 0 || line[i - 1] !== "\\")) {
      if (quote === "") quote = ch;
      else if (quote === ch) quote = "";
    } else if (quote === "" && (ch === "#" || ch === ";")) {
      return line.slice(0, i);
    }
  }
  return line;
}

export function readNpmRegistry(env = process.env, npmrcPath = join(homedir(), ".npmrc")) {
  const fromEnv = trimmed(env && (env.npm_config_registry || env.NPM_CONFIG_REGISTRY));
  if (isAllowedUrl(fromEnv)) return fromEnv.replace(/\/+$/, "");
  try {
    if (existsSync(npmrcPath)) {
      const lines = readFileSync(npmrcPath, "utf8").split(/\r?\n/);
      for (const line of lines) {
        const clean = stripNpmrcComment(line).trim();
        if (clean === "") continue;
        const m = clean.match(/^registry\s*=\s*(.+)$/i);
        if (m) {
          const val = m[1].trim().replace(/^['"]|['"]$/g, "");
          if (isAllowedUrl(val)) return val.replace(/\/+$/, "");
        }
      }
    }
  } catch {}
  return DEFAULT_NPM_REGISTRY;
}

const UPDATER_ENV_PASSTHROUGH_RE = /^(?:PNPM_HOME|GIT_SSH|GIT_SSH_COMMAND|GIT_SSL_CAINFO|WINDIR|OS|NPM_CONFIG_(?:REGISTRY|PROXY|HTTPS_PROXY|PREFIX|CAFILE|USERCONFIG))$/i;

function defaultExec(cmd, args = [], opts = {}) {
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? Math.max(500, Number(opts.timeoutMs)) : CHECK_TIMEOUT_MS;
  const cwd = opts.cwd || undefined;
  const env = agentEnv(process.env, opts.env);
  const explicitKeys = new Set(isObject(opts.env) ? Object.keys(opts.env).map((k) => k.toLowerCase()) : []);
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (UPDATER_ENV_PASSTHROUGH_RE.test(k) && !explicitKeys.has(k.toLowerCase())) {
      env[k] = v;
    }
  }

  if (opts.signal && opts.signal.aborted) {
    return Promise.resolve({
      status: null,
      stdout: "",
      stderr: "",
      error: opts.signal.reason || new Error("aborted"),
      timedOut: false
    });
  }

  return new Promise((resolvePromise) => {
    const isWin = process.platform === "win32";
    let child;
    let resolved;
    try {
      resolved = resolveSpawnCommand(cmd, args, env);
      child = spawn(resolved.command, resolved.args, {
        cwd,
        env,
        detached: !isWin && !resolved.windowsVerbatimArguments,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
      });
    } catch (err) {
      resolvePromise({ status: null, stdout: "", stderr: "", error: err, timedOut: false });
      return;
    }

    const detached = !isWin && !resolved.windowsVerbatimArguments;
    const trackChild = opts.trackChild instanceof Set ? opts.trackChild : null;
    if (trackChild) trackChild.add(child);

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let killTimer = null;
    let exitFallbackTimer = null;
    let onAbort = null;

    const destroyPipes = () => {
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
    };

    const killChild = (force) => {
      if (!child) return;
      terminateProcessTree(child, { force, sync: false, detached });
    };

    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) { clearTimeout(killTimer); killTimer = null; }
      if (exitFallbackTimer) { clearTimeout(exitFallbackTimer); exitFallbackTimer = null; }
      if (trackChild) trackChild.delete(child);
      if (onAbort && opts.signal) {
        try { opts.signal.removeEventListener("abort", onAbort); } catch {}
        onAbort = null;
      }
    };

    const triggerKill = (isTimeout) => {
      if (settled) return;
      if (isTimeout) timedOut = true;
      killChild(false);
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killTimer = null;
          killChild(true);
          destroyPipes();
        }, 1000);
        if (typeof killTimer.unref === "function") killTimer.unref();
      }
    };

    const appendCap = (cur, chunk) => {
      const next = cur + chunk;
      return Buffer.byteLength(next, "utf8") > MAX_CAPTURE_BYTES ? tailText(next, MAX_CAPTURE_BYTES) : next;
    };

    const finish = (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise({ status: code, stdout, stderr, error: null, timedOut });
    };

    const timer = setTimeout(() => triggerKill(true), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    if (opts.signal && typeof opts.signal.addEventListener === "function") {
      onAbort = () => triggerKill(false);
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout?.on("data", (d) => { stdout = appendCap(stdout, String(d)); });
    child.stderr?.on("data", (d) => { stderr = appendCap(stderr, String(d)); });
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise({ status: null, stdout, stderr, error: err, timedOut });
    });
    child.once("exit", (code) => {
      if (settled || exitFallbackTimer) return;
      exitFallbackTimer = setTimeout(() => {
        exitFallbackTimer = null;
        destroyPipes();
        finish(code);
      }, 250);
      if (typeof exitFallbackTimer.unref === "function") exitFallbackTimer.unref();
    });
    child.once("close", (code) => finish(code));
  });
}

function readJsonFileSafe(file) {
  try {
    const raw = readFileSync(file, "utf8");
    const parsed = JSON.parse(raw);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function resolveTargetBinary(target, config, hooks) {
  const which = typeof hooks.which === "function" ? hooks.which : whichSync;
  const realpath = typeof hooks.realpath === "function" ? hooks.realpath : realpathSync;
  const checkOfficial = typeof hooks.isOfficialCodexAcp === "function"
    ? hooks.isOfficialCodexAcp
    : (bin) => isOfficialCodexAcp(bin, hooks);

  if (target.agentId && target.kind === "agent") {
    const overlay = overlayFor(config, target.agentId);
    const cmd = trimmed(overlay.command);
    if (cmd !== "") {
      let scriptOrBin = cmd;
      // Handle Windows wrapper form: node.exe .../package/bin/cli --acp
      if (/^(?:node(?:\.exe)?)$/i.test(cmd.split(/[\\/]/).pop() || "") && Array.isArray(overlay.args)) {
        const scriptArg = overlay.args.find((a) => typeof a === "string" && !a.startsWith("-"));
        if (scriptArg) scriptOrBin = scriptArg;
      }
      const unwrapped = unwrapWindowsShimTarget(scriptOrBin);
      let resolvedPath = unwrapped;
      try { resolvedPath = realpath(unwrapped); } catch {}
      return {
        found: cmd,
        execCommand: cmd,
        execArgsPrefix: cmd !== scriptOrBin ? [scriptOrBin] : [],
        realpath: resolvedPath,
        source: "config"
      };
    }
  }

  for (const bin of target.binaries || []) {
    const found = which(bin);
    if (trimmed(found) === "") continue;
    if (target.requireOfficialCodex && checkOfficial(found) !== true) continue;
    const unwrapped = unwrapWindowsShimTarget(found);
    let resolvedPath = unwrapped;
    try { resolvedPath = realpath(unwrapped); } catch {}
    return { found, execCommand: found, execArgsPrefix: [], realpath: resolvedPath, source: "path" };
  }

  return null;
}

export function buildUpdateTargets() {
  return [
    {
      id: PLUGIN_TARGET_ID,
      kind: "plugin",
      group: "plugin",
      agentId: null,
      name: "dsh-acp-client",
      description: "DSH ACP 客户端插件"
    },
    {
      id: "codebuddy",
      kind: "agent",
      group: "agent",
      agentId: CODEBUDDY_ID,
      name: "CodeBuddy",
      npmPackage: "@tencent-ai/codebuddy-code",
      binaries: ["codebuddy"],
      nativeUpdateArgs: ["update"],
      npxFallback: false
    },
    {
      id: "claude-acp",
      kind: "agent",
      group: "agent",
      agentId: CLAUDE_ID,
      name: "Claude ACP",
      npmPackage: "@agentclientprotocol/claude-agent-acp",
      binaries: ["claude-agent-acp"],
      npxFallback: true
    },
    {
      id: "claude",
      kind: "companion",
      group: "agent",
      agentId: CLAUDE_ID,
      name: "Claude Code CLI",
      npmPackage: "@anthropic-ai/claude-code",
      binaries: ["claude"],
      nativeUpdateArgs: ["update"],
      npxFallback: false
    },
    {
      id: "codex-acp",
      kind: "agent",
      group: "agent",
      agentId: CODEX_ID,
      name: "Codex ACP",
      npmPackage: "@agentclientprotocol/codex-acp",
      binaries: ["codex-acp"],
      requireOfficialCodex: true,
      npxFallback: true
    },
    {
      id: "codex",
      kind: "companion",
      group: "agent",
      agentId: CODEX_ID,
      name: "Codex CLI",
      npmPackage: "@openai/codex",
      binaries: ["codex"],
      nativeUpdateArgs: ["update"],
      npxFallback: false
    },
    {
      id: "grok",
      kind: "agent",
      group: "agent",
      agentId: GROK_ID,
      name: "Grok CLI",
      npmPackage: "@xai-official/grok",
      binaries: ["grok"],
      nativeCheckArgs: ["update", "--check", "--json"],
      nativeUpdateArgs: ["update"],
      npxFallback: true
    },
    {
      id: "agy",
      kind: "agent",
      group: "agent",
      agentId: AGY_ID,
      name: "Antigravity CLI",
      npmPackage: null,
      binaries: ["agy"],
      nativeUpdateArgs: ["update"],
      checkSupported: false,
      npxFallback: false
    },
    {
      id: "kimi",
      kind: "agent",
      group: "agent",
      agentId: KIMI_ID,
      name: "Kimi Code CLI",
      npmPackage: "@moonshot-ai/kimi-code",
      binaries: ["kimi"],
      npxFallback: true
    },
    {
      id: "glm",
      kind: "agent",
      group: "agent",
      agentId: GLM_ID,
      name: "GLM ACP Agent",
      npmPackage: "glm-acp-agent",
      binaries: ["glm-acp-agent"],
      supportsVersionFlag: false,
      npxFallback: true
    },
    {
      id: "minimax",
      kind: "agent",
      group: "agent",
      agentId: MINIMAX_ID,
      name: "MiniMax Code CLI",
      npmPackage: "@minimax-ai/code",
      binaries: ["mcode"],
      nativeUpdateArgs: ["update"],
      npxFallback: true
    },
    {
      id: "qianwen",
      kind: "agent",
      group: "agent",
      agentId: QIANWEN_ID,
      name: "Qwen Code CLI",
      npmPackage: "@qwen-code/qwen-code",
      binaries: ["qwen"],
      nativeUpdateArgs: ["update"],
      npxFallback: true
    },
    {
      id: "doubao",
      kind: "agent",
      group: "agent",
      agentId: DOUBAO_ID,
      name: "Doubao CLI",
      npmPackage: "@bytedance/doubao-cli",
      binaries: ["doubao"],
      npxFallback: true
    }
  ];
}

const TARGET_LIST = Object.freeze(buildUpdateTargets());
const TARGET_BY_ID = new Map(TARGET_LIST.map((t) => [t.id, t]));

export class AcpUpdater {
  constructor({ config = {}, director, catalogs, pluginRoot, cachePath, ttlMs, hooks = {} } = {}) {
    this.config = isObject(config) ? config : {};
    this.director = director;
    this.catalogs = catalogs;
    this.pluginRoot = trimmed(pluginRoot) || DEFAULT_PLUGIN_ROOT;
    this.cachePath = trimmed(cachePath) || defaultUpdateCachePath();
    this.hooks = isObject(hooks) ? hooks : {};

    const rawTtl = ttlMs !== undefined ? ttlMs : this.config.updateCheckIntervalMs;
    this.ttlMs = Number.isFinite(rawTtl) ? Math.max(0, Number(rawTtl)) : DEFAULT_UPDATE_TTL_MS;

    this.updating = new Set();
    this._activeChildren = new Set();
    this._inflightCheck = null;
    this._writeChain = Promise.resolve();
    this._abortController = new AbortController();
    this._disposed = false;
    this._cachedReport = this.#hydrateCache();
  }

  dispose({ immediate = false, sync = false } = {}) {
    if (this._disposed && !immediate) return;
    this._disposed = true;
    this._abortController.abort(new Error("updater disposed"));
    this._inflightCheck = null;
    this.updating.clear();
    const isWin = process.platform === "win32";
    for (const child of [...this._activeChildren]) {
      if (immediate) {
        try { child.stdout?.destroy(); } catch {}
        try { child.stderr?.destroy(); } catch {}
      }
      terminateProcessTree(child, { force: immediate, sync, detached: !isWin });
      if (sync || child.exitCode !== null || child.signalCode !== null) {
        this._activeChildren.delete(child);
      }
    }
  }

  updateConfig(config = {}) {
    this.config = isObject(config) ? config : {};
    const rawTtl = this.config.updateCheckIntervalMs;
    if (rawTtl !== undefined && Number.isFinite(rawTtl)) {
      this.ttlMs = Math.max(0, Number(rawTtl));
    }
  }

  #cacheMatchesTargets(report) {
    if (!report || !Array.isArray(report.items) || report.items.length !== TARGET_LIST.length) return false;
    const ids = new Set(report.items.map((x) => (isObject(x) && typeof x.id === "string" ? x.id : "")));
    return TARGET_LIST.every((t) => ids.has(t.id));
  }

  #hydrateCache() {
    const raw = readJsonFileSafe(this.cachePath);
    if (!raw || !Array.isArray(raw.items)) return null;
    const items = raw.items.filter((x) => isObject(x) && typeof x.id === "string");
    const hydrated = {
      checkedAt: Number.isFinite(raw.checkedAt) ? raw.checkedAt : 0,
      availableCount: Number.isFinite(raw.availableCount) ? raw.availableCount : 0,
      items
    };
    return this.#cacheMatchesTargets(hydrated) ? hydrated : null;
  }

  #exec(cmd, args, opts = {}) {
    const fn = typeof this.hooks.exec === "function" ? this.hooks.exec : defaultExec;
    return fn(cmd, args, {
      ...opts,
      trackChild: this._activeChildren,
      signal: opts.signal || this._abortController.signal
    });
  }

  async #fetchJson(url, timeoutMs = CHECK_TIMEOUT_MS, redirectsLeft = MAX_REDIRECTS) {
    const fetchFn = typeof this.hooks.fetch === "function" ? this.hooks.fetch : globalThis.fetch;
    if (typeof fetchFn !== "function") {
      throw new Error("fetch is unavailable");
    }
    if (!isAllowedUrl(url)) {
      throw new Error("disallowed URL scheme");
    }
    const curUrl = new URL(url);
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = typeof AbortSignal.any === "function"
      ? AbortSignal.any([this._abortController.signal, timeoutSignal])
      : timeoutSignal;
    const res = await fetchFn(url, {
      headers: { Accept: "application/json" },
      redirect: "manual",
      signal
    });
    if (!res) throw new Error("HTTP error");
    const cancelBody = () => {
      try {
        const p = res.body?.cancel?.();
        if (p && typeof p.catch === "function") p.catch(() => {});
      } catch {}
    };
    if (res.status >= 300 && res.status < 400 && res.headers && typeof res.headers.get === "function") {
      const loc = res.headers.get("location");
      cancelBody();
      if (!loc || redirectsLeft <= 0) throw new Error(`HTTP ${res.status}`);
      const nextParsed = new URL(loc, url);
      if (!isAllowedUrl(nextParsed.href)) throw new Error("disallowed redirect target");
      if (curUrl.protocol === "https:" && nextParsed.protocol !== "https:") {
        throw new Error("disallowed protocol downgrade on redirect");
      }
      if (!isPrivateOrLoopbackHost(curUrl.hostname) && isPrivateOrLoopbackHost(nextParsed.hostname)) {
        throw new Error("disallowed redirect to private or loopback host");
      }
      return this.#fetchJson(nextParsed.href, timeoutMs, redirectsLeft - 1);
    }
    if (!res.ok) {
      cancelBody();
      throw new Error(`HTTP ${res.status ?? "error"}`);
    }
    if (res.headers && typeof res.headers.get === "function") {
      const len = Number(res.headers.get("content-length"));
      if (Number.isFinite(len) && len > MAX_FETCH_BYTES) {
        cancelBody();
        throw new Error("response body too large");
      }
    }
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const buf = Buffer.from(value);
          total += buf.length;
          if (total > MAX_FETCH_BYTES) {
            try { await reader.cancel(); } catch {}
            throw new Error("response body too large");
          }
          chunks.push(buf);
        }
      } finally {
        try { reader.releaseLock(); } catch {}
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    }
    if (typeof res.text === "function") {
      const text = await res.text();
      if (Buffer.byteLength(text, "utf8") > MAX_FETCH_BYTES) {
        throw new Error("response body too large");
      }
      return JSON.parse(text);
    }
    return res.json();
  }

  #readPackageJson(file) {
    if (typeof this.hooks.readPackageJson === "function") {
      return this.hooks.readPackageJson(file);
    }
    return readJsonFileSafe(file);
  }

  #readPackageNear(binPath, expectedName) {
    if (typeof this.hooks.readPackageNear === "function") {
      return this.hooks.readPackageNear(binPath, expectedName);
    }
    const found = readPackageJsonNear(binPath);
    if (!found || !found.json) return null;
    if (expectedName && found.json.name !== expectedName) return null;
    return found.json;
  }

  #hasGitRepo() {
    if (typeof this.hooks.hasGitRepo === "function") return Boolean(this.hooks.hasGitRepo(this.pluginRoot));
    return existsSync(join(this.pluginRoot, ".git"));
  }

  #npmRegistry() {
    if (typeof this.hooks.npmRegistry === "function") return this.hooks.npmRegistry();
    return readNpmRegistry();
  }

  async #fetchNpmLatest(pkgName) {
    const reg = this.#npmRegistry();
    const url = `${reg}/${encodeURIComponent(pkgName)}/latest`;
    const data = await this.#fetchJson(url, CHECK_TIMEOUT_MS);
    const version = extractSemver(data && data.version);
    if (!version) throw new Error("invalid npm latest payload");
    return version;
  }

  async #checkPluginTarget(target) {
    const pkgPath = join(this.pluginRoot, "package.json");
    const pkg = this.#readPackageJson(pkgPath);
    const currentVersion = extractSemver(pkg && pkg.version);
    const isGit = this.#hasGitRepo();
    let localSha = null;
    let remoteSha = null;
    let branch = null;

    if (isGit) {
      const [headRes, branchRes, remoteRes] = await Promise.all([
        this.#exec("git", ["rev-parse", "--short", "HEAD"], { cwd: this.pluginRoot, timeoutMs: 4_000 }),
        this.#exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: this.pluginRoot, timeoutMs: 4_000 }),
        this.#exec("git", ["ls-remote", "origin", "HEAD"], {
          cwd: this.pluginRoot,
          timeoutMs: CHECK_TIMEOUT_MS,
          env: { GIT_TERMINAL_PROMPT: "0" }
        })
      ]);
      if (headRes.status === 0) localSha = trimmed(headRes.stdout) || null;
      if (branchRes.status === 0) branch = trimmed(branchRes.stdout) || null;
      if (remoteRes.status === 0) {
        const line = trimmed(remoteRes.stdout).split(/\s+/)[0] || "";
        if (line.length >= 7) remoteSha = line.slice(0, 7);
      }
    }

    let latestVersion = null;
    let updateSource = null;
    let error = null;
    if (typeof this.hooks.pluginPackageUrl === "string") {
      try {
        const remotePkg = await this.#fetchJson(this.hooks.pluginPackageUrl, CHECK_TIMEOUT_MS);
        latestVersion = extractSemver(remotePkg && remotePkg.version);
        if (!latestVersion) throw new Error("remote package.json missing version");
        updateSource = "github";
      } catch (err) {
        error = redact(err && err.message ? err.message : String(err));
      }
    } else {
      try {
        latestVersion = await this.#fetchNpmLatest(PLUGIN_TARGET_ID);
        updateSource = "npm";
      } catch (npmErr) {
        try {
          const remotePkg = await this.#fetchJson(PLUGIN_REMOTE_PACKAGE_URL, CHECK_TIMEOUT_MS);
          latestVersion = extractSemver(remotePkg && remotePkg.version);
          if (!latestVersion) throw new Error("remote package.json missing version");
          updateSource = "github";
        } catch (ghErr) {
          error = redact((ghErr && ghErr.message) || (npmErr && npmErr.message) || String(ghErr || npmErr));
        }
      }
    }

    const cmp = currentVersion && latestVersion ? compareSemver(latestVersion, currentVersion) : null;
    const shaDiff = Boolean(isGit && branch === "main" && localSha && remoteSha && localSha !== remoteSha);
    const updateAvailable = cmp !== null ? cmp > 0 : false;
    const status = error
      ? "error"
      : (updateAvailable ? "update-available" : "up-to-date");
    const which = typeof this.hooks.which === "function" ? this.hooks.which : whichSync;
    const canDshAdd = !isGit && Boolean(which("dsh"));

    return {
      id: target.id,
      kind: target.kind,
      group: target.group,
      agentId: null,
      name: target.name,
      description: target.description,
      installed: true,
      packageManager: isGit ? "git" : "dsh-plugin",
      ...(updateSource ? { updateSource } : {}),
      currentVersion,
      latestVersion,
      localSha,
      remoteSha,
      branch,
      updateAvailable,
      checkSupported: true,
      updateSupported: isGit || canDshAdd,
      requiresRestart: true,
      status,
      note: shaDiff && !updateAvailable ? `远端提交 ${remoteSha} 与本地 ${localSha} 不同` : undefined,
      error
    };
  }

  async #readBinaryVersion(resolved, target) {
    if (target.npmPackage) {
      const pkg = this.#readPackageNear(resolved.realpath || resolved.found, target.npmPackage);
      const fromPkg = extractSemver(pkg && pkg.version);
      if (fromPkg) return fromPkg;
    }
    if (target.supportsVersionFlag === false) return null;
    const args = [...resolved.execArgsPrefix, "--version"];
    const res = await this.#exec(resolved.execCommand, args, { timeoutMs: 5_000 });
    const text = `${res.stdout || ""}\n${res.stderr || ""}`;
    return extractSemver(text);
  }

  async #checkAgentTarget(target) {
    const resolved = resolveTargetBinary(target, this.config, this.hooks);
    if (!resolved) {
      const canInstallViaNpm = Boolean(target.npmPackage && target.kind === "agent" && target.npxFallback);
      let latestVersion = null;
      if (target.npmPackage && target.checkSupported !== false) {
        try { latestVersion = await this.#fetchNpmLatest(target.npmPackage); } catch {}
      }
      return {
        id: target.id,
        kind: target.kind,
        group: target.group,
        agentId: target.agentId,
        name: target.name,
        npmPackage: target.npmPackage || null,
        installed: false,
        packageManager: null,
        currentVersion: null,
        latestVersion,
        updateAvailable: false,
        checkSupported: target.checkSupported !== false,
        updateSupported: canInstallViaNpm,
        requiresRestart: false,
        status: "not-installed",
        note: target.npxFallback ? "未全局安装（当前走 npx 兜底）" : "未在 PATH 中检测到",
        error: null
      };
    }

    const pm = detectPackageManager(resolved.realpath);
    const currentVersion = await this.#readBinaryVersion(resolved, target);

    if (target.checkSupported === false) {
      return {
        id: target.id,
        kind: target.kind,
        group: target.group,
        agentId: target.agentId,
        name: target.name,
        npmPackage: target.npmPackage || null,
        installed: true,
        packageManager: pm,
        currentVersion,
        latestVersion: null,
        updateAvailable: false,
        checkSupported: false,
        updateSupported: Array.isArray(target.nativeUpdateArgs),
        requiresRestart: false,
        status: "manual",
        note: "该 CLI 不支持静默预检，可点击手动更新",
        error: null
      };
    }

    let latestVersion = null;
    let error = null;
    let updateAvailable = false;
    let note;

    if (pm === "native" && Array.isArray(target.nativeCheckArgs)) {
      const res = await this.#exec(resolved.execCommand, [...resolved.execArgsPrefix, ...target.nativeCheckArgs], {
        timeoutMs: CHECK_TIMEOUT_MS
      });
      let parsed = null;
      if (res.status === 0 && !res.error && !res.timedOut) {
        try {
          const line = trimmed(res.stdout).split(/\r?\n/).find((l) => l.trim().startsWith("{"));
          if (line) parsed = JSON.parse(line);
        } catch {}
      }
      if (isObject(parsed)) {
        const nativeCur = extractSemver(parsed.currentVersion) || currentVersion;
        const rawLatest = extractSemver(parsed.latestVersion);
        const cmp = nativeCur && rawLatest ? compareSemver(rawLatest, nativeCur) : null;
        if (parsed.error) {
          error = redact(String(parsed.error));
        } else if (parsed.updateAvailable === true && (cmp === null || cmp > 0)) {
          latestVersion = rawLatest;
          updateAvailable = true;
        } else {
          latestVersion = cmp !== null && cmp < 0 ? null : rawLatest;
          updateAvailable = false;
        }
      } else if (target.npmPackage) {
        try {
          const rawLatest = await this.#fetchNpmLatest(target.npmPackage);
          const cmp = currentVersion && rawLatest ? compareSemver(rawLatest, currentVersion) : null;
          latestVersion = cmp !== null && cmp < 0 ? null : rawLatest;
          updateAvailable = cmp !== null ? cmp > 0 : false;
        } catch (err) {
          error = redact(err && err.message ? err.message : String(err));
        }
      } else {
        error = redact(trimmed(res.stderr) || trimmed(res.stdout) || "update check failed");
      }
    } else if (target.npmPackage) {
      try {
        latestVersion = await this.#fetchNpmLatest(target.npmPackage);
        const cmp = currentVersion && latestVersion ? compareSemver(latestVersion, currentVersion) : null;
        updateAvailable = cmp !== null ? cmp > 0 : false;
      } catch (err) {
        error = redact(err && err.message ? err.message : String(err));
      }
    }

    const canUpdate = pm === "native"
      ? Array.isArray(target.nativeUpdateArgs)
      : Boolean(target.npmPackage);

    return {
      id: target.id,
      kind: target.kind,
      group: target.group,
      agentId: target.agentId,
      name: target.name,
      npmPackage: target.npmPackage || null,
      installed: true,
      packageManager: pm,
      currentVersion,
      latestVersion,
      updateAvailable,
      checkSupported: true,
      updateSupported: canUpdate,
      requiresRestart: false,
      status: error ? "error" : (updateAvailable ? "update-available" : "up-to-date"),
      ...(note ? { note } : {}),
      error
    };
  }

  async #checkOne(target) {
    try {
      return target.id === PLUGIN_TARGET_ID
        ? await this.#checkPluginTarget(target)
        : await this.#checkAgentTarget(target);
    } catch (err) {
      return {
        id: target.id,
        kind: target.kind,
        group: target.group,
        agentId: target.agentId,
        name: target.name,
        npmPackage: target.npmPackage || null,
        installed: false,
        packageManager: null,
        currentVersion: null,
        latestVersion: null,
        updateAvailable: false,
        checkSupported: target.checkSupported !== false,
        updateSupported: false,
        requiresRestart: target.id === PLUGIN_TARGET_ID,
        status: "error",
        error: redact(err && err.message ? err.message : String(err))
      };
    }
  }

  #isItemFresh(item, reportCheckedAt) {
    if (!item || this.ttlMs <= 0) return false;
    const checkedAt = Number.isFinite(item.checkedAt) && item.checkedAt > 0
      ? item.checkedAt
      : (Number.isFinite(reportCheckedAt) ? reportCheckedAt : 0);
    return checkedAt > 0 && Date.now() - checkedAt < this.ttlMs;
  }

  #persistReport(report) {
    const snapshot = {
      checkedAt: report.checkedAt,
      availableCount: report.availableCount,
      items: report.items.map((item) => ({ ...item }))
    };
    const next = this._writeChain.then(() => {
      if (this._disposed) return;
      return writeJsonAtomic(this.cachePath, snapshot);
    });
    this._writeChain = next.catch(() => {});
    return next;
  }

  #formatReport(report) {
    return {
      checkedAt: report.checkedAt,
      availableCount: report.availableCount,
      ...(report.partial === true ? { partial: true } : {}),
      updating: [...this.updating],
      items: report.items.map((item) => ({ ...item }))
    };
  }

  async getReport({ force = false, targetId } = {}) {
    if (trimmed(targetId) !== "") {
      const id = trimmed(targetId);
      if (!TARGET_BY_ID.has(id)) {
        throw Object.assign(new Error(`Unknown update target: ${id}`), { code: "INVALID_TARGET" });
      }
      if (!force && this._cachedReport && Array.isArray(this._cachedReport.items)) {
        const cachedItem = this._cachedReport.items.find((i) => i.id === id);
        if (cachedItem && this.#isItemFresh(cachedItem, this._cachedReport.checkedAt)) {
          return this.#formatReport(this._cachedReport);
        }
      }
      const checkedAt = Date.now();
      const updatedItem = { ...(await this.#checkOne(TARGET_BY_ID.get(id))), checkedAt };
      const latestCached = this._cachedReport;
      if (latestCached && this.#cacheMatchesTargets(latestCached)) {
        const prevItems = latestCached.items;
        const items = TARGET_LIST.map((t) => (t.id === id ? updatedItem : (prevItems.find((p) => p.id === t.id) || null))).filter(Boolean);
        const report = {
          checkedAt: latestCached.checkedAt,
          availableCount: items.filter((i) => i.updateAvailable === true).length,
          items
        };
        if (!this._disposed) {
          this._cachedReport = report;
          await this.#persistReport(report);
        }
        return this.#formatReport(report);
      }
      const singleReport = {
        checkedAt,
        availableCount: updatedItem.updateAvailable === true ? 1 : 0,
        partial: true,
        items: [updatedItem]
      };
      return this.#formatReport(singleReport);
    }

    const fresh = this._cachedReport
      && this.#cacheMatchesTargets(this._cachedReport)
      && this.ttlMs > 0
      && Date.now() - this._cachedReport.checkedAt < this.ttlMs;
    if (!force && fresh) {
      return this.#formatReport(this._cachedReport);
    }
    if (!force && this.ttlMs === 0) {
      if (this._cachedReport && this.#cacheMatchesTargets(this._cachedReport)) {
        return this.#formatReport(this._cachedReport);
      }
      // Passive check disabled by config updateCheckIntervalMs=0: return empty baseline without hitting network.
      return {
        checkedAt: 0,
        availableCount: 0,
        updating: [...this.updating],
        items: TARGET_LIST.map((t) => ({
          id: t.id,
          kind: t.kind,
          group: t.group,
          agentId: t.agentId,
          name: t.name,
          npmPackage: t.npmPackage || null,
          installed: true,
          packageManager: null,
          currentVersion: null,
          latestVersion: null,
          updateAvailable: false,
          checkSupported: t.checkSupported !== false,
          updateSupported: false,
          requiresRestart: t.id === PLUGIN_TARGET_ID,
          status: "unchecked",
          error: null
        }))
      };
    }

    if (this._inflightCheck) return this._inflightCheck;

    this._inflightCheck = (async () => {
      const checkedItems = await Promise.all(TARGET_LIST.map((t) => this.#checkOne(t)));
      const checkedAt = Date.now();
      const items = checkedItems.map((item) => ({ ...item, checkedAt }));
      const report = {
        checkedAt,
        availableCount: items.filter((i) => i.updateAvailable === true).length,
        items
      };
      if (!this._disposed) {
        this._cachedReport = report;
        await this.#persistReport(report);
      }
      return this.#formatReport(report);
    })().finally(() => {
      this._inflightCheck = null;
    });

    return this._inflightCheck;
  }

  async #runPluginUpdate(beforeItem) {
    const isGit = this.#hasGitRepo();
    if (isGit) {
      const statusRes = await this.#exec("git", ["status", "--porcelain"], {
        cwd: this.pluginRoot,
        timeoutMs: 5_000
      });
      if (statusRes.status !== 0) {
        return {
          ok: false,
          message: "无法检查插件 Git 状态",
          output: redact(statusRes.stderr || statusRes.stdout)
        };
      }
      if (trimmed(statusRes.stdout) !== "") {
        return {
          ok: false,
          message: "插件目录有未提交的本地修改，已取消自动更新",
          output: redact(statusRes.stdout)
        };
      }
      const oldHeadRes = await this.#exec("git", ["rev-parse", "HEAD"], { cwd: this.pluginRoot, timeoutMs: 4_000 });
      const oldHead = oldHeadRes.status === 0 && !oldHeadRes.error && !oldHeadRes.timedOut ? trimmed(oldHeadRes.stdout) : "";
      if (!oldHead || !/^[0-9a-f]{7,40}$/i.test(oldHead)) {
        return {
          ok: false,
          message: "无法获取当前 Git HEAD，已取消自动更新",
          output: redact(`${oldHeadRes.stdout || ""}\n${oldHeadRes.stderr || ""}`)
        };
      }
      const pullRes = await this.#exec("git", ["pull", "--ff-only"], {
        cwd: this.pluginRoot,
        timeoutMs: UPDATE_TIMEOUT_MS,
        env: { GIT_TERMINAL_PROMPT: "0" }
      });
      const pullOut = `${pullRes.stdout || ""}\n${pullRes.stderr || ""}`.trim();
      if (pullRes.status !== 0 || pullRes.error || pullRes.timedOut) {
        return {
          ok: false,
          message: pullRes.timedOut ? "git pull 超时" : "git pull --ff-only 失败",
          output: redact(pullOut || (pullRes.error && pullRes.error.message) || "")
        };
      }

      const rollback = async () => {
        await this.#exec("git", ["reset", "--hard", oldHead], {
          cwd: this.pluginRoot,
          timeoutMs: 10_000,
          signal: AbortSignal.timeout(10_000)
        });
      };

      const diffRes = await this.#exec("git", ["diff", "--name-only", oldHead, "HEAD"], {
        cwd: this.pluginRoot,
        timeoutMs: 5_000
      });
      if (diffRes.status !== 0 || diffRes.error || diffRes.timedOut) {
        await rollback();
        return {
          ok: false,
          message: "检查变更文件失败，已回滚到更新前提交",
          output: redact(`${diffRes.stdout || ""}\n${diffRes.stderr || ""}`)
        };
      }
      const changedFiles = trimmed(diffRes.stdout).split(/\r?\n/).filter(Boolean);
      if (changedFiles.some((f) => f === "package.json" || f === "package-lock.json")) {
        const hasLock = existsSync(join(this.pluginRoot, "package-lock.json"));
        const npmArgs = hasLock
          ? ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"]
          : ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"];
        const npmRes = await this.#exec("npm", npmArgs, {
          cwd: this.pluginRoot,
          timeoutMs: UPDATE_TIMEOUT_MS
        });
        if (npmRes.status !== 0 || npmRes.error || npmRes.timedOut) {
          await rollback();
          const hasOldLock = existsSync(join(this.pluginRoot, "package-lock.json"));
          const recoverArgs = hasOldLock
            ? ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"]
            : ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"];
          const recoverRes = await this.#exec("npm", recoverArgs, {
            cwd: this.pluginRoot,
            timeoutMs: UPDATE_TIMEOUT_MS,
            signal: AbortSignal.timeout(UPDATE_TIMEOUT_MS)
          });
          const recoverFailed = recoverRes.status !== 0 || Boolean(recoverRes.error) || Boolean(recoverRes.timedOut);
          const baseMsg = npmRes.timedOut ? "安装依赖超时，已回滚到更新前提交" : "安装依赖失败，已回滚到更新前提交";
          const message = recoverFailed
            ? `${baseMsg}（警告：回滚后恢复依赖失败，请手动执行 npm install）`
            : baseMsg;
          const outParts = [
            `${npmRes.stdout || ""}\n${npmRes.stderr || ""}`.trim(),
            recoverFailed ? `recovery failed: ${recoverRes.stdout || ""}\n${recoverRes.stderr || ""}`.trim() : ""
          ].filter(Boolean);
          return {
            ok: false,
            message,
            output: redact(outParts.join("\n"))
          };
        }
      }
      return {
        ok: true,
        requiresRestart: true,
        message: "插件已更新，请重启 DSH Web 并刷新页面以生效",
        output: redact(pullOut || "Already up to date.")
      };
    }

    const which = typeof this.hooks.which === "function" ? this.hooks.which : whichSync;
    const dshBin = trimmed(which("dsh"));
    if (!dshBin) {
      return {
        ok: false,
        message: "未找到 dsh 命令且非 Git 仓库，请手动更新插件",
        output: ""
      };
    }
    const specs = beforeItem?.updateSource === "github"
      ? [PLUGIN_GITHUB_SPEC, PLUGIN_NPM_SPEC]
      : [PLUGIN_NPM_SPEC, PLUGIN_GITHUB_SPEC];
    let addRes = null;
    let out = "";
    for (const spec of specs) {
      addRes = await this.#exec(dshBin, ["plugin", "--profile", "web", "add", spec], {
        timeoutMs: UPDATE_TIMEOUT_MS
      });
      out = `${addRes.stdout || ""}\n${addRes.stderr || ""}`.trim();
      if (addRes.status === 0 && !addRes.error && !addRes.timedOut) break;
    }
    if (!addRes || addRes.status !== 0 || addRes.error || addRes.timedOut) {
      return {
        ok: false,
        message: addRes && addRes.timedOut ? "插件更新超时" : "dsh plugin add 更新失败",
        output: redact(out || (addRes && addRes.error && addRes.error.message) || "")
      };
    }
    return {
      ok: true,
      requiresRestart: true,
      message: beforeItem?.requiresRestart !== false
        ? "插件已更新，请重启 DSH Web 并刷新页面以生效"
        : "插件已更新",
      output: redact(out)
    };
  }

  async #runAgentUpdate(target, resolved) {
    const pm = resolved ? detectPackageManager(resolved.realpath) : (target.npmPackage ? "npm" : "native");
    let cmd;
    let args;
    if (pm === "native" && resolved && Array.isArray(target.nativeUpdateArgs)) {
      cmd = resolved.execCommand;
      args = [...resolved.execArgsPrefix, ...target.nativeUpdateArgs];
    } else if (pm === "pnpm" && target.npmPackage) {
      cmd = "pnpm";
      args = ["add", "-g", `${target.npmPackage}@latest`];
    } else if (target.npmPackage) {
      cmd = "npm";
      args = ["install", "-g", `${target.npmPackage}@latest`, "--no-audit", "--no-fund"];
    } else {
      return { ok: false, message: `${target.name} 当前安装方式不支持自动更新`, output: "" };
    }

    const res = await this.#exec(cmd, args, { timeoutMs: UPDATE_TIMEOUT_MS });
    const out = `${res.stdout || ""}\n${res.stderr || ""}`.trim();
    if (res.status !== 0 || res.error || res.timedOut) {
      return {
        ok: false,
        message: res.timedOut ? `${target.name} 更新超时` : `${target.name} 更新失败`,
        output: redact(out || (res.error && res.error.message) || "")
      };
    }
    return {
      ok: true,
      requiresRestart: false,
      message: `${target.name} 更新完成`,
      output: redact(out)
    };
  }

  async #applyUpdateLocked(targetId, target) {
    try {
      const cachedItem = this._cachedReport && Array.isArray(this._cachedReport.items)
        ? this._cachedReport.items.find((i) => i.id === targetId)
        : null;
      const beforeItem = (cachedItem && this.#isItemFresh(cachedItem, this._cachedReport.checkedAt))
        ? cachedItem
        : await this.#checkOne(target);
      const previousVersion = beforeItem.currentVersion || null;
      let execResult;
      let skippedBusy = 0;

      if (beforeItem.updateSupported !== true) {
        execResult = {
          ok: false,
          requiresRestart: false,
          message: `${target.name} 当前不支持自动更新`,
          output: ""
        };
      } else {
        const resolved = target.id === PLUGIN_TARGET_ID ? null : resolveTargetBinary(target, this.config, this.hooks);

        execResult = target.id === PLUGIN_TARGET_ID
          ? await this.#runPluginUpdate(beforeItem)
          : await this.#runAgentUpdate(target, resolved);

        if (execResult.ok && target.agentId) {
          if (typeof this.hooks.clearResolutionCache === "function") this.hooks.clearResolutionCache();
          else clearResolutionCache();
          if (this.director && typeof this.director.disposeIdleForAgent === "function") {
            const disposed = this.director.disposeIdleForAgent(target.agentId);
            skippedBusy = disposed && Number.isFinite(disposed.skippedBusy) ? disposed.skippedBusy : 0;
          }
          const catalog = this.catalogs && typeof this.catalogs.get === "function"
            ? this.catalogs.get(target.agentId)
            : (this.catalogs && this.catalogs[target.agentId]);
          if (catalog && typeof catalog.refresh === "function") {
            Promise.resolve(catalog.refresh({ force: true })).catch(() => {});
          }
        }
      }

      const rawReport = await this.getReport({ force: true, targetId });
      const report = {
        ...rawReport,
        updating: rawReport.updating.filter((id) => id !== targetId)
      };
      const afterItem = report.items.find((i) => i.id === targetId) || null;
      const newVersion = afterItem ? afterItem.currentVersion : previousVersion;
      let message = execResult.message;
      if (execResult.ok && skippedBusy > 0) {
        message += `（有 ${skippedBusy} 个进行中的会话将在下轮或空闲重建后使用新版本）`;
      }

      return {
        ok: execResult.ok,
        targetId,
        previousVersion,
        newVersion,
        requiresRestart: Boolean(execResult.requiresRestart),
        skippedBusy,
        message,
        output: execResult.output || "",
        report
      };
    } finally {
      this.updating.delete(targetId);
    }
  }

  async applyUpdate(rawTargetId) {
    const targetId = trimmed(rawTargetId);
    const target = TARGET_BY_ID.get(targetId);
    if (!target) {
      throw Object.assign(new Error(`Unknown update target: ${targetId}`), { code: "INVALID_TARGET" });
    }
    if (this.updating.has(targetId)) {
      throw Object.assign(new Error(`${target.name} is already updating`), { code: "BUSY" });
    }
    this.updating.add(targetId);
    return this.#applyUpdateLocked(targetId, target);
  }

  async applyUpdates(targetIds = []) {
    const unique = [];
    const seen = new Set();
    for (const raw of Array.isArray(targetIds) ? targetIds : []) {
      const id = trimmed(raw);
      if (id === "" || seen.has(id)) continue;
      if (!TARGET_BY_ID.has(id)) {
        throw Object.assign(new Error(`Unknown update target: ${id}`), { code: "INVALID_TARGET" });
      }
      seen.add(id);
      unique.push(id);
    }
    if (unique.length === 0) {
      throw Object.assign(new Error("targetIds must contain at least one valid target"), { code: "INVALID_TARGET" });
    }
    for (const id of unique) {
      if (this.updating.has(id)) {
        const target = TARGET_BY_ID.get(id);
        throw Object.assign(new Error(`${target ? target.name : id} is already updating`), { code: "BUSY" });
      }
    }
    for (const id of unique) this.updating.add(id);
    const results = [];
    try {
      for (const id of unique) {
        results.push(await this.#applyUpdateLocked(id, TARGET_BY_ID.get(id)));
      }
    } finally {
      for (const id of unique) this.updating.delete(id);
    }
    const report = results.length > 0
      ? results[results.length - 1].report
      : await this.getReport({ force: false });
    return {
      ok: results.every((r) => r.ok),
      results,
      report
    };
  }
}
