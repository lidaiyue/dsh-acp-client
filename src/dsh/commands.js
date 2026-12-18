/**
 * ACP slash command & skill catalog parser, per-(session|agent|cwd) store,
 * and atomic disk cache for DSH `/` trigger integration.
 */

import { readFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isObject, trimmed } from "../util.js";

export const COMMAND_CACHE_TTL_MS = 5 * 60 * 1000;
export const COMMAND_RETRY_INTERVAL_MS = 30 * 1000;
export const DEFAULT_COMMANDS_GRACE_MS = 1500;
export const MAX_COMMAND_CACHE_ENTRIES = 120;
const MAX_COMMAND_NAME_LEN = 120;
const MAX_COMMANDS_PER_AGENT = 500;

export function defaultCommandCachePath() {
  return join(homedir(), ".dsh", "dsh-acp-client", "commands.json");
}

export function normalizeCommandName(raw) {
  if (typeof raw !== "string") return "";
  let name = raw.trim();
  if (name.startsWith("/")) name = name.slice(1).trim();
  if (name === "" || name.length > MAX_COMMAND_NAME_LEN) return "";
  if (/\s/.test(name) || /[\u0000-\u001f\u007f]/.test(name)) return "";
  return name;
}

function isSkillTag(value) {
  if (typeof value !== "string") return false;
  const s = value.trim().toLowerCase();
  return s === "skill" || s === "skills" || /(?:^|[-_:/])skills?(?:$|[-_:/])/.test(s);
}

function detectCommandKind(raw) {
  if (!isObject(raw)) return "command";
  const meta = isObject(raw._meta) ? raw._meta : null;
  if (meta && meta.isSkill === true) return "skill";
  const tags = [
    raw.type,
    raw.kind,
    raw.category,
    meta && meta.kind,
    meta && meta.type,
    meta && meta.category,
    meta && meta.source
  ];
  return tags.some(isSkillTag) ? "skill" : "command";
}

export function normalizeAvailableCommand(raw) {
  if (!isObject(raw)) return null;
  const name = normalizeCommandName(raw.name);
  if (name === "") return null;
  const description = typeof raw.description === "string" ? raw.description.trim() : "";
  const inputObj = isObject(raw.input) ? raw.input : null;
  const hint = trimmed(
    inputObj && typeof inputObj.hint === "string"
      ? inputObj.hint
      : (typeof raw.inputHint === "string" ? raw.inputHint : "")
  );
  const kind = detectCommandKind(raw);
  return {
    name,
    description,
    ...(hint !== "" ? { input: { hint } } : {}),
    ...(kind === "skill" ? { kind: "skill" } : {})
  };
}

export function parseAvailableCommands(payload) {
  if (!isObject(payload)) return null;
  const rawList = Array.isArray(payload.availableCommands)
    ? payload.availableCommands
    : (payload.sessionUpdate === "available_commands_update" && Array.isArray(payload.commands)
        ? payload.commands
        : null);
  if (rawList === null) return null;

  const commands = [];
  const seen = new Set();
  for (const item of rawList) {
    const normalized = normalizeAvailableCommand(item);
    if (!normalized || seen.has(normalized.name)) continue;
    seen.add(normalized.name);
    commands.push(normalized);
    if (commands.length >= MAX_COMMANDS_PER_AGENT) break;
  }
  return { commands };
}

function cloneCommand(cmd) {
  return {
    name: cmd.name,
    description: cmd.description || "",
    ...(cmd.input && cmd.input.hint ? { input: { hint: cmd.input.hint } } : {}),
    ...(cmd.kind === "skill" ? { kind: "skill" } : {})
  };
}

export function sameCommandList(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (!x || !y) return false;
    if (x.name !== y.name || (x.description || "") !== (y.description || "")) return false;
    const hx = x.input && x.input.hint ? x.input.hint : "";
    const hy = y.input && y.input.hint ? y.input.hint : "";
    if (hx !== hy || (x.kind || "command") !== (y.kind || "command")) return false;
  }
  return true;
}

function readCacheFile(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function normalizeCwdKey(cwd) {
  const s = trimmed(cwd);
  if (s === "") return "";
  return s.length > 1 ? s.replace(/[\\/]+$/, "") : s;
}

export function workspaceCacheKey(agentId, cwd = "") {
  const id = trimmed(agentId);
  const dir = normalizeCwdKey(cwd);
  return dir === "" ? id : `${id}\0${dir}`;
}

export function sessionCommandKey(sessionId, agentId) {
  const sid = sessionId === undefined || sessionId === null ? "" : String(sessionId).trim();
  const id = trimmed(agentId);
  return sid === "" || id === "" ? "" : `${sid}::${id}`;
}

export function createCommandCacheStore({ path, maxEntries = MAX_COMMAND_CACHE_ENTRIES } = {}) {
  const file = trimmed(path) || defaultCommandCachePath();
  const limit = Number.isFinite(maxEntries) && maxEntries > 0 ? Math.floor(maxEntries) : MAX_COMMAND_CACHE_ENTRIES;
  const data = readCacheFile(file);
  let writeChain = Promise.resolve();
  let dirty = false;
  let scheduled = false;
  let seq = 0;

  const prune = () => {
    const keys = Object.keys(data);
    if (keys.length <= limit) return;
    keys.sort((a, b) => {
      const ta = Number.isFinite(data[a] && data[a].updatedAt) ? data[a].updatedAt : 0;
      const tb = Number.isFinite(data[b] && data[b].updatedAt) ? data[b].updatedAt : 0;
      return ta - tb;
    });
    for (let i = 0; i < keys.length - limit; i += 1) delete data[keys[i]];
  };

  const flush = () => {
    scheduled = false;
    if (!dirty) return;
    dirty = false;
    prune();
    const payload = JSON.stringify(data, null, 2) + "\n";
    seq += 1;
    const tmp = `${file}.${process.pid}.${Date.now()}.${seq}.tmp`;
    writeChain = writeChain.then(async () => {
      try {
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        await writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
        await rename(tmp, file);
      } catch {
        try { await unlink(tmp); } catch {}
      }
    });
  };

  return {
    path: file,
    get(key) {
      const k = trimmed(key);
      if (k === "") return undefined;
      const entry = data[k];
      if (!isObject(entry) || !Array.isArray(entry.commands)) return undefined;
      const parsed = parseAvailableCommands({ availableCommands: entry.commands });
      if (!parsed) return undefined;
      return {
        commands: parsed.commands,
        updatedAt: Number.isFinite(entry.updatedAt) && entry.updatedAt > 0 ? entry.updatedAt : 0
      };
    },
    save(key, commands, updatedAt = Date.now()) {
      const k = trimmed(key);
      if (k === "" || !Array.isArray(commands)) return;
      const parsed = parseAvailableCommands({ availableCommands: commands });
      if (!parsed) return;
      data[k] = {
        commands: parsed.commands.map(cloneCommand),
        updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : Date.now()
      };
      dirty = true;
      if (!scheduled) {
        scheduled = true;
        queueMicrotask(flush);
      }
    },
    flush() {
      flush();
      return writeChain;
    }
  };
}

export class AcpCommandStore {
  constructor({ loader, cache, ttlMs = COMMAND_CACHE_TTL_MS, retryIntervalMs = COMMAND_RETRY_INTERVAL_MS, graceMs = DEFAULT_COMMANDS_GRACE_MS } = {}) {
    this.loader = typeof loader === "function" ? loader : undefined;
    this.cache = cache && typeof cache.get === "function" && typeof cache.save === "function" ? cache : undefined;
    this.ttlMs = Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : COMMAND_CACHE_TTL_MS;
    this.retryIntervalMs = Number.isFinite(retryIntervalMs) && retryIntervalMs >= 0 ? retryIntervalMs : COMMAND_RETRY_INTERVAL_MS;
    this.graceMs = Number.isFinite(graceMs) && graceMs >= 0 ? graceMs : DEFAULT_COMMANDS_GRACE_MS;

    this.bySession = new Map(); // `${sessionId}::${agentId}` -> { commands, updatedAt, cwd }
    this.byWorkspace = new Map(); // `${agentId}\0${cwd}` or `${agentId}` -> { commands, updatedAt }
    this.lastAttempts = new Map(); // key -> timestamp
    this.inflight = new Map(); // key -> Promise
    this.disposed = false;
  }

  #readEntry(key) {
    if (key === "") return undefined;
    const mem = this.byWorkspace.get(key);
    if (mem) return mem;
    if (this.cache) {
      const persisted = this.cache.get(key);
      if (persisted) {
        this.byWorkspace.set(key, persisted);
        return persisted;
      }
    }
    return undefined;
  }

  #saveEntry(key, commands, updatedAt = Date.now()) {
    if (key === "") return;
    const cloned = commands.map(cloneCommand);
    this.byWorkspace.set(key, { commands: cloned, updatedAt });
    if (this.cache) {
      try { this.cache.save(key, cloned, updatedAt); } catch {}
    }
  }

  record({ sessionId = "", agentId = "", cwd = "", commands } = {}) {
    const id = trimmed(agentId);
    if (id === "" || !Array.isArray(commands)) return false;
    const parsed = parseAvailableCommands({ availableCommands: commands });
    if (!parsed) return false;

    const now = Date.now();
    const list = parsed.commands.map(cloneCommand);
    const skey = sessionCommandKey(sessionId, id);
    const dir = normalizeCwdKey(cwd);
    if (skey !== "") {
      this.bySession.set(skey, { commands: list, updatedAt: now, cwd: dir });
    }
    if (dir !== "") {
      this.#saveEntry(workspaceCacheKey(id, dir), list, now);
    }
    const agentKey = workspaceCacheKey(id, "");
    const existingAgent = this.#readEntry(agentKey);
    if (list.length > 0 || !existingAgent) {
      this.#saveEntry(agentKey, list, now);
    }
    return true;
  }

  get({ sessionId = "", agentId = "", cwd = "" } = {}) {
    const id = trimmed(agentId);
    if (id === "") return { commands: [], source: "none", updatedAt: 0, stale: false };

    const skey = sessionCommandKey(sessionId, id);
    if (skey !== "") {
      const live = this.bySession.get(skey);
      if (live) {
        return {
          commands: live.commands.map(cloneCommand),
          source: "live",
          updatedAt: live.updatedAt,
          stale: false
        };
      }
    }

    const now = Date.now();
    const dir = normalizeCwdKey(cwd);
    if (dir !== "") {
      const wsEntry = this.#readEntry(workspaceCacheKey(id, dir));
      if (wsEntry) {
        const stale = this.ttlMs > 0 ? now - wsEntry.updatedAt >= this.ttlMs : false;
        return {
          commands: wsEntry.commands.map(cloneCommand),
          source: "cache",
          updatedAt: wsEntry.updatedAt,
          stale
        };
      }
    }

    const agentEntry = this.#readEntry(workspaceCacheKey(id, ""));
    if (agentEntry) {
      const stale = dir !== "" || (this.ttlMs > 0 && now - agentEntry.updatedAt >= this.ttlMs);
      return {
        commands: agentEntry.commands.map(cloneCommand),
        source: dir !== "" ? "fallback" : "cache",
        updatedAt: agentEntry.updatedAt,
        stale
      };
    }

    return { commands: null, source: "none", updatedAt: 0, stale: true };
  }

  canAttempt(agentId, cwd = "", { force = false } = {}) {
    if (force) return true;
    const key = workspaceCacheKey(agentId, cwd);
    const last = this.lastAttempts.get(key) || 0;
    return !last || Date.now() - last >= this.retryIntervalMs;
  }

  async refresh({ agentId = "", cwd = "", force = false, graceMs } = {}) {
    const id = trimmed(agentId);
    if (this.disposed || id === "" || !this.loader) {
      const cur = this.get({ agentId: id, cwd });
      return { commands: cur.commands || [], source: cur.source, updatedAt: cur.updatedAt, stale: cur.stale };
    }
    const dir = normalizeCwdKey(cwd);
    const key = workspaceCacheKey(id, dir);
    const existing = this.inflight.get(key);
    if (existing) return existing;

    const current = this.get({ agentId: id, cwd: dir });
    if (!force && current.commands !== null && !current.stale) {
      return current;
    }
    if (!this.canAttempt(id, dir, { force })) {
      return { commands: current.commands || [], source: current.source, updatedAt: current.updatedAt, stale: current.stale };
    }

    this.lastAttempts.set(key, Date.now());
    const waitMs = Number.isFinite(graceMs) && graceMs >= 0 ? graceMs : this.graceMs;
    const job = Promise.resolve()
      .then(() => this.loader(dir, id, { graceMs: waitMs }))
      .then((result) => {
        if (this.disposed) return { commands: [], source: "none", updatedAt: 0, stale: false };
        if (Array.isArray(result)) {
          this.record({ agentId: id, cwd: dir, commands: result });
          return this.get({ agentId: id, cwd: dir });
        }
        const cur = this.get({ agentId: id, cwd: dir });
        return { commands: cur.commands || [], source: cur.source, updatedAt: cur.updatedAt, stale: cur.stale };
      })
      .catch(() => {
        const cur = this.get({ agentId: id, cwd: dir });
        return { commands: cur.commands || [], source: cur.source, updatedAt: cur.updatedAt, stale: cur.stale };
      })
      .finally(() => {
        if (this.inflight.get(key) === job) this.inflight.delete(key);
      });

    this.inflight.set(key, job);
    return job;
  }

  scheduleRefresh({ agentId = "", cwd = "" } = {}) {
    if (this.disposed || !this.loader) return;
    const id = trimmed(agentId);
    if (id === "") return;
    const dir = normalizeCwdKey(cwd);
    const key = workspaceCacheKey(id, dir);
    if (this.inflight.has(key) || !this.canAttempt(id, dir)) return;
    void this.refresh({ agentId: id, cwd: dir }).catch(() => {});
  }

  releaseSession(sessionId) {
    const sid = sessionId === undefined || sessionId === null ? "" : String(sessionId).trim();
    if (sid === "") return;
    const prefix = `${sid}::`;
    for (const key of [...this.bySession.keys()]) {
      if (key.startsWith(prefix)) this.bySession.delete(key);
    }
  }

  dispose() {
    this.disposed = true;
    this.inflight.clear();
    if (this.cache && typeof this.cache.flush === "function") {
      try { void this.cache.flush(); } catch {}
    }
  }
}
