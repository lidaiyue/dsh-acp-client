/**
 * Atomic, bounded on-disk mapping from (dshSessionId, agentId) -> { acpSessionId, cwd }.
 */

import { randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { trimmed } from "../util.js";

export const REPLAY_GRACE_MS = 300;
const MAX_SESSIONS = 500;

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

function defaultStorePath() {
  return join(homedir(), ".dsh", "dsh-acp-client", "sessions.json");
}

function storeKey(dshSessionId, agentId) {
  const session = dshSessionId === undefined || dshSessionId === null || String(dshSessionId) === ""
    ? "default"
    : String(dshSessionId);
  return `${encodeURIComponent(session)}::${encodeURIComponent(trimmed(agentId))}`;
}

function statSignature(info) {
  return { ino: info.ino, ctimeMs: info.ctimeMs, mtimeMs: info.mtimeMs, size: info.size };
}

function sameSignature(a, b) {
  return Boolean(
    a && b
    && a.ino === b.ino
    && a.ctimeMs === b.ctimeMs
    && a.mtimeMs === b.mtimeMs
    && a.size === b.size
  );
}

function readAll(file) {
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return { ok: true, data: {} };
    return { ok: false, error: err };
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { ok: true, data: parsed };
    }
  } catch {}
  let quarantined = false;
  try {
    renameSync(file, `${file}.corrupt-${Date.now()}-${randomUUID().slice(0, 8)}`);
    quarantined = true;
  } catch {
    try {
      copyFileSync(file, `${file}.corrupt-${Date.now()}-${randomUUID().slice(0, 8)}`);
    } catch {}
  }
  return { ok: true, data: {}, corrupt: true, quarantined };
}

function writeAll(file, data) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let fd;
  try {
    fd = openSync(tmp, "wx", 0o600);
    writeFileSync(fd, JSON.stringify(data, null, 2) + "\n", "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, file);
  } catch (err) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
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

function withStoreLock(file, fn) {
  const lockPath = `${file}.lock`;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 2000;
  let fd;
  while (fd === undefined) {
    try {
      fd = openSync(lockPath, "wx", 0o600);
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
      try {
        const info = statSync(lockPath);
        if (Date.now() - info.mtimeMs > 10_000) {
          const recheck = statSync(lockPath);
          if (recheck.ino === info.ino && recheck.dev === info.dev && Date.now() - recheck.mtimeMs > 10_000) {
            unlinkSync(lockPath);
            continue;
          }
        }
      } catch {}
      if (Date.now() >= deadline) throw new Error("session-store lock timeout");
      // Short synchronous backoff using Atomics.wait (works without busy-spinning).
      const sab = new SharedArrayBuffer(4);
      Atomics.wait(new Int32Array(sab), 0, 0, 10);
    }
  }
  let lockStat = null;
  try {
    try { lockStat = fstatSync(fd); } catch {}
    writeFileSync(fd, `${process.pid}\n`, "utf8");
    return fn();
  } finally {
    try { closeSync(fd); } catch {}
    try {
      if (!lockStat) {
        unlinkSync(lockPath);
      } else {
        const cur = statSync(lockPath);
        if (cur.ino === lockStat.ino && cur.dev === lockStat.dev) {
          unlinkSync(lockPath);
        }
      }
    } catch {}
  }
}

export function createSessionStore({ path } = {}) {
  const file = trimmed(path) || defaultStorePath();
  let cache = null;
  let sig = null;

  function loadAll({ fresh = false } = {}) {
    let info;
    try {
      info = statSync(file);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        cache = {};
        sig = null;
        return { ok: true, data: cache };
      }
      return { ok: false, error: err, data: cache || {} };
    }
    const nextSig = statSignature(info);
    if (!fresh && cache !== null && sameSignature(sig, nextSig)) {
      return { ok: true, data: cache };
    }
    const read = readAll(file);
    if (!read.ok) {
      return { ok: false, error: read.error, data: cache || {} };
    }
    cache = read.data;
    sig = read.corrupt ? (read.quarantined ? null : nextSig) : nextSig;
    return { ok: true, data: cache };
  }

  function saveAll(data) {
    writeAll(file, data);
    cache = data;
    try {
      sig = statSignature(statSync(file));
    } catch {
      sig = null;
    }
  }

  return {
    path: file,
    get(dshSessionId, agentId) {
      const entry = loadAll().data[storeKey(dshSessionId, agentId)];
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
      withStoreLock(file, () => {
        const loaded = loadAll({ fresh: true });
        if (!loaded.ok) return;
        const all = { ...loaded.data };
        all[storeKey(dshSessionId, agentId)] = {
          acpSessionId: id,
          cwd: typeof cwd === "string" ? cwd : "",
          agentId: typeof agentId === "string" ? agentId : "",
          startFresh: false,
          updatedAt: Date.now()
        };
        saveAll(prune(all));
      });
    },
    markFresh(dshSessionId, agentId) {
      withStoreLock(file, () => {
        const loaded = loadAll({ fresh: true });
        if (!loaded.ok) return;
        const all = { ...loaded.data };
        const key = storeKey(dshSessionId, agentId);
        const prev = all[key] && typeof all[key] === "object" ? all[key] : {};
        all[key] = { ...prev, startFresh: true, updatedAt: Date.now() };
        saveAll(prune(all));
      });
    },
    clear(dshSessionId, agentId) {
      withStoreLock(file, () => {
        const loaded = loadAll({ fresh: true });
        if (!loaded.ok) return;
        const all = { ...loaded.data };
        const key = storeKey(dshSessionId, agentId);
        if (!Object.hasOwn(all, key)) return;
        delete all[key];
        saveAll(all);
      });
    }
  };
}

const SESSION_STATE_UPDATES = new Set([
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
