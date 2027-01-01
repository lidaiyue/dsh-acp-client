/**
 * ACP slash command & skill catalog parser, per-(session|agent|cwd) store,
 * and atomic disk cache for DSH `/` trigger integration.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { isObject, readJsonObjectSync, trimmed, writeJsonAtomic } from "../util.js";

const COMMAND_CACHE_TTL_MS = 5 * 60 * 1000;
const COMMAND_RETRY_INTERVAL_MS = 30 * 1000;
export const DEFAULT_COMMANDS_GRACE_MS = 1500;
const MAX_COMMAND_CACHE_ENTRIES = 120;
const MAX_COMMAND_NAME_LEN = 120;
const MAX_COMMANDS_PER_AGENT = 500;

function defaultCommandCachePath() {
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

function normalizeCwdForLoader(cwd) {
  const s = trimmed(cwd);
  if (s === "") return "";
  if (s === "/" || s === "\\") return "/";
  if (/^[A-Za-z]:[\\/]+$/.test(s)) return `${s[0]}:/`;
  return s.replace(/[\\/]+$/, "");
}

function normalizeCwdKey(cwd, platform = process.platform) {
  const base = normalizeCwdForLoader(cwd);
  if (base === "") return "";
  return platform === "win32" ? base.replace(/\\/g, "/").toLowerCase() : base;
}

function workspaceCacheKey(agentId, cwd = "") {
  const id = trimmed(agentId);
  const dir = normalizeCwdKey(cwd);
  return dir === "" ? id : `${id}\0${dir}`;
}

function sessionCommandKey(sessionId, agentId) {
  const sid = sessionId === undefined || sessionId === null ? "" : String(sessionId).trim();
  const id = trimmed(agentId);
  return sid === "" || id === "" ? "" : `${sid}::${id}`;
}

export function createCommandCacheStore({ path, maxEntries = MAX_COMMAND_CACHE_ENTRIES } = {}) {
  const file = trimmed(path) || defaultCommandCachePath();
  const limit = Number.isFinite(maxEntries) && maxEntries > 0 ? Math.floor(maxEntries) : MAX_COMMAND_CACHE_ENTRIES;
  const rawData = readJsonObjectSync(file);
  const data = Object.create(null);
  for (const k of Object.keys(rawData)) {
    if (Object.hasOwn(rawData, k)) data[k] = rawData[k];
  }
  let writeChain = Promise.resolve();
  let dirty = false;
  let scheduled = false;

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
    writeChain = writeChain.then(() => writeJsonAtomic(file, data));
  };

  return {
    path: file,
    get(key) {
      const k = trimmed(key);
      if (k === "" || !Object.hasOwn(data, k)) return undefined;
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
  constructor({ loader, cache, ttlMs = COMMAND_CACHE_TTL_MS, retryIntervalMs = COMMAND_RETRY_INTERVAL_MS, graceMs = DEFAULT_COMMANDS_GRACE_MS, maxEntries = MAX_COMMAND_CACHE_ENTRIES } = {}) {
    this.loader = typeof loader === "function" ? loader : undefined;
    this.cache = cache && typeof cache.get === "function" && typeof cache.save === "function" ? cache : undefined;
    this.ttlMs = Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : COMMAND_CACHE_TTL_MS;
    this.retryIntervalMs = Number.isFinite(retryIntervalMs) && retryIntervalMs >= 0 ? retryIntervalMs : COMMAND_RETRY_INTERVAL_MS;
    this.graceMs = Number.isFinite(graceMs) && graceMs >= 0 ? graceMs : DEFAULT_COMMANDS_GRACE_MS;
    this.maxEntries = Number.isFinite(maxEntries) && maxEntries > 0 ? Math.floor(maxEntries) : MAX_COMMAND_CACHE_ENTRIES;

    this.bySession = new Map(); // `${sessionId}::${agentId}` -> { commands, updatedAt, cwd }
    this.byWorkspace = new Map(); // `${agentId}\0${cwd}` or `${agentId}` -> { commands, updatedAt }
    this.lastAttempts = new Map(); // key -> timestamp
    this.inflight = new Map(); // key -> Promise
    this.disposed = false;
  }

  #setBounded(map, key, value) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    while (map.size > this.maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  #readEntry(key) {
    if (key === "") return undefined;
    const mem = this.byWorkspace.get(key);
    if (mem) return mem;
    if (this.cache) {
      const persisted = this.cache.get(key);
      if (persisted) {
        this.#setBounded(this.byWorkspace, key, persisted);
        return persisted;
      }
    }
    return undefined;
  }

  #saveEntry(key, commands, updatedAt = Date.now()) {
    if (key === "") return;
    const cloned = commands.map(cloneCommand);
    this.#setBounded(this.byWorkspace, key, { commands: cloned, updatedAt });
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
      this.#setBounded(this.bySession, skey, { commands: list, updatedAt: now, cwd: dir });
    }
    if (dir !== "") {
      const wsKey = workspaceCacheKey(id, dir);
      const existingWs = this.#readEntry(wsKey);
      if (list.length > 0 || !existingWs || existingWs.commands.length === 0) {
        this.#saveEntry(wsKey, list, now);
      }
    }
    const agentKey = workspaceCacheKey(id, "");
    const existingAgent = this.#readEntry(agentKey);
    if (list.length > 0 || !existingAgent || existingAgent.commands.length === 0) {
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

  async refresh({ agentId = "", cwd = "", force = false, graceMs, sessionId = "" } = {}) {
    const id = trimmed(agentId);
    if (this.disposed || id === "" || !this.loader) {
      const cur = this.get({ agentId: id, cwd });
      return { commands: cur.commands || [], source: cur.source, updatedAt: cur.updatedAt, stale: cur.stale };
    }
    const loaderDir = normalizeCwdForLoader(cwd);
    const dir = normalizeCwdKey(loaderDir);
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

    this.#setBounded(this.lastAttempts, key, Date.now());
    const waitMs = Number.isFinite(graceMs) && graceMs >= 0 ? graceMs : this.graceMs;
    const sid = sessionId === undefined || sessionId === null ? "" : String(sessionId).trim();
    const job = Promise.resolve()
      .then(() => this.loader(loaderDir, id, { graceMs: waitMs, ...(sid !== "" ? { sessionId: sid } : {}) }))
      .then((result) => {
        if (this.disposed) return { commands: [], source: "none", updatedAt: 0, stale: false };
        if (Array.isArray(result)) {
          const existingEntry = this.#readEntry(workspaceCacheKey(id, dir));
          if (result.length > 0 || !existingEntry || existingEntry.commands.length === 0) {
            this.record({ agentId: id, cwd: dir, commands: result });
            const suffix = `::${id}`;
            for (const [skey, sentry] of [...this.bySession.entries()]) {
              if (skey.endsWith(suffix) && (sentry.cwd === dir || sentry.cwd === "")) {
                this.bySession.delete(skey);
              }
            }
          }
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

  scheduleRefresh({ agentId = "", cwd = "", sessionId = "" } = {}) {
    if (this.disposed || !this.loader) return;
    const id = trimmed(agentId);
    if (id === "") return;
    const dir = normalizeCwdKey(cwd);
    const key = workspaceCacheKey(id, dir);
    if (this.inflight.has(key) || !this.canAttempt(id, dir)) return;
    const sid = sessionId === undefined || sessionId === null ? "" : String(sessionId).trim();
    void this.refresh({ agentId: id, cwd: dir, ...(sid !== "" ? { sessionId: sid } : {}) }).catch(() => {});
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
    this.bySession.clear();
    this.byWorkspace.clear();
    this.lastAttempts.clear();
    if (this.cache && typeof this.cache.flush === "function") {
      try { void this.cache.flush(); } catch {}
    }
  }
}
