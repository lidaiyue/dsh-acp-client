import { AcpHost } from "./acp.js";
import { CODEBUDDY_ID, processKey, resolveLaunch, sessionPrefix } from "./agents.js";
import { parseModelCatalog, refreshCwd } from "./models.js";

export const DEFAULT_IDLE_TTL_MS = 15 * 60 * 1000;
const IDLE_SWEEP_INTERVAL_MS = 60 * 1000;

/**
 * One AcpHost (and therefore one agent process) per DSH session *and* ACP
 * agent, so two conversations, or two presets in the same conversation,
 * never share a process or launch config.
 */
export class AcpDirector {
  constructor(config = {}, hooks = {}) {
    this.config = config && typeof config === "object" ? config : {};
    this.launchHooks = hooks && typeof hooks === "object" ? hooks : {};
    this.hosts = new Map();
    this.modes = new Map();
    this.onCatalog = typeof hooks.onCatalog === "function" ? hooks.onCatalog : undefined;
    this.sessionStore = hooks.sessionStore && typeof hooks.sessionStore === "object" ? hooks.sessionStore : undefined;
    this.reportedContextWindow = undefined;
    this.contextWindows = new Map();
    const rawTtl = hooks.idleTtlMs !== undefined ? hooks.idleTtlMs : this.config.idleTtlMs;
    this.idleTtlMs = Number.isFinite(rawTtl) ? Math.max(0, Number(rawTtl)) : DEFAULT_IDLE_TTL_MS;
    this._sweepTimer = null;
    if (this.idleTtlMs > 0) {
      const interval = Math.max(50, Math.min(IDLE_SWEEP_INTERVAL_MS, Math.floor(this.idleTtlMs / 2) || 50));
      this._sweepTimer = setInterval(() => this.evictIdle(), interval);
      if (typeof this._sweepTimer.unref === "function") this._sweepTimer.unref();
    }
  }

  launchOf(agentId) {
    const id = typeof agentId === "string" && agentId.trim() !== "" ? agentId.trim() : CODEBUDDY_ID;
    return resolveLaunch(id, this.config, this.launchHooks);
  }

  noteContextWindow(size, agentId) {
    if (typeof size === "number" && Number.isFinite(size) && size > 0) {
      const value = Math.round(size);
      this.reportedContextWindow = value;
      if (typeof agentId === "string" && agentId.trim() !== "") {
        this.contextWindows.set(agentId.trim(), value);
      }
    }
  }

  contextWindowOf(agentId) {
    if (typeof agentId === "string" && agentId.trim() !== "") {
      const value = this.contextWindows.get(agentId.trim());
      if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
      return undefined;
    }
    const reported = this.reportedContextWindow;
    if (typeof reported === "number" && Number.isFinite(reported) && reported > 0) return reported;
    return undefined;
  }

  hostFor(sessionId, agentId) {
    const id = typeof agentId === "string" && agentId.trim() !== "" ? agentId.trim() : CODEBUDDY_ID;
    const key = processKey(sessionId, id);
    let host = this.hosts.get(key);
    if (host === undefined) {
      const launch = this.launchOf(id);
      host = new AcpHost(launch, {
        onCatalog: (parsed) => {
          if (typeof this.onCatalog === "function") this.onCatalog(parsed, id);
        },
        onContextWindow: (size) => this.noteContextWindow(size, id),
        sessionStore: this.sessionStore,
        dshSessionId: sessionId === undefined || sessionId === null ? "" : String(sessionId),
        agentId: id
      });
      this.hosts.set(key, host);
    }
    return host;
  }

  /**
   * Return the cached `sessionResult` of a live host for `agentId` if one is
   * already running, avoiding spawning a disposable process just for catalog data.
   */
  liveSessionResult(agentId) {
    const id = typeof agentId === "string" && agentId.trim() !== "" ? agentId.trim() : CODEBUDDY_ID;
    for (const host of this.hosts.values()) {
      if (host && host.agentId === id && host.child !== null && host.exited === false && host.sessionResult !== null) {
        return host.sessionResult;
      }
    }
    return null;
  }

  /**
   * Open a short-lived ACP session, return the official `session/new` result,
   * and always dispose the child process afterwards. Reuses a live host's
   * `sessionResult` when one is already up for the same agent.
   */
  async fetchCatalog(cwd, agentId) {
    const id = typeof agentId === "string" && agentId.trim() !== "" ? agentId.trim() : CODEBUDDY_ID;
    const existing = this.liveSessionResult(id);
    if (existing !== null) return existing;
    const host = new AcpHost(this.launchOf(id), {
      onCatalog: (parsed) => {
        if (typeof this.onCatalog === "function") this.onCatalog(parsed, id);
      },
      onContextWindow: (size) => this.noteContextWindow(size, id)
    });
    try {
      return await host.openSession(refreshCwd(cwd));
    } finally {
      try { host.dispose(); } catch {}
    }
  }

  async loadCatalog(cwd, agentId) {
    return parseModelCatalog(await this.fetchCatalog(cwd, agentId));
  }

  modeFor(sessionId, agentId) {
    const id = typeof agentId === "string" && agentId.trim() !== "" ? agentId.trim() : CODEBUDDY_ID;
    const key = processKey(sessionId, id);
    return this.modes.get(key) || "";
  }

  modeInfo(sessionId, agentId, catalog) {
    const id = typeof agentId === "string" && agentId.trim() !== "" ? agentId.trim() : CODEBUDDY_ID;
    const key = processKey(sessionId, id);
    const host = this.hosts.get(key);
    const fromHost = host && typeof host.modeState === "function" ? host.modeState() : null;
    const fromCatalog = catalog && typeof catalog.modeConfig === "function" ? catalog.modeConfig() : null;
    const base = fromHost || fromCatalog;
    if (!base || !Array.isArray(base.options) || base.options.length === 0) return null;
    const chosen = this.modes.get(key) || base.currentValue || "";
    return {
      id: base.id || "mode",
      currentValue: chosen,
      options: base.options.map((item) => ({ ...item }))
    };
  }

  async setModeFor(sessionId, agentId, modeId) {
    const id = typeof agentId === "string" && agentId.trim() !== "" ? agentId.trim() : CODEBUDDY_ID;
    const value = typeof modeId === "string" ? modeId.trim() : "";
    if (value === "") return false;
    const key = processKey(sessionId, id);
    this.modes.set(key, value);
    const host = this.hosts.get(key);
    if (host && host.child !== null && host.exited === false && host.sessionId && !host.busy) {
      await host.setMode(value);
    }
    return true;
  }

  /**
   * Dispose child processes that have been idle longer than `idleTtlMs`.
   * Their ACP session ids stay in `sessionStore`, so the next turn reopens
   * the session transparently via `session/load` or `session/resume`.
   */
  evictIdle(now = Date.now()) {
    if (this.idleTtlMs <= 0) return 0;
    let evicted = 0;
    for (const [key, host] of [...this.hosts.entries()]) {
      if (!host) {
        this.hosts.delete(key);
        continue;
      }
      if (host.busy) continue;
      if (host.permissions && host.permissions.size > 0) continue;
      if (host.elicitations && host.elicitations.size > 0) continue;
      const last = Number.isFinite(host.lastActivityAt) ? host.lastActivityAt : 0;
      if (now - last < this.idleTtlMs) continue;
      this.hosts.delete(key);
      try { host.dispose(); } catch {}
      evicted += 1;
    }
    return evicted;
  }

  release(sessionId) {
    const prefix = sessionPrefix(sessionId);
    for (const key of [...this.hosts.keys()]) {
      if (!String(key).startsWith(prefix)) continue;
      const host = this.hosts.get(key);
      this.hosts.delete(key);
      try { if (host) host.dispose(); } catch {}
    }
    for (const key of [...this.modes.keys()]) {
      if (String(key).startsWith(prefix)) this.modes.delete(key);
    }
  }

  dispose() {
    if (this._sweepTimer !== null) {
      clearInterval(this._sweepTimer);
      this._sweepTimer = null;
    }
    for (const host of this.hosts.values()) {
      try { host.dispose(); } catch {}
    }
    this.hosts.clear();
    this.modes.clear();
  }
}

export { processKey };
