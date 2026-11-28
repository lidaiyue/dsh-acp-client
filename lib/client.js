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

    function serviceOf(ctx, key) {
      if (!ctx || typeof ctx !== "object") return undefined;
      if (typeof ctx.get === "function") {
        try {
          const got = ctx.get(key);
          if (got !== undefined) return got;
        } catch {}
      }
      try { return ctx[key]; } catch { return undefined; }
    }

    function parseFileUri(href) {
      if (typeof href !== "string") return undefined;
      const trimmed = href.trim();
      if (!/^file:\/\//i.test(trimmed)) return undefined;
      let url;
      try {
        url = new URL(trimmed);
      } catch {
        return undefined;
      }
      if (url.protocol !== "file:") return undefined;
      let pathname;
      try {
        pathname = decodeURIComponent(url.pathname);
      } catch {
        return undefined;
      }
      if (pathname === "" || /[\u0000-\u001f\u007f]/.test(pathname)) return undefined;

      let filePath;
      const host = url.hostname;
      if (host !== "" && host.toLowerCase() !== "localhost") {
        filePath = "//" + host + pathname;
      } else if (/^\/[A-Za-z]:(?:\/|$)/.test(pathname)) {
        filePath = pathname.slice(1);
      } else {
        filePath = pathname;
      }

      let line;
      const hash = url.hash.startsWith("#") ? url.hash.slice(1) : "";
      if (hash === "") {
        const colonMatch = /:(\d+)(?::\d+|-(\d+))?$/.exec(filePath);
        if (colonMatch !== null) {
          const stripped = filePath.slice(0, -colonMatch[0].length);
          if (stripped !== "") {
            filePath = stripped;
            const start = Number(colonMatch[1]);
            const end = colonMatch[2] === undefined ? start : Number(colonMatch[2]);
            if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start) {
              line = start;
            }
          }
        }
      } else {
        const hashMatch = /^L?(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(hash);
        if (hashMatch !== null) {
          const start = Number(hashMatch[1]);
          const end = hashMatch[2] === undefined ? start : Number(hashMatch[2]);
          if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start) {
            line = start;
          }
        }
      }

      return line === undefined ? { path: filePath } : { path: filePath, line };
    }

    function encodeSegment(segment) {
      return encodeURIComponent(segment).replace(/%3A/gi, ":");
    }

    function encodePath(path) {
      return path.split("/").map(encodeSegment).join("/");
    }

    function isAbsolutePath(value) {
      return value.startsWith("/") || /^[A-Za-z]:[/\\]/.test(value) || value.startsWith("\\\\");
    }

    function sessionFileAddress(sessionId, filePath) {
      const normalized = filePath.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
      return "dsh-resource://file/session/" + encodeSegment(sessionId) + "/" + encodePath(normalized);
    }

    function absoluteFileAddress(filePath) {
      const normalized = filePath.replace(/\\/g, "/");
      const unc = normalized.startsWith("//");
      const absolute = normalized.replace(/^\/+/, "");
      return "dsh-resource://file/absolute/" + (unc ? "/" : "") + encodePath(absolute);
    }

    function fileAddressFor(sessionId, cwd, filePath) {
      if (typeof sessionId !== "string" || sessionId === "") {
        return absoluteFileAddress(filePath);
      }
      const normalized = filePath.replace(/\\/g, "/");
      if (!isAbsolutePath(normalized)) return sessionFileAddress(sessionId, normalized);
      const root = typeof cwd === "string" ? cwd.replace(/\\/g, "/").replace(/\/+$/, "") : "";
      if (root !== "" && normalized === root) return sessionFileAddress(sessionId, "");
      if (root !== "" && normalized.startsWith(root + "/")) {
        return sessionFileAddress(sessionId, normalized.slice(root.length + 1));
      }
      return sessionFileAddress(sessionId, normalized);
    }

    function activeSessionOf(ctx, sidebarRight) {
      let sessionId;
      try {
        const mounted = sidebarRight && sidebarRight.mounted;
        if (mounted && typeof mounted.getSnapshot === "function") {
          const val = mounted.getSnapshot();
          if (typeof val === "string" && val !== "") sessionId = val;
        }
      } catch {}

      if (sessionId === undefined) {
        try {
          const uiSession = serviceOf(ctx, "uiSession");
          const current = uiSession && uiSession.adapter && uiSession.adapter.current;
          const key = current && typeof current.getSnapshot === "function" ? current.getSnapshot()?.key : undefined;
          if (typeof key === "string" && key !== "") sessionId = key;
        } catch {}
      }

      const sessions = serviceOf(ctx, "sessions");
      let snap;
      try {
        snap = sessions && sessions.list && typeof sessions.list.getSnapshot === "function"
          ? sessions.list.getSnapshot()
          : undefined;
      } catch {}

      if (sessionId === undefined && snap && snap.byId) {
        const rows = Object.values(snap.byId);
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          if (row && row.retainedBy && row.retainedBy.mainView > 0 && typeof row.id === "string" && row.id !== "") {
            sessionId = row.id;
            break;
          }
        }
      }

      const entry = sessionId !== undefined && snap && snap.byId ? snap.byId[sessionId] : undefined;
      const cwd = entry && typeof entry.cwd === "string" ? entry.cwd : undefined;
      return { id: sessionId, cwd };
    }

    function openLocalFileLink(ctx, href) {
      const parsed = parseFileUri(href);
      if (parsed === undefined) return false;
      const sidebarRight = serviceOf(ctx, "sidebarRight");
      if (!sidebarRight || typeof sidebarRight.openResource !== "function") return false;
      const session = activeSessionOf(ctx, sidebarRight);
      const address = fileAddressFor(session.id, session.cwd, parsed.path);
      try {
        if (parsed.line === undefined) {
          sidebarRight.openResource(address);
        } else {
          sidebarRight.openResource(address, { params: { line: parsed.line } });
        }
        return true;
      } catch (err) {
        console.error("dsh-acp-client: failed to open local file link", err);
        return false;
      }
    }

    function findAnchor(target) {
      let node = target;
      while (node && typeof node === "object") {
        if (typeof node.closest === "function") {
          try {
            return node.closest("a[href]") || undefined;
          } catch {}
        }
        const tag = typeof node.tagName === "string" ? node.tagName.toLowerCase() : "";
        if (tag === "a") {
          const href = typeof node.getAttribute === "function" ? node.getAttribute("href") : node.href;
          if (typeof href === "string" && href !== "") return node;
        }
        node = node.parentElement || node.parentNode;
      }
      return undefined;
    }

    function bindFileLinkClicks(ctx, doc) {
      const targetDoc = doc !== undefined ? doc : (typeof document !== "undefined" ? document : undefined);
      if (!targetDoc || typeof targetDoc.addEventListener !== "function") return undefined;
      const onClick = (event) => {
        if (!event || event.defaultPrevented) return;
        if (event.button !== 0 || event.altKey || event.shiftKey) return;
        const anchor = findAnchor(event.target);
        if (!anchor) return;
        const href = typeof anchor.getAttribute === "function" ? anchor.getAttribute("href") : anchor.href;
        if (typeof href !== "string" || !/^file:\/\//i.test(href.trim())) return;
        if (openLocalFileLink(ctx, href)) {
          if (typeof event.preventDefault === "function") event.preventDefault();
        }
      };
      targetDoc.addEventListener("click", onClick, false);
      return () => {
        try {
          if (typeof targetDoc.removeEventListener === "function") {
            targetDoc.removeEventListener("click", onClick, false);
          }
        } catch {}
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

      try {
        if (ctx && typeof ctx.effect === "function") {
          ctx.effect(() => bindFileLinkClicks(ctx), "dsh-acp-client: file link clicks");
        } else {
          bindFileLinkClicks(ctx);
        }
      } catch (err) {
        console.error("dsh-acp-client: file link clicks", err);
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
    exports.bindFileLinkClicks = bindFileLinkClicks;
    exports.parseFileUri = parseFileUri;
    exports.fileAddressFor = fileAddressFor;
    exports.openLocalFileLink = openLocalFileLink;
    exports.forwardingProxy = forwardingProxy;
    return module.exports;
  }
});
