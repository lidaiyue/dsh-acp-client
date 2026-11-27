import { AcpDirector } from "./director.js";
import { CodeBuddyAdapter } from "./adapter.js";
import { listAgents } from "./agents.js";
import { formatCatalogFailure, logCatalogFailure } from "./catalog-failure.js";
import { ModelCatalog, createCatalogCacheStore, refreshCwd } from "./models.js";
import { guardAgentModelSelect, pickOrdinaryFromCtx } from "./catalog-scope.js";
import { PRESET_ID, PROVIDER, bindPresetModelWatch, onAgentPresetSelected, presetOf } from "./preset.js";
import {
  AGENTS_PATH,
  ELICITATION_PATH,
  MODE_PATH,
  PERMISSION_PATH,
  createAgentsRoute,
  createModeRoute,
  handleElicitationRoute,
  handlePermissionRoute
} from "./permission-route.js";
import { createSessionStore } from "./session-store.js";

const name = "dsh-acp-client";

function agentPresetsOf(ctx) {
  try { return ctx.agentPresets; } catch { return undefined; }
}

function apply(ctx, config = {}) {
  const director = new AcpDirector(config, { sessionStore: createSessionStore() });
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
  director.onCatalog = (parsed, agentId) => {
    const catalog = catalogs.get(agentId);
    if (catalog) catalog.apply(parsed);
  };
  const selections = new Map();

  ctx.effect(() => {
    // Catalogs load lazily when a user opens the model picker or selects an ACP preset,
    // instead of spawning all 5 agent processes eagerly at host startup.
    return () => {
      for (const catalog of catalogs.values()) {
        try { catalog.dispose(); } catch {}
      }
      director.dispose();
    };
  }, "dsh-acp-client: dispose agent");

  ctx.inject(["llm", "agents", "approval", "attachments", "permissionPresets"], (child) => {
    child.effect(() => {
      const adapter = new CodeBuddyAdapter({ director, ctx: child, catalogs });
      const providers = listAgents().map((agent) => agent.provider);
      const registration = child.llm.registerAdapter(providers, adapter);
      return () => {
        try { registration(); } catch {}
      };
    }, "dsh-acp-client: provider registration");
  });

  ctx.inject(["webServer"], (webCtx) => {
    webCtx.effect(() => {
      const dropPermission = webCtx.webServer.register({
        kind: "exact",
        path: PERMISSION_PATH,
        handler: handlePermissionRoute
      });
      const dropElicitation = webCtx.webServer.register({
        kind: "exact",
        path: ELICITATION_PATH,
        handler: handleElicitationRoute
      });
      const dropMode = webCtx.webServer.register({
        kind: "exact",
        path: MODE_PATH,
        handler: createModeRoute({ director, catalogs })
      });
      const dropAgents = webCtx.webServer.register({
        kind: "exact",
        path: AGENTS_PATH,
        handler: createAgentsRoute()
      });
      return () => {
        try { if (typeof dropPermission === "function") dropPermission(); } catch {}
        try { if (typeof dropElicitation === "function") dropElicitation(); } catch {}
        try { if (typeof dropMode === "function") dropMode(); } catch {}
        try { if (typeof dropAgents === "function") dropAgents(); } catch {}
      };
    }, "dsh-acp-client: permission route");
  });

  ctx.inject(["agents"], (child) => {
    child.effect(() => {
      const created = child.on("agent/created", (payload) => {
        const agent = payload && payload.agent;
        if (!agent) return;
        const presets = agentPresetsOf(child);
        const preset = presetOf(agent, presets);
        guardAgentModelSelect(agent, () => presetOf(agent, agentPresetsOf(child)));
        bindPresetModelWatch(agent, payload && payload.source, preset, {
          catalogs,
          watches: selections,
          ordinaryPicker: () => pickOrdinaryFromCtx(child)
        });
      });
      const selected = child.on("agent-preset/selected", (sessionId, agentPreset) => {
        onAgentPresetSelected(sessionId, agentPreset, {
          agents: child.agents,
          catalogs,
          watches: selections,
          agentPresets: agentPresetsOf(child),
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
