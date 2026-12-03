/**
 * Cordis plugin entry for `dsh-acp-client`.
 *
 * Notice what is intentionally ABSENT compared to legacy ACP plugins:
 * - No fake `ctx.subagents.registerProvider` / `startActivation` dual state machine.
 *   Child sessions are mirrored purely as official v3 descriptor + v1 catalog Session facts.
 */

import { AcpDirector } from "./dsh/director.js";
import { AcpLlmAdapter } from "./dsh/adapter.js";
import { listAgents } from "./dsh/agents.js";
import { ModelCatalog, createCatalogCacheStore, formatCatalogFailure, logCatalogFailure, refreshCwd } from "./dsh/models.js";
import {
  AGENT_PRESET_SETTINGS_NS,
  bindPresetModelWatch,
  filterSessionCatalog,
  guardAgentModelSelect,
  guardDefaultPresetResolution,
  isAcpPreset,
  pickOrdinaryFromCtx,
  pickSelectionInScope,
  presetOf,
  reconcileDefaultPreset,
  scopeForPreset
} from "./dsh/preset.js";
import { AGENTS_PATH, createAgentsRoute } from "./dsh/routes.js";
import { ensureAcpJobController } from "./dsh/background-jobs.js";
import { TurnRegistry, createAcpToolExecutor } from "./dsh/tool-executor.js";
import { createSessionStore } from "./protocol/session-store.js";
import { serviceOf, trimmed } from "./util.js";

export const name = "dsh-acp-client";

const RUNTIME_KEY = Symbol.for("dsh-acp-client.runtime.v1");
const RELOAD_GRACE_MS = 3000;

function runtimeHostOf(ctx) {
  if (ctx && typeof ctx === "object") {
    if (ctx.root && typeof ctx.root === "object") return ctx.root;
    return ctx;
  }
  return globalThis;
}

function acquireRuntime(ctx, config) {
  const host = runtimeHostOf(ctx);
  let runtime = host[RUNTIME_KEY];
  if (runtime && runtime.director && runtime.turnRegistry) {
    if (runtime.detachTimer != null) { clearTimeout(runtime.detachTimer); runtime.detachTimer = null; }
    runtime.director.updateConfig(config);
    for (const turn of runtime.turnRegistry.turns.values()) {
      if (turn && typeof turn === "object") turn.ctx = ctx;
    }
    runtime.owners += 1;
    return { host, runtime };
  }
  const director = new AcpDirector(config, { sessionStore: createSessionStore() });
  const turnRegistry = new TurnRegistry();
  const onExit = () => { try { director.dispose(); } catch {} };
  try { process.once("exit", onExit); } catch {}
  runtime = { director, turnRegistry, owners: 1, detachTimer: null, onExit };
  host[RUNTIME_KEY] = runtime;
  return { host, runtime };
}

function releaseRuntime(host, runtime, graceMs = RELOAD_GRACE_MS) {
  if (!runtime) return;
  runtime.owners = Math.max(0, (runtime.owners || 1) - 1);
  if (runtime.owners > 0) return;
  const destroy = () => {
    runtime.detachTimer = null;
    if (runtime.owners > 0) return;
    if (host && host[RUNTIME_KEY] === runtime) { try { delete host[RUNTIME_KEY]; } catch {} }
    if (runtime.onExit) { try { process.removeListener("exit", runtime.onExit); } catch {} runtime.onExit = null; }
    try { runtime.turnRegistry.clear(); } catch {}
    try { runtime.director.dispose(); } catch {}
  };
  if (graceMs <= 0) { destroy(); return; }
  if (runtime.detachTimer != null) clearTimeout(runtime.detachTimer);
  runtime.detachTimer = setTimeout(destroy, graceMs);
  if (typeof runtime.detachTimer.unref === "function") runtime.detachTimer.unref();
}

function bindAcpToolExecutor(agent, preset, { boundAgents, turnRegistry, rootCtx, config }) {
  if (!agent || !isAcpPreset(preset, config) || boundAgents.has(agent)) return;
  const agentCtx = agent.ctx;
  if (!agentCtx || typeof agentCtx !== "object") return;
  boundAgents.add(agent);
  const executor = createAcpToolExecutor({
    agent,
    turnRegistry,
    rootTools: () => serviceOf(rootCtx, "tools"),
    agentPresets: () => serviceOf(rootCtx, "agentPresets"),
    config
  });
  const install = (tools) => {
    if (tools && typeof tools.setExecutor === "function") { try { tools.setExecutor(executor); } catch {} }
  };
  if (typeof agentCtx.inject === "function") {
    try { agentCtx.inject(["tools"], (scoped) => install(scoped && scoped.tools)); } catch {}
  } else {
    install(serviceOf(agentCtx, "tools"));
  }
}

function bindAcpJobController(agent, preset, { config }) {
  if (!agent || !isAcpPreset(preset, config)) return;
  ensureAcpJobController(agent);
}

function publishModelScope(ctx, catalogs, config) {
  if (!ctx || !ctx.reflect || typeof ctx.reflect.provide !== "function") return;
  ctx.reflect.provide("acpModelScope", {
    scopeForPreset: (p) => scopeForPreset(p, config),
    filterSessionCatalog: (c, p) => filterSessionCatalog(c, p, config),
    isAcpPreset: (p) => isAcpPreset(p, config),
    pickSelectionInScope,
    preferredModelForPreset(presetId) {
      const cat = typeof presetId === "string" && catalogs ? catalogs.get(presetId) : undefined;
      return cat && typeof cat.snapshot === "function" ? (trimmed(cat.snapshot().currentId) || undefined) : undefined;
    }
  });
}

export function apply(ctx, config = {}) {
  const { host: runtimeHost, runtime } = acquireRuntime(ctx, config);
  const { director, turnRegistry } = runtime;
  const boundAgents = new WeakSet();
  const catalogCache = createCatalogCacheStore();
  const catalogs = new Map();
  const rawGrace = config && typeof config === "object" ? config.reloadGraceMs : undefined;
  const reloadGraceMs = Number.isFinite(rawGrace) ? Math.max(0, Number(rawGrace)) : RELOAD_GRACE_MS;

  const agents = listAgents(config);
  for (const agent of agents) {
    const catalog = new ModelCatalog({
      cwd: refreshCwd(),
      cache: catalogCache,
      cacheKey: agent.id,
      loader: (cwd) => director.fetchCatalog(cwd, agent.id),
      formatError: (err) => formatCatalogFailure(err, {
        name: agent.name,
        command: (Array.isArray(agent.pathBinaries) && agent.pathBinaries[0]) || agent.name
      }),
      onError: (msg) => logCatalogFailure(ctx.logger, agent.provider, msg),
      onListChange: () => { try { ctx.emit("llm/models-updated", agent.provider); } catch {} }
    });
    catalogs.set(agent.id, catalog);
  }

  publishModelScope(ctx, catalogs, config);
  director.onCatalog = (parsed, agentId) => {
    const cat = catalogs.get(agentId);
    if (cat) cat.apply(parsed);
  };

  const selections = new Map();

  ctx.effect(() => () => {
    for (const cat of catalogs.values()) { try { cat.dispose(); } catch {} }
    try { void catalogCache.flush(); } catch {}
    releaseRuntime(runtimeHost, runtime, reloadGraceMs);
  }, "dsh-acp-client: dispose runtime");

  ctx.inject(["llm"], (child) => {
    child.effect(() => {
      const adapter = new AcpLlmAdapter({ director, ctx, catalogs, turnRegistry, config });
      const providers = agents.map((a) => a.provider);
      const stop = child.llm.registerAdapter(providers, adapter);
      return () => { try { stop(); } catch {} };
    }, "dsh-acp-client: llm adapter");
  });

  ctx.inject(["webServer"], (webCtx) => {
    webCtx.effect(() => {
      const stop = webCtx.webServer.register({
        kind: "exact",
        path: AGENTS_PATH,
        handler: createAgentsRoute(ctx, config)
      });
      return () => { try { if (typeof stop === "function") stop(); } catch {} };
    }, "dsh-acp-client: http routes");
  });

  ctx.inject(["agentPresets"], (child) => {
    child.effect(() => {
      const agentPresets = child.agentPresets;
      let active = true;
      let running = false;
      let rerun = false;
      let timer;

      const runReconcile = () => {
        if (!active) return;
        if (running) { rerun = true; return; }
        running = true;
        Promise.resolve(reconcileDefaultPreset(child, config))
          .catch(() => {})
          .finally(() => {
            running = false;
            if (active && rerun) {
              rerun = false;
              runReconcile();
            }
          });
      };

      const scheduleReconcile = () => {
        if (!active || timer !== undefined) return;
        timer = setTimeout(() => {
          timer = undefined;
          runReconcile();
        }, 0);
        if (typeof timer.unref === "function") timer.unref();
      };

      const stopGuard = guardDefaultPresetResolution(agentPresets, {
        onFallback: scheduleReconcile,
        config
      });
      const onPartialDispose = typeof child.on === "function"
        ? child.on("loader/partial-dispose", () => scheduleReconcile())
        : undefined;
      const onPluginChanged = typeof child.on === "function"
        ? child.on("plugin-manager/changed", () => scheduleReconcile())
        : undefined;
      const onSettingsUpdated = typeof child.on === "function"
        ? child.on("settings/document-updated", (ns) => {
            if (ns === AGENT_PRESET_SETTINGS_NS) scheduleReconcile();
          })
        : undefined;

      scheduleReconcile();

      return () => {
        active = false;
        if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
        stopGuard();
        try { if (typeof onPartialDispose === "function") onPartialDispose(); } catch {}
        try { if (typeof onPluginChanged === "function") onPluginChanged(); } catch {}
        try { if (typeof onSettingsUpdated === "function") onSettingsUpdated(); } catch {}

        // If the entire dsh-acp-client plugin is disabled while the host stays
        // running, heal any ACP selectedDefault after sibling presets unregister.
        const rootCtx = runtimeHost && typeof runtimeHost === "object" ? runtimeHost : child;
        let curDefault = "";
        try { curDefault = trimmed(agentPresets && agentPresets.defaultId); } catch {}
        if (isAcpPreset(curDefault, config)) {
          const cleanupTimer = setTimeout(() => {
            if (runtime && runtime.owners > 0) return;
            void reconcileDefaultPreset(rootCtx, config).catch(() => {});
          }, 150);
          if (typeof cleanupTimer.unref === "function") cleanupTimer.unref();
        }
      };
    }, "dsh-acp-client: preset default guard");
  });

  ctx.inject(["agents"], (child) => {
    child.effect(() => {
      const onCreated = child.on("agent/created", (payload) => {
        const agent = payload && payload.agent;
        if (!agent) return;
        const preset = presetOf(agent, serviceOf(child, "agentPresets"));
        bindAcpToolExecutor(agent, preset, { boundAgents, turnRegistry, rootCtx: child, config });
        bindAcpJobController(agent, preset, { config });
        guardAgentModelSelect(agent, () => presetOf(agent, serviceOf(child, "agentPresets")), config);
        bindPresetModelWatch(agent, preset, {
          catalogs,
          watches: selections,
          ordinaryPicker: () => pickOrdinaryFromCtx(child, config),
          config
        });
      });

      const onSelected = child.on("agent-preset/selected", (sessionId, agentPreset) => {
        const agent = child.agents && typeof child.agents.get === "function" ? child.agents.get(sessionId) : undefined;
        const presets = serviceOf(child, "agentPresets");
        const preset = trimmed(agentPreset) || presetOf(agent, presets);
        bindAcpToolExecutor(agent, preset, { boundAgents, turnRegistry, rootCtx: child, config });
        bindAcpJobController(agent, preset, { config });
        bindPresetModelWatch(agent, preset, {
          catalogs,
          watches: selections,
          ordinaryPicker: () => pickOrdinaryFromCtx(child, config),
          config
        });
      });

      const onDisposed = child.on("agent/disposed", (payload) => {
        const id = payload && payload.agent && payload.agent.id;
        if (id !== undefined) {
          const stop = selections.get(id);
          if (typeof stop === "function") { try { stop(); } catch {} }
          selections.delete(id);
          turnRegistry.release(id);
          director.release(id);
        }
      });

      return () => {
        for (const stop of selections.values()) { try { if (typeof stop === "function") stop(); } catch {} }
        selections.clear();
        try { if (typeof onCreated === "function") onCreated(); } catch {}
        try { if (typeof onSelected === "function") onSelected(); } catch {}
        try { if (typeof onDisposed === "function") onDisposed(); } catch {}
      };
    }, "dsh-acp-client: session hooks");
  });
}

export { AcpDirector };
