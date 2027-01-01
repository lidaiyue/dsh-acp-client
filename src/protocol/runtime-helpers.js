/**
 * Pure configuration, environment filtering, and wire-parameter helpers for AcpSessionRuntime.
 */

import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { isAbsolute } from "node:path";
import { isAbs, isObject, trimmed } from "../util.js";

const require = createRequire(import.meta.url);
const PKG_VERSION = (() => {
  try { return String(require("../../package.json").version || "0.0.0"); } catch { return "0.0.0"; }
})();
const CLIENT_INFO = Object.freeze({ name: "dsh-acp-client", version: PKG_VERSION });
export const DEFAULT_COMMAND = "codebuddy";
export const DEFAULT_ARGS = Object.freeze(["--acp"]);
export const DEFAULT_PERMISSION_TIMEOUT_MS = 0;

export const MAX_WRITE_BUFFER = 16 * 1024 * 1024;
export const INIT_TIMEOUT_MS = 20_000;
export const CANCEL_WAIT_MS = 2_000;
export const CANCEL_ACK_GRACE_MS = 2_500;
export const CODEBUDDY_POST_CANCEL_SETTLE_MS = 650;
export const POST_CANCEL_RETRY_WINDOW_MS = 10_000;
export const POST_CANCEL_RETRY_DELAYS_MS = Object.freeze([400, 700, 1000]);
export const ACTIVITY_EVENT_TYPES = new Set(["text", "thought", "tool", "subagent", "plan", "notice", "permission", "elicitation"]);

export const TERMINAL_TOOL_STATUS = new Set(["completed", "failed", "cancelled", "rejected"]);
export const TERMINAL_SUBAGENT_STATUS = new Set(["done", "failed", "cancelled"]);
export const ACTIVE_TURN_UPDATES = new Set([
  "agent_message_chunk",
  "agent_message",
  "agent_thought_chunk",
  "agent_thought",
  "tool_call",
  "tool_call_update",
  "tool_call_content_chunk"
]);
export const MAX_PERMISSION_OUTCOMES = 256;
export const MAX_TERMINALS = 256;
export const MAX_CHILD_SESSIONS = 256;

const ENV_PASSTHROUGH = [
  /^PATH$/i,
  /^HOME$/i,
  /^USER$/i,
  /^LOGNAME$/i,
  /^SHELL$/i,
  /^PWD$/i,
  /^TERM.*$/i,
  /^COLORTERM$/i,
  /^LANG$/i,
  /^LC_[A-Z]+$/i,
  /^TZ$/i,
  /^TMPDIR$/i,
  /^TEMP$/i,
  /^TMP$/i,
  /^XDG_[A-Z_]+$/i,
  /^EDITOR$/i,
  /^VISUAL$/i,
  /^SSH_AUTH_SOCK$/i,
  /^NODE_EXTRA_CA_CERTS$/i,
  /^HTTPS?_PROXY$/i,
  /^ALL_PROXY$/i,
  /^NO_PROXY$/i,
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
  /^(?:ANTHROPIC|OPENAI|GEMINI|GOOGLE|XAI|GROK|CLAUDE|CODEBUDDY|CODEX|ANTIGRAVITY|VERTEX)_/i
];

export function agentEnv(source, extra) {
  const env = {};
  for (const [key, value] of Object.entries(source || {})) {
    if (value === undefined) continue;
    if (ENV_PASSTHROUGH.some((re) => re.test(key))) env[key] = value;
  }
  if (isObject(extra)) {
    const isWin = process.platform === "win32";
    for (const [key, value] of Object.entries(extra)) {
      if (value === undefined) continue;
      if (isWin) {
        const lower = key.toLowerCase();
        for (const existing of Object.keys(env)) {
          if (existing !== key && existing.toLowerCase() === lower) delete env[existing];
        }
      }
      env[key] = value;
    }
  }
  return env;
}

export class WorkspaceError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "WorkspaceError";
    this.code = code;
  }
}

export function explainAgentError(err, command = DEFAULT_COMMAND, loginName = "ACP") {
  const text = err && typeof err === "object" && err.message ? String(err.message) : String(err ?? "");
  const code = err && typeof err === "object" && err.code ? String(err.code) : "";
  const who = trimmed(loginName) || "ACP";
  if (code === "ENOENT" || /无法启动/.test(text)) {
    return `无法启动 ${command}，请确认已安装并在 PATH 中。请先在终端使用官方 CLI 登录 ${who}。`;
  }
  if (/auth|login|unauthoriz|unauthenticated|sign[- ]?in|not logged|未登录|凭证|credential/i.test(text)) {
    return `${who} 未能通过认证。请先在终端使用官方 CLI 登录后再试（不会从桌面端读取登录态）。`;
  }
  return text;
}

export function resolveRuntimeConfig(config = {}) {
  const command = trimmed(config.command) || DEFAULT_COMMAND;
  const args = Array.isArray(config.args) && config.args.every((item) => typeof item === "string")
    ? config.args.slice()
    : DEFAULT_ARGS.slice();
  let env;
  if (isObject(config.env)) {
    env = {};
    for (const [k, v] of Object.entries(config.env)) {
      if (typeof k === "string" && typeof v === "string") env[k] = v;
    }
  }
  return { command, args, env };
}

export function initializeParams(agentId = "") {
  const elicitation = { form: {} };
  const clientCapabilities = {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
    session: { notices: {}, compaction: {} },
    subagents: {},
    elicitation
  };
  if (trimmed(agentId) === "codebuddy") {
    clientCapabilities._meta = {
      "codebuddy.ai": {
        terminalOutput: true,
        terminalOutputChunk: true,
        question: true
      }
    };
  }
  return {
    protocolVersion: 2,
    info: CLIENT_INFO,
    capabilities: { elicitation },
    clientCapabilities,
    clientInfo: CLIENT_INFO
  };
}

export function formatProcessExit({ code = null, signal = null, spawnFailure = "", stderr = "" } = {}) {
  if (trimmed(stderr) !== "") return stderr;
  if (trimmed(spawnFailure) !== "") return spawnFailure;
  if (typeof signal === "string" && signal !== "") return `agent exited after signal ${signal}`;
  if (code !== null && code !== undefined) return `agent exited with code ${code}`;
  return "agent exited";
}

export function isMethodNotFound(err) {
  const text = err && err.message ? String(err.message) : String(err ?? "");
  return /-32601\b/.test(text) || /method not found/i.test(text);
}

export async function assertWorkspace(cwd) {
  if (trimmed(cwd) === "") {
    throw new WorkspaceError("cwd-required", "workspace path is required");
  }
  const dir = cwd.trim();
  if (!isAbs(dir) && !isAbsolute(dir)) {
    throw new WorkspaceError("cwd-not-absolute", "workspace path must be an absolute directory");
  }
  let info;
  try { info = await stat(dir); } catch {
    throw new WorkspaceError("cwd-missing", "workspace directory does not exist");
  }
  if (!info.isDirectory()) {
    throw new WorkspaceError("cwd-not-directory", "workspace path is not a directory");
  }
  return dir;
}

export function unwrapUpdateParams(params) {
  if (!isObject(params)) return { sessionId: "", update: {} };
  const sessionId = trimmed(params.sessionId);
  if (isObject(params.update)) return { sessionId, update: params.update };
  const update = { ...params };
  delete update.sessionId;
  return { sessionId, update };
}

let nextConnSeq = 1;
export function mintConnectionId(dshSessionId, agentId) {
  const s = trimmed(dshSessionId) || "session";
  const a = trimmed(agentId) || "agent";
  return `${s}::${a}::${nextConnSeq++}-${randomBytes(3).toString("hex")}`;
}
