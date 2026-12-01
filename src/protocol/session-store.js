/**
 * Atomic, bounded on-disk mapping from (dshSessionId, agentId) -> { acpSessionId, cwd }.
 */

import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { trimmed } from "../util.js";

export const REPLAY_GRACE_MS = 300;
export const MAX_SESSIONS = 500;

export class SessionLoadError extends Error {
  constructor(message, { agentName = "agent", cause } = {}) {
    const name = trimmed(agentName) || "agent";
    const detail = trimmed(message) || "unknown error";
    super(
      `Couldn't reopen this conversation's ${name} session: ${detail}\n\n`
      + "Send the message again to continue in a new session. The agent won't see the earlier conversation."
    );
    this.name = "SessionLoadError";
    this.code = "session-load";
    this.agentName = name;
    this.detail = detail;
    if (cause !== undefined) this.cause = cause;
  }

  userMessage(lang = "zh") {
    if (lang === "en") return this.message;
    return (
      `无法恢复上次的 ${this.agentName} 会话：${this.detail}\n\n`
      + "请再发送一条消息，以在新会话中继续。智能体将看不到此前的对话。"
    );
  }
}

export function defaultStorePath() {
  return join(homedir(), ".dsh", "dsh-acp-client", "sessions.json");
}

export function storeKey(dshSessionId, agentId) {
  const session = dshSessionId === undefined || dshSessionId === null || String(dshSessionId) === ""
    ? "default"
    : String(dshSessionId);
  return `${session}::${trimmed(agentId)}`;
}

function readAll(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeAll(file, data) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, file);
  } catch (err) {
    try { unlinkSync(tmp); } catch {}
    throw err;
  }
}

function prune(data, limit = MAX_SESSIONS) {
  const keys = Object.keys(data);
  if (keys.length <= limit) return data;
  keys.sort((a, b) => {
    const ta = Number.isFinite(data[a] && data[a].updatedAt) ? data[a].updatedAt : 0;
    const tb = Number.isFinite(data[b] && data[b].updatedAt) ? data[b].updatedAt : 0;
    return ta - tb;
  });
  for (let i = 0; i < keys.length - limit; i += 1) delete data[keys[i]];
  return data;
}

export function createSessionStore({ path } = {}) {
  const file = trimmed(path) || defaultStorePath();
  let cache = null;
  let mtimeMs = -1;
  let size = -1;

  function loadAll() {
    try {
      const info = statSync(file);
      if (cache !== null && info.mtimeMs === mtimeMs && info.size === size) return cache;
      cache = readAll(file);
      mtimeMs = info.mtimeMs;
      size = info.size;
      return cache;
    } catch {
      cache = {};
      mtimeMs = -1;
      size = -1;
      return cache;
    }
  }

  function saveAll(data) {
    writeAll(file, data);
    cache = data;
    try {
      const info = statSync(file);
      mtimeMs = info.mtimeMs;
      size = info.size;
    } catch {
      mtimeMs = -1;
      size = -1;
    }
  }

  return {
    path: file,
    get(dshSessionId, agentId) {
      const entry = loadAll()[storeKey(dshSessionId, agentId)];
      if (!entry || typeof entry !== "object") return undefined;
      const acpSessionId = trimmed(entry.acpSessionId);
      if (acpSessionId === "") return undefined;
      return {
        acpSessionId,
        cwd: typeof entry.cwd === "string" ? entry.cwd : "",
        agentId: typeof entry.agentId === "string" ? entry.agentId : "",
        startFresh: entry.startFresh === true,
        updatedAt: entry.updatedAt
      };
    },
    save(dshSessionId, agentId, { acpSessionId, cwd } = {}) {
      const id = trimmed(acpSessionId);
      if (id === "") return;
      const all = { ...loadAll() };
      all[storeKey(dshSessionId, agentId)] = {
        acpSessionId: id,
        cwd: typeof cwd === "string" ? cwd : "",
        agentId: typeof agentId === "string" ? agentId : "",
        startFresh: false,
        updatedAt: Date.now()
      };
      saveAll(prune(all));
    },
    markFresh(dshSessionId, agentId) {
      const all = { ...loadAll() };
      const key = storeKey(dshSessionId, agentId);
      const prev = all[key] && typeof all[key] === "object" ? all[key] : {};
      all[key] = { ...prev, startFresh: true, updatedAt: Date.now() };
      saveAll(all);
    },
    clear(dshSessionId, agentId) {
      const all = { ...loadAll() };
      const key = storeKey(dshSessionId, agentId);
      if (!Object.hasOwn(all, key)) return;
      delete all[key];
      saveAll(all);
    }
  };
}

export const SESSION_STATE_UPDATES = new Set([
  "session_info_update",
  "config_option_update",
  "current_mode_update",
  "available_commands_update",
  "usage_update"
]);

export function isReplayConversationUpdate(kind) {
  if (typeof kind !== "string" || kind === "") return false;
  if (SESSION_STATE_UPDATES.has(kind)) return false;
  if (kind === "replay_complete") return false;
  return true;
}
