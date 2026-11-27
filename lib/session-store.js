/**
 * Persist ACP session ids beside a DSH session so a later process can
 * call session/load or session/resume for the same DSH session and the same agent.
 * Catalog refreshes and live-process reuse do not use this store.
 */
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { negotiateInitialize } from "./dialect.js";

export const REPLAY_GRACE_MS = 300;

export class SessionLoadError extends Error {
  constructor(message, { agentName = "agent", cause } = {}) {
    const name = typeof agentName === "string" && agentName.trim() !== "" ? agentName.trim() : "agent";
    const detail = typeof message === "string" && message.trim() !== "" ? message.trim() : "unknown error";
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
  const agent = typeof agentId === "string" && agentId.trim() !== "" ? agentId.trim() : "";
  return session + "::" + agent;
}

function readAll(path) {
  try {
    const raw = readFileSync(path, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Replace the store atomically. A direct `writeFileSync` that dies mid-write
 * leaves invalid JSON, and `readAll` then answers `{}` — one crash would lose
 * every conversation-to-agent mapping on the machine. The temp file also keeps
 * the map private, since it names session ids and working directories.
 */
function writeAll(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + "." + process.pid + ".tmp";
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, path);
}

export function createSessionStore({ path } = {}) {
  const file = typeof path === "string" && path.trim() !== "" ? path.trim() : defaultStorePath();
  let cache = null;
  let cacheMtimeMs = -1;
  let cacheSize = -1;

  function loadAll() {
    try {
      const info = statSync(file);
      if (cache !== null && info.mtimeMs === cacheMtimeMs && info.size === cacheSize) {
        return cache;
      }
      const next = readAll(file);
      cache = next;
      cacheMtimeMs = info.mtimeMs;
      cacheSize = info.size;
      return next;
    } catch {
      cache = {};
      cacheMtimeMs = -1;
      cacheSize = -1;
      return cache;
    }
  }

  function saveAll(data) {
    writeAll(file, data);
    cache = data;
    try {
      const info = statSync(file);
      cacheMtimeMs = info.mtimeMs;
      cacheSize = info.size;
    } catch {
      cacheMtimeMs = -1;
      cacheSize = -1;
    }
  }

  return {
    path: file,
    get(dshSessionId, agentId) {
      const all = loadAll();
      const entry = all[storeKey(dshSessionId, agentId)];
      if (!entry || typeof entry !== "object") return undefined;
      const acpSessionId = typeof entry.acpSessionId === "string" ? entry.acpSessionId.trim() : "";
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
      const id = typeof acpSessionId === "string" ? acpSessionId.trim() : "";
      if (id === "") return;
      const all = { ...loadAll() };
      all[storeKey(dshSessionId, agentId)] = {
        acpSessionId: id,
        cwd: typeof cwd === "string" ? cwd : "",
        agentId: typeof agentId === "string" ? agentId : "",
        startFresh: false,
        updatedAt: Date.now()
      };
      saveAll(all);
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

/**
 * Whether initialize can reopen a saved session.
 * v2: any `capabilities.session` object (resume is baseline; claude-agent-acp
 * does not advertise a separate `resume` key). v1: `loadSession`, or
 * `sessionCapabilities.resume` / `load`.
 */
export function canLoadSession(init) {
  return negotiateInitialize(init).loadSession;
}

/** Session-state updates that should still apply while history is replayed. */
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
