import { AcpHost } from "./acp.js";
import { CODEBUDDY_ID, processKey, resolveLaunch, sessionPrefix } from "./agents.js";
import { parseModelCatalog, refreshCwd } from "./models.js";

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
    this.onCatalog = typeof hooks.onCatalog === "function" ? hooks.onCatalog : undefined;
    this.sessionStore = hooks.sessionStore && typeof hooks.sessionStore === "object" ? hooks.sessionStore : undefined;
    this.reportedContextWindow = undefined;
    this.contextWindows = new Map();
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
   * Open a short-lived ACP session, return the official `session/new` result,
   * and always dispose the child process afterwards.
   */
  async fetchCatalog(cwd, agentId) {
    const id = typeof agentId === "string" && agentId.trim() !== "" ? agentId.trim() : CODEBUDDY_ID;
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

  release(sessionId) {
    const prefix = sessionPrefix(sessionId);
    for (const key of [...this.hosts.keys()]) {
      if (!String(key).startsWith(prefix)) continue;
      const host = this.hosts.get(key);
      this.hosts.delete(key);
      try { if (host) host.dispose(); } catch {}
    }
  }

  dispose() {
    for (const host of this.hosts.values()) {
      try { host.dispose(); } catch {}
    }
    this.hosts.clear();
  }
}

export { processKey };
