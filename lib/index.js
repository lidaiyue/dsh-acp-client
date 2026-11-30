import { AcpDirector } from "./director.js";
import { CodeBuddyAdapter } from "./adapter.js";
import { listAgents } from "./agents.js";
import { formatCatalogFailure, logCatalogFailure } from "./catalog-failure.js";
import { ModelCatalog, createCatalogCacheStore, refreshCwd } from "./models.js";
import { filterSessionCatalog, guardAgentModelSelect, isAcpPreset, pickOrdinaryFromCtx, pickSelectionInScope, scopeForPreset } from "./catalog-scope.js";
import { PRESET_ID, PROVIDER, bindPresetModelWatch, onAgentPresetSelected, presetOf } from "./preset.js";
import { AGENTS_PATH, createAgentsRoute } from "./routes.js";
import { createSessionStore } from "./session-store.js";
import { AcpTurnRegistry, createAcpToolExecutor } from "./tool-executor.js";

const name = "dsh-acp-client";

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

function bindAcpToolExecutor(agent, preset, { boundAgents, turnRegistry, rootCtx }) {
  if (!agent || !isAcpPreset(preset) || boundAgents.has(agent)) return;
  const agentCtx = agent.ctx;
  if (!agentCtx || typeof agentCtx !== "object") return;
  boundAgents.add(agent);
  const executor = createAcpToolExecutor({
    agent,
    turnRegistry,
    rootTools: () => serviceOf(rootCtx, "tools"),
    agentPresets: () => serviceOf(rootCtx, "agentPresets")
  });
  const install = (tools) => {
    if (!tools || typeof tools.setExecutor !== "function") return;
    try { tools.setExecutor(executor); } catch {}
  };
  if (typeof agentCtx.inject === "function") {
    try {
      agentCtx.inject(["tools"], (scoped) => install(scoped && scoped.tools));
    } catch {}
  } else {
    install(serviceOf(agentCtx, "tools"));
  }
}

function publishModelScope(ctx, catalogs) {
  if (!ctx || !ctx.reflect || typeof ctx.reflect.provide !== "function") return;
  ctx.reflect.provide("acpModelScope", {
    scopeForPreset,
    filterSessionCatalog,
    isAcpPreset,
    pickSelectionInScope,
    preferredModelForPreset(presetId) {
      if (typeof presetId !== "string" || presetId === "" || !catalogs) return undefined;
      const catalog = catalogs.get(presetId);
      if (!catalog || typeof catalog.snapshot !== "function") return undefined;
      const id = catalog.snapshot().currentId;
      return typeof id === "string" && id.trim() !== "" ? id.trim() : undefined;
    }
  });
}

function apply(ctx, config = {}) {
  const director = new AcpDirector(config, { sessionStore: createSessionStore() });
  const turnRegistry = new AcpTurnRegistry();
  const boundAgents = new WeakSet();
  const catalogCache = createCatalogCacheStore();
  const catalogs = new Map();

  for (const agent of listAgents()) {
    const catalog = new ModelCatalog({
      cwd: refreshCwd(),
      cache: catalogCache,
      cacheKey: agent.id,
      loader: (cwd) => director.fetchCatalog(cwd, agent.id),
      formatError: (err) => formatCatalogFailure(err, {
        name: agent.name,
        command: Array.isArray(agent.pathBinaries) && agent.pathBinaries[0]
          ? agent.pathBinaries[0]
          : agent.name
      }),
      onError: (message) => logCatalogFailure(ctx.logger, agent.provider, message),
      onListChange: () => {
        try { ctx.emit("llm/models-updated", agent.provider); } catch {}
      }
    });
    catalogs.set(agent.id, catalog);
  }
  publishModelScope(ctx, catalogs);
  director.onCatalog = (parsed, agentId) => {
    const catalog = catalogs.get(agentId);
    if (catalog) catalog.apply(parsed);
  };
  const selections = new Map();

  ctx.effect(() => {
    // Catalogs load lazily when a user opens the model picker or selects an ACP preset,
    // instead of spawning all agent processes eagerly at host startup.
    return () => {
      turnRegistry.clear();
      for (const catalog of catalogs.values()) {
        try { catalog.dispose(); } catch {}
      }
      director.dispose();
    };
  }, "dsh-acp-client: dispose agent");

  ctx.inject(["llm", "agents", "approval", "attachments", "permissionPresets"], (child) => {
    child.effect(() => {
      const adapter = new CodeBuddyAdapter({ director, ctx: child, catalogs, turnRegistry });
      const providers = listAgents().map((agent) => agent.provider);
      const registration = child.llm.registerAdapter(providers, adapter);
      return () => {
        try { registration(); } catch {}
      };
    }, "dsh-acp-client: provider registration");
  });

  ctx.inject(["webServer"], (webCtx) => {
    webCtx.effect(() => {
      const dropAgents = webCtx.webServer.register({
        kind: "exact",
        path: AGENTS_PATH,
        handler: createAgentsRoute(ctx)
      });
      return () => {
        try { if (typeof dropAgents === "function") dropAgents(); } catch {}
      };
    }, "dsh-acp-client: http routes");
  });

  ctx.inject(["agents"], (child) => {
    child.effect(() => {
      const created = child.on("agent/created", (payload) => {
        const agent = payload && payload.agent;
        if (!agent) return;
        const presets = serviceOf(child, "agentPresets");
        const preset = presetOf(agent, presets);
        bindAcpToolExecutor(agent, preset, { boundAgents, turnRegistry, rootCtx: child });
        guardAgentModelSelect(agent, () => presetOf(agent, serviceOf(child, "agentPresets")));
        bindPresetModelWatch(agent, payload && payload.source, preset, {
          catalogs,
          watches: selections,
          ordinaryPicker: () => pickOrdinaryFromCtx(child)
        });
      });
      const selected = child.on("agent-preset/selected", (sessionId, agentPreset) => {
        const agent = child.agents && typeof child.agents.get === "function" ? child.agents.get(sessionId) : undefined;
        const presets = serviceOf(child, "agentPresets");
        const preset = (typeof agentPreset === "string" && agentPreset !== "") ? agentPreset : presetOf(agent, presets);
        bindAcpToolExecutor(agent, preset, { boundAgents, turnRegistry, rootCtx: child });
        onAgentPresetSelected(sessionId, agentPreset, {
          agents: child.agents,
          catalogs,
          watches: selections,
          agentPresets: presets,
          ordinaryPicker: () => pickOrdinaryFromCtx(child)
        });
      });
      const disposed = child.on("agent/disposed", (payload) => {
        const id = payload && payload.agent && payload.agent.id;
        if (id !== undefined) {
          const stop = selections.get(id);
          if (typeof stop === "function") {
            try { stop(); } catch {}
          }
          selections.delete(id);
          turnRegistry.release(id);
          director.release(id);
        }
      });
      return () => {
        for (const stop of selections.values()) {
          try { if (typeof stop === "function") stop(); } catch {}
        }
        selections.clear();
        try { if (typeof created === "function") created(); } catch {}
        try { if (typeof selected === "function") selected(); } catch {}
        try { if (typeof disposed === "function") disposed(); } catch {}
      };
    }, "dsh-acp-client: session hooks");
  });
}

export { apply, name, PROVIDER, PRESET_ID, AcpDirector };
