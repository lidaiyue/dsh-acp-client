/**
 * Per-(dshSessionId, agentId) pool of AcpSessionRuntime instances with idle TTL eviction.
 */

import { AcpSessionRuntime } from "../protocol/runtime.js";
import { SubagentRouter } from "../state/subagent-router.js";
import { CODEBUDDY_ID, processKey, resolveLaunch, sessionPrefix } from "./agents.js";
import { DEFAULT_COMMANDS_GRACE_MS } from "./commands.js";
import { refreshCwd } from "./models.js";
import { isObject, trimmed } from "../util.js";

const DEFAULT_IDLE_TTL_MS = 15 * 60 * 1000;
const IDLE_SWEEP_INTERVAL_MS = 60 * 1000;

function stableEnvEntries(env) {
  if (!isObject(env)) return [];
  return Object.keys(env).sort().map((k) => [k, env[k]]);
}

function launchFingerprint(launch) {
  if (!isObject(launch)) return "";
  return JSON.stringify({
    command: launch.command ?? "",
    args: Array.isArray(launch.args) ? launch.args : [],
    env: stableEnvEntries(launch.env),
    mcpServers: Array.isArray(launch.mcpServers) ? launch.mcpServers : null,
    permissionTimeoutMs: launch.permissionTimeoutMs ?? null
  });
}

function sessionIdFromHost(key, host) {
  if (host && typeof host.dshSessionId === "string" && host.dshSessionId !== "") return host.dshSessionId;
  const s = String(key ?? "");
  const idx = s.indexOf("::");
  return idx >= 0 ? s.slice(0, idx) : s;
}

export class AcpDirector {
  constructor(config = {}, hooks = {}) {
    this.config = isObject(config) ? config : {};
    this.launchHooks = isObject(hooks) ? hooks : {};
    this.hosts = new Map();
    this.hostFingerprints = new Map();
    this.routers = new Map();
    this.probes = new Set();
    this.disposed = false;
    this.onCatalog = typeof hooks.onCatalog === "function" ? hooks.onCatalog : undefined;
    this.onContextWindow = typeof hooks.onContextWindow === "function" ? hooks.onContextWindow : undefined;
    this.onAvailableCommands = typeof hooks.onAvailableCommands === "function" ? hooks.onAvailableCommands : undefined;
    this.isSessionActive = typeof hooks.isSessionActive === "function" ? hooks.isSessionActive : undefined;
    this.sessionStore = isObject(hooks.sessionStore) ? hooks.sessionStore : undefined;
    this.reportedContextWindow = undefined;
    this.contextWindows = new Map();
    this.modelContextWindows = new Map();

    const rawTtl = hooks.idleTtlMs !== undefined ? hooks.idleTtlMs : this.config.idleTtlMs;
    this.idleTtlMs = Number.isFinite(rawTtl) ? Math.max(0, Number(rawTtl)) : DEFAULT_IDLE_TTL_MS;
    this._sweepTimer = null;
    this._syncSweepTimer();
  }

  _isHostActive(key, host) {
    if (!host) return false;
    const hasLiveBackground = Boolean(host.backgroundJobs && host.backgroundJobs.live && host.backgroundJobs.live.size > 0);
    if (host.busy || host.permissions.size > 0 || host.elicitations.size > 0 || hasLiveBackground) return true;
    if (typeof this.isSessionActive === "function") {
      const sid = sessionIdFromHost(key, host);
      if (sid !== "") {
        try {
          if (this.isSessionActive(sid)) return true;
        } catch {}
      }
    }
    return false;
  }

  _disposeHostEntry(key, host) {
    this.hosts.delete(key);
    this.hostFingerprints.delete(key);
    const router = this.routers.get(key);
    if (router) {
      this.routers.delete(key);
      router.closeAll({ cancelled: false }).catch(() => {});
    }
    try { if (host) host.dispose(); } catch {}
  }

  _syncSweepTimer() {
    if (this._sweepTimer !== null) {
      clearInterval(this._sweepTimer);
      this._sweepTimer = null;
    }
    if (this.idleTtlMs > 0) {
      const interval = Math.max(50, Math.min(IDLE_SWEEP_INTERVAL_MS, Math.floor(this.idleTtlMs / 2) || 50));
      this._sweepTimer = setInterval(() => this.evictIdle(), interval);
      if (typeof this._sweepTimer.unref === "function") this._sweepTimer.unref();
    }
  }

  updateConfig(config = {}, hooks) {
    this.config = isObject(config) ? config : {};
    if (isObject(hooks)) {
      this.launchHooks = hooks;
      if (typeof hooks.onCatalog === "function") this.onCatalog = hooks.onCatalog;
      if (typeof hooks.onContextWindow === "function") this.onContextWindow = hooks.onContextWindow;
      if (typeof hooks.onAvailableCommands === "function") this.onAvailableCommands = hooks.onAvailableCommands;
      if (typeof hooks.isSessionActive === "function") this.isSessionActive = hooks.isSessionActive;
    }
    const prevTtl = this.idleTtlMs;
    const rawTtl = this.launchHooks.idleTtlMs !== undefined ? this.launchHooks.idleTtlMs : this.config.idleTtlMs;
    this.idleTtlMs = Number.isFinite(rawTtl) ? Math.max(0, Number(rawTtl)) : DEFAULT_IDLE_TTL_MS;
    if (this.idleTtlMs !== prevTtl) this._syncSweepTimer();

    for (const [key, host] of [...this.hosts.entries()]) {
      if (!host) { this.hosts.delete(key); this.hostFingerprints.delete(key); continue; }
      let nextFp;
      try { nextFp = launchFingerprint(this.launchOf(host.agentId)); } catch { nextFp = null; }
      const prevFp = this.hostFingerprints.get(key);
      if (prevFp !== undefined && nextFp !== prevFp && !this._isHostActive(key, host)) {
        this._disposeHostEntry(key, host);
      }
    }
  }

  launchOf(agentId) {
    const id = trimmed(agentId) || CODEBUDDY_ID;
    const base = resolveLaunch(id, this.config, this.launchHooks);
    const agentCfg = isObject(this.config.agents) && Object.hasOwn(this.config.agents, id) && isObject(this.config.agents[id])
      ? this.config.agents[id]
      : {};
    const mcpServers = Array.isArray(agentCfg.mcpServers)
      ? agentCfg.mcpServers
      : (Array.isArray(this.config.mcpServers) ? this.config.mcpServers : undefined);
    const rawTimeout = agentCfg.permissionTimeoutMs !== undefined
      ? agentCfg.permissionTimeoutMs
      : this.config.permissionTimeoutMs;
    const permissionTimeoutMs = Number.isFinite(rawTimeout) ? Math.max(0, Number(rawTimeout)) : undefined;
    return {
      ...base,
      ...(mcpServers ? { mcpServers } : {}),
      ...(permissionTimeoutMs !== undefined ? { permissionTimeoutMs } : {})
    };
  }

  noteContextWindow(size, agentId, modelId = "") {
    if (this.disposed) return;
    if (typeof size === "number" && Number.isFinite(size) && size > 0) {
      const v = Math.round(size);
      const id = trimmed(agentId);
      const mid = trimmed(modelId);
      this.reportedContextWindow = v;
      if (id !== "") {
        this.contextWindows.set(id, v);
        if (mid !== "") this.modelContextWindows.set(`${id}\0${mid}`, v);
      }
      if (this.onContextWindow) {
        try { this.onContextWindow(v, id, mid); } catch {}
      }
    }
  }

  contextWindowOf(agentId, modelId = "") {
    const id = trimmed(agentId);
    const mid = trimmed(modelId);
    if (id !== "" && mid !== "") {
      const exact = this.modelContextWindows.get(`${id}\0${mid}`);
      return typeof exact === "number" && Number.isFinite(exact) && exact > 0 ? exact : undefined;
    }
    if (id !== "") {
      const v = this.contextWindows.get(id);
      return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
    }
    const v = this.reportedContextWindow;
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
  }

  routerFor(sessionId, agentId) {
    const id = trimmed(agentId) || CODEBUDDY_ID;
    const key = processKey(sessionId, id);
    let router = this.routers.get(key);
    if (!router) {
      router = new SubagentRouter();
      this.routers.set(key, router);
    }
    return router;
  }

  hostFor(sessionId, agentId) {
    const id = trimmed(agentId) || CODEBUDDY_ID;
    const key = processKey(sessionId, id);
    let host = this.hosts.get(key);
    if (!host) {
      const launch = this.launchOf(id);
      host = new AcpSessionRuntime(launch, {
        onCatalog: (parsed) => { if (!this.disposed && this.onCatalog) this.onCatalog(parsed, id); },
        onContextWindow: (size, modelId) => { if (!this.disposed) this.noteContextWindow(size, id, modelId); },
        onAvailableCommands: (commands, info) => {
          if (!this.disposed && this.onAvailableCommands) {
            this.onAvailableCommands(commands, {
              sessionId: (info && info.sessionId) || (sessionId === undefined || sessionId === null ? "" : String(sessionId)),
              agentId: id,
              cwd: (info && info.cwd) || host.cwd || ""
            });
          }
        },
        onTermination: (err) => {
          const router = this.routers.get(key);
          if (router) {
            router.terminalizeRunning({
              failed: true,
              error: err && err.message ? String(err.message) : "ACP process exited"
            });
          }
        },
        sessionStore: this.sessionStore,
        dshSessionId: sessionId === undefined || sessionId === null ? "" : String(sessionId),
        agentId: id
      });
      this.hosts.set(key, host);
      this.hostFingerprints.set(key, launchFingerprint(launch));
    }
    return host;
  }

  liveSessionResult(agentId) {
    const id = trimmed(agentId) || CODEBUDDY_ID;
    for (const host of this.hosts.values()) {
      if (host && host.agentId === id && host.child !== null && !host.exited && host.sessionResult !== null) {
        return host.sessionResult;
      }
    }
    return null;
  }

  liveCommands(sessionId, agentId, cwd = "") {
    const id = trimmed(agentId) || CODEBUDDY_ID;
    const sid = sessionId === undefined || sessionId === null ? "" : String(sessionId).trim();
    if (sid !== "") {
      const exact = this.hosts.get(processKey(sid, id));
      if (exact && exact.child !== null && !exact.exited && Array.isArray(exact.availableCommands)) {
        return exact.availableCommands;
      }
    }
    const targetCwd = trimmed(cwd).replace(/[\\/]+$/, "");
    for (const host of this.hosts.values()) {
      if (!host || host.agentId !== id || host.child === null || host.exited || !Array.isArray(host.availableCommands)) continue;
      if (targetCwd === "" || trimmed(host.cwd).replace(/[\\/]+$/, "") === targetCwd) {
        return host.availableCommands;
      }
    }
    return null;
  }

  async fetchCommands(cwd, agentId, { graceMs = DEFAULT_COMMANDS_GRACE_MS } = {}) {
    if (this.disposed) throw Object.assign(new Error("AcpDirector disposed"), { code: "disposed" });
    const id = trimmed(agentId) || CODEBUDDY_ID;
    const workspace = refreshCwd(cwd);
    const live = this.liveCommands("", id, workspace);
    if (live !== null) return live;
    const host = new AcpSessionRuntime(this.launchOf(id), {
      onCatalog: (parsed) => { if (!this.disposed && this.onCatalog) this.onCatalog(parsed, id); },
      onContextWindow: (size, modelId) => { if (!this.disposed) this.noteContextWindow(size, id, modelId); },
      onAvailableCommands: (commands, info) => {
        if (!this.disposed && this.onAvailableCommands) {
          this.onAvailableCommands(commands, {
            sessionId: "",
            agentId: id,
            cwd: (info && info.cwd) || workspace
          });
        }
      },
      agentId: id
    });
    this.probes.add(host);
    try {
      await host.openSession(workspace, { waitForCommandsMs: graceMs });
      return Array.isArray(host.availableCommands) ? host.availableCommands : [];
    } finally {
      this.probes.delete(host);
      try { host.dispose(); } catch {}
    }
  }

  async fetchCatalog(cwd, agentId, { fresh = false } = {}) {
    if (this.disposed) throw Object.assign(new Error("AcpDirector disposed"), { code: "disposed" });
    const id = trimmed(agentId) || CODEBUDDY_ID;
    if (!fresh) {
      const existing = this.liveSessionResult(id);
      if (existing !== null) return existing;
    }
    const workspace = refreshCwd(cwd);
    const host = new AcpSessionRuntime(this.launchOf(id), {
      onCatalog: (parsed) => { if (!this.disposed && this.onCatalog) this.onCatalog(parsed, id); },
      onContextWindow: (size, modelId) => { if (!this.disposed) this.noteContextWindow(size, id, modelId); },
      onAvailableCommands: (commands, info) => {
        if (!this.disposed && this.onAvailableCommands) {
          this.onAvailableCommands(commands, {
            sessionId: "",
            agentId: id,
            cwd: (info && info.cwd) || workspace
          });
        }
      },
      agentId: id
    });
    this.probes.add(host);
    try {
      return await host.openSession(workspace);
    } finally {
      this.probes.delete(host);
      try { host.dispose(); } catch {}
    }
  }

  evictIdle(now = Date.now()) {
    if (this.idleTtlMs <= 0) return 0;
    let evicted = 0;
    for (const [key, host] of [...this.hosts.entries()]) {
      if (!host) { this.hosts.delete(key); this.hostFingerprints.delete(key); continue; }
      if (this._isHostActive(key, host)) continue;
      const last = Number.isFinite(host.lastActivityAt) ? host.lastActivityAt : 0;
      if (now - last < this.idleTtlMs) continue;
      this._disposeHostEntry(key, host);
      evicted += 1;
    }
    return evicted;
  }

  disposeIdleForAgent(agentId) {
    const id = trimmed(agentId);
    if (id === "") return { disposed: 0, skippedBusy: 0 };
    let disposed = 0;
    let skippedBusy = 0;
    for (const [key, host] of [...this.hosts.entries()]) {
      if (!host) { this.hosts.delete(key); this.hostFingerprints.delete(key); continue; }
      if (host.agentId !== id) continue;
      if (this._isHostActive(key, host)) {
        skippedBusy += 1;
        continue;
      }
      this._disposeHostEntry(key, host);
      disposed += 1;
    }
    return { disposed, skippedBusy };
  }

  release(sessionId) {
    if (sessionId === undefined || sessionId === null || String(sessionId) === "") return;
    const prefix = sessionPrefix(sessionId);
    for (const key of [...this.hosts.keys()]) {
      if (!String(key).startsWith(prefix)) continue;
      const host = this.hosts.get(key);
      this.hosts.delete(key);
      this.hostFingerprints.delete(key);
      try { if (host) host.dispose(); } catch {}
    }
    for (const key of [...this.routers.keys()]) {
      if (!String(key).startsWith(prefix)) continue;
      const router = this.routers.get(key);
      this.routers.delete(key);
      if (router) router.closeAll({ cancelled: false }).catch(() => {});
    }
  }

  dispose() {
    this.disposed = true;
    if (this._sweepTimer !== null) { clearInterval(this._sweepTimer); this._sweepTimer = null; }
    for (const probe of [...this.probes]) { try { probe.dispose(); } catch {} }
    this.probes.clear();
    for (const host of this.hosts.values()) { try { host.dispose(); } catch {} }
    this.hosts.clear();
    this.hostFingerprints.clear();
    for (const router of this.routers.values()) { router.closeAll({ cancelled: false }).catch(() => {}); }
    this.routers.clear();
  }
}

export { processKey };
