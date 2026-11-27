window.__ModuleLoader__.load({
  id: "dsh-acp-client",
  factory: () => {
    var module = { exports: {} };
    var exports = module.exports;

    const AGENTS_PATH = "/plugins/dsh-acp-client/agents";

    /* acp-agents:begin */
    const DEFAULT_ACP_PROVIDERS = {
      codebuddy: "codebuddy",
      claude: "claude",
      codex: "codex",
      grok: "grok",
      agy: "agy"
    };
    /* acp-agents:end */

    let acpProviders = Object.assign({}, DEFAULT_ACP_PROVIDERS);
    const agentListListeners = new Set();

    function isAcpProviderId(id) {
      return typeof id === "string" && Object.prototype.hasOwnProperty.call(acpProviders, id);
    }

    function refreshAgentListFromServer() {
      if (typeof fetch !== "function") return;
      fetch(AGENTS_PATH, { headers: { Accept: "application/json" }, cache: "no-store" })
        .then((res) => (res && res.ok ? res.json() : null))
        .then((payload) => {
          if (!payload || payload.ok !== true || !Array.isArray(payload.agents) || payload.agents.length === 0) return;
          const next = {};
          for (let i = 0; i < payload.agents.length; i++) {
            const item = payload.agents[i];
            if (item && typeof item.id === "string" && item.id.trim() !== "") {
              next[item.id.trim()] = typeof item.provider === "string" && item.provider.trim() !== ""
                ? item.provider.trim()
                : item.id.trim();
            }
          }
          if (Object.keys(next).length === 0) return;
          acpProviders = next;
          for (const listener of agentListListeners) {
            try { listener(); } catch {}
          }
        })
        .catch(() => {});
    }

    function forwardingProxy(target, overrides) {
      return new Proxy(target, {
        get(t, prop) {
          if (Object.prototype.hasOwnProperty.call(overrides, prop)) {
            return Reflect.get(overrides, prop, overrides);
          }
          const value = Reflect.get(t, prop, t);
          return typeof value === "function" ? value.bind(t) : value;
        },
        has(t, prop) {
          return Object.prototype.hasOwnProperty.call(overrides, prop) || Reflect.has(t, prop);
        },
        ownKeys(t) {
          const seen = new Set(Reflect.ownKeys(t));
          for (const key of Reflect.ownKeys(overrides)) seen.add(key);
          return Array.from(seen);
        },
        getOwnPropertyDescriptor(t, prop) {
          if (Object.prototype.hasOwnProperty.call(overrides, prop)) {
            return Object.getOwnPropertyDescriptor(overrides, prop);
          }
          return Reflect.getOwnPropertyDescriptor(t, prop);
        }
      });
    }

    function presetOfSession(sessions, sessionId) {
      try {
        const binding = sessions && typeof sessions.binding === "function" ? sessions.binding(sessionId) : undefined;
        const face = binding && binding.session && binding.session.projections && typeof binding.session.projections.faceOf === "function"
          ? binding.session.projections.faceOf("agentPreset")
          : undefined;
        const value = face && typeof face.getSnapshot === "function" ? face.getSnapshot() : undefined;
        return typeof value === "string" && value !== "" ? value : undefined;
      } catch {
        return undefined;
      }
    }

    function subscribeSessionPreset(sessions, sessionId, listener) {
      try {
        const binding = sessions && typeof sessions.binding === "function" ? sessions.binding(sessionId) : undefined;
        const face = binding && binding.session && binding.session.projections && typeof binding.session.projections.faceOf === "function"
          ? binding.session.projections.faceOf("agentPreset")
          : undefined;
        if (face && typeof face.subscribe === "function") return face.subscribe(() => listener());
      } catch {}
      return () => {};
    }

    function bindScopedModelDirectories(ctx) {
      const models = ctx && (ctx.modelDirectories || (typeof ctx.get === "function" ? ctx.get("modelDirectories") : undefined));
      const sessions = ctx && (ctx.sessions || (typeof ctx.get === "function" ? ctx.get("sessions") : undefined));
      if (!models || typeof models.directoryFor !== "function") return undefined;
      if (models.__dshAcpCatalogScoped) return undefined;
      const scopeOf = (preset) => isAcpProviderId(preset) ? { type: "acp", provider: acpProviders[preset] } : { type: "standard" };
      const filterState = (state, sessionId) => {
        const scope = scopeOf(presetOfSession(sessions, sessionId));
        const groups = state && Array.isArray(state.groups) ? state.groups : [];
        const failures = state && Array.isArray(state.failures) ? state.failures : [];
        const nextGroups = scope.type === "acp"
          ? groups.filter((group) => group && group.id === scope.provider)
          : groups.filter((group) => group && !isAcpProviderId(group.id));
        const nextFailures = scope.type === "acp"
          ? failures.filter((failure) => failure && failure.id === scope.provider)
          : failures.filter((failure) => failure && !isAcpProviderId(failure.id));
        const current = state && state.current !== undefined ? state.current : null;
        const routable = !state || state.status !== "ready"
          ? (state && state.routable !== undefined ? state.routable : null)
          : !!(current && nextGroups.some((group) => group.id === current.provider && Array.isArray(group.models) && group.models.some((model) => model && model.id === current.model)));
        return Object.assign({}, state, { groups: nextGroups, failures: nextFailures, routable });
      };
      const original = models.directoryFor.bind(models);
      models.directoryFor = (sessionId) => {
        const directory = original(sessionId);
        if (!directory || directory.__dshAcpCatalogScoped) return directory;
        const store = directory.store;
        let cachedSource;
        let cachedPreset;
        let cachedProviders;
        let cachedState;
        const getSnapshot = () => {
          const source = store.getSnapshot();
          const preset = presetOfSession(sessions, sessionId);
          if (cachedState !== undefined && cachedSource === source && Object.is(cachedPreset, preset) && cachedProviders === acpProviders) {
            return cachedState;
          }
          cachedSource = source;
          cachedPreset = preset;
          cachedProviders = acpProviders;
          cachedState = filterState(source, sessionId);
          return cachedState;
        };
        const filteredStore = forwardingProxy(store, {
          getSnapshot,
          subscribe(listener) {
            if (typeof listener !== "function") return () => {};
            let unsub = () => {};
            if (store && typeof store.subscribe === "function") {
              const stop = store.subscribe(listener);
              if (typeof stop === "function") unsub = stop;
            }
            const unsubPreset = subscribeSessionPreset(sessions, sessionId, listener);
            const onAgents = () => listener();
            agentListListeners.add(onAgents);
            return () => {
              try { unsub(); } catch {}
              try { unsubPreset(); } catch {}
              agentListListeners.delete(onAgents);
            };
          }
        });
        return forwardingProxy(directory, {
          __dshAcpCatalogScoped: true,
          get store() { return filteredStore; },
          load: async () => filterState(await directory.load(), sessionId),
          select: async (selection) => {
            const scope = scopeOf(presetOfSession(sessions, sessionId));
            const provider = selection && typeof selection.provider === "string" ? selection.provider : "";
            const allowed = scope.type === "acp" ? provider === scope.provider : !isAcpProviderId(provider);
            if (!allowed) {
              return { ok: false, error: { code: "session/model-unavailable", message: "This model is not available for the current agent preset." } };
            }
            return directory.select(selection);
          }
        });
      };
      models.__dshAcpCatalogScoped = true;
      return () => {
        try { models.directoryFor = original; } catch {}
        try { delete models.__dshAcpCatalogScoped; } catch {}
      };
    }

    function apply(ctx) {
      refreshAgentListFromServer();

      try {
        if (ctx && typeof ctx.inject === "function") {
          ctx.inject(["modelDirectories", "sessions"], (child) => {
            if (child && typeof child.effect === "function") {
              child.effect(() => bindScopedModelDirectories(child), "dsh-acp-client: model catalog scope");
            } else {
              bindScopedModelDirectories(child);
            }
          });
        } else {
          bindScopedModelDirectories(ctx);
        }
      } catch (err) {
        console.error("dsh-acp-client: model catalog scope", err);
      }

      if (ctx && typeof ctx.effect === "function") {
        ctx.effect(() => () => {
          agentListListeners.clear();
        });
      }
    }

    exports.apply = apply;
    exports.name = "dsh-acp-client-web";
    exports.DEFAULT_ACP_PROVIDERS = DEFAULT_ACP_PROVIDERS;
    exports.AGENTS_PATH = AGENTS_PATH;
    exports.bindScopedModelDirectories = bindScopedModelDirectories;
    exports.forwardingProxy = forwardingProxy;
    return module.exports;
  }
});
