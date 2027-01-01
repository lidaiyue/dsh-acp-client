/**
 * Preset resolution, per-session model catalog scoping, and auto-select watchers.
 */

import { agentByPreset, listAgents } from "./agents.js";
import { DUMMY_MODEL } from "./models.js";
import { isObject, serviceOf, trimmed } from "../util.js";

const OUT_OF_SCOPE_CODE = "session/model-unavailable";
export const AGENT_PRESET_SETTINGS_NS = "agent-preset-registry";
const GUARDED = Symbol.for("dsh-acp-client.model-select-guard");
const PRESET_GUARDED = Symbol.for("dsh-acp-client.preset-default-guard");
const COMPACTION_GUARDED = Symbol.for("dsh-acp-client.compaction-guard");

function providerMap(config = {}) {
  return Object.fromEntries(listAgents(config).map((a) => [a.id, a.provider]));
}

function isAcpProvider(provider, config = {}) {
  return typeof provider === "string" && Object.hasOwn(providerMap(config), provider);
}

export function isAcpPreset(presetId, config = {}) {
  return typeof presetId === "string" && Object.hasOwn(providerMap(config), presetId);
}

export function scopeForPreset(presetId, config = {}) {
  const map = providerMap(config);
  if (typeof presetId === "string" && Object.hasOwn(map, presetId)) {
    return { type: "acp", provider: map[presetId] };
  }
  return { type: "standard" };
}

function isSelectionInScope(selection, scope, config = {}) {
  if (!isObject(selection)) return false;
  const provider = trimmed(selection.provider);
  if (provider === "") return false;
  if (scope && scope.type === "acp") return provider === scope.provider;
  return !isAcpProvider(provider, config);
}

function assertSelectionInScope(selection, presetId, config = {}) {
  const scope = scopeForPreset(presetId, config);
  if (isSelectionInScope(selection, scope, config)) return selection;
  const provider = trimmed(selection && selection.provider);
  const model = trimmed(selection && selection.model);
  const route = provider ? (model ? `${provider}/${model}` : provider) : "model";
  const msg = scope.type === "acp"
    ? `Model ${route} is not available for the ${scope.provider} preset.`
    : `Model ${route} is not available for this agent preset.`;
  const err = new Error(msg);
  err.code = OUT_OF_SCOPE_CODE;
  throw err;
}

export function filterSessionCatalog(catalog, presetId, config = {}) {
  const src = isObject(catalog) ? catalog : {};
  const scope = scopeForPreset(trimmed(presetId) || undefined, config);
  const inScope = (id) => (scope.type === "acp" ? id === scope.provider : !isAcpProvider(id, config));
  const groups = (Array.isArray(src.groups) ? src.groups : []).filter((g) => g && inScope(g.id));
  const failures = (Array.isArray(src.failures) ? src.failures : []).filter((f) => f && inScope(f.id));
  const routableProviders = (Array.isArray(src.routableProviders) ? src.routableProviders : []).filter(inScope);
  const current = isObject(src.current) ? src.current : null;
  const routable = Boolean(
    current && groups.some((g) => g.id === current.provider && Array.isArray(g.models) && g.models.some((m) => m && m.id === current.model))
  );
  return { groups, failures, routableProviders, routable };
}

export function pickSelectionInScope(groups, preferredModelId) {
  const list = Array.isArray(groups) ? groups : [];
  const make = (g, m) => ({
    provider: g.id,
    model: m.id,
    ...(m.reasoning && trimmed(m.reasoning.defaultEffort) ? { reasoningEffort: m.reasoning.defaultEffort } : {})
  });
  const wanted = trimmed(preferredModelId);
  if (wanted !== "") {
    for (const g of list) {
      if (!g || !trimmed(g.id) || !Array.isArray(g.models)) continue;
      const found = g.models.find((m) => m && m.id === wanted);
      if (found) return make(g, found);
    }
  }
  for (const g of list) {
    if (!g || !trimmed(g.id) || !Array.isArray(g.models)) continue;
    const first = g.models.find((m) => m && trimmed(m.id) !== "");
    if (first) return make(g, first);
  }
  return null;
}

export function presetOf(agent, agentPresets) {
  const svc = isObject(agentPresets) ? agentPresets : serviceOf(agent && agent.ctx, "agentPresets");
  if (svc && typeof svc.composedPreset === "function" && agent && agent.ctx) {
    try { const v = trimmed(svc.composedPreset(agent.ctx)); if (v) return v; } catch {}
  }
  if (svc && typeof svc.presetForSession === "function" && agent && agent.session) {
    try { const v = trimmed(svc.presetForSession(agent.session)); if (v) return v; } catch {}
  }
  return trimmed(agent && agent.session && agent.session.header && agent.session.header.agentPreset) || undefined;
}

export function workspaceOf(agent) {
  return trimmed(agent && agent.session && agent.session.header && agent.session.header.cwd);
}

function addGuardOwner(state, owner, applyOwner) {
  if (!Array.isArray(state.stack)) state.stack = [];
  state.stack.push(owner);
  applyOwner(state, owner);
  return () => {
    const idx = state.stack.indexOf(owner);
    if (idx === -1) return;
    state.stack.splice(idx, 1);
    if (state.stack.length === 0) {
      state.unwrap();
      return;
    }
    applyOwner(state, state.stack[state.stack.length - 1]);
  };
}

export function guardAgentModelSelect(agent, presetOfFn, config = {}) {
  if (!agent || !agent.model || typeof agent.model.select !== "function") return () => {};
  const existing = agent.model[GUARDED];
  if (existing && typeof existing !== "object") return () => {};
  const applyOwner = (state, owner) => {
    state.presetOfFn = owner.presetOfFn;
    state.config = owner.config;
  };
  if (existing) {
    return addGuardOwner(existing, { presetOfFn, config }, applyOwner);
  }
  const hadOwn = Object.prototype.hasOwnProperty.call(agent.model, "select");
  const original = agent.model.select;
  const state = { stack: [], presetOfFn, config, unwrap: () => {} };
  const guarded = function (selection) {
    const preset = typeof state.presetOfFn === "function" ? state.presetOfFn() : undefined;
    assertSelectionInScope(selection, preset, state.config);
    return original.call(this, selection);
  };
  guarded[GUARDED] = true;
  state.unwrap = () => {
    try {
      if (agent.model.select === guarded) {
        if (hadOwn) agent.model.select = original;
        else delete agent.model.select;
      }
    } catch {}
    try { delete agent.model[GUARDED]; } catch {}
  };
  agent.model.select = guarded;
  agent.model[GUARDED] = state;
  return addGuardOwner(state, { presetOfFn, config }, applyOwner);
}

function deferSelect(fn) {
  let handle = setImmediate(() => { handle = undefined; try { fn(); } catch {} });
  return () => { if (handle !== undefined) { clearImmediate(handle); handle = undefined; } };
}

function hasAcpSelection(current, provider, models) {
  if (!isObject(current)) return false;
  const model = trimmed(current.model);
  if (current.provider !== provider || model === "" || model === DUMMY_MODEL) return false;
  if (Array.isArray(models) && models.length > 0) {
    return models.some((m) => m && trimmed(m.id) === model);
  }
  return true;
}

export async function pickOrdinaryFromCtx(ctx, config = {}) {
  const defSvc = serviceOf(ctx, "agentDefaultModel");
  const defSel = defSvc && typeof defSvc.currentSelection === "function" ? defSvc.currentSelection() : undefined;
  const llm = serviceOf(ctx, "llm");
  if (defSel && isSelectionInScope(defSel, { type: "standard" }, config) && trimmed(defSel.model) !== "") {
    const next = { provider: defSel.provider, model: trimmed(defSel.model) };
    if (trimmed(defSel.reasoningEffort) !== "") {
      next.reasoningEffort = trimmed(defSel.reasoningEffort);
      return next;
    }
    if (llm && typeof llm.resolveModelInfo === "function") {
      try {
        const res = await llm.resolveModelInfo(defSel.provider, next.model);
        if (res && res.reasoning && trimmed(res.reasoning.defaultEffort)) next.reasoningEffort = res.reasoning.defaultEffort;
      } catch {}
    }
    return next;
  }
  if (!llm || typeof llm.listProviders !== "function" || typeof llm.listModels !== "function") return undefined;
  const providers = (Array.isArray(llm.listProviders()) ? llm.listProviders() : [])
    .filter((p) => p && trimmed(p.id) !== "" && !isAcpProvider(p.id, config));
  for (const p of providers) {
    try {
      const models = await llm.listModels(p.id);
      const first = (Array.isArray(models) ? models : []).find((m) => m && trimmed(m.id) !== "");
      if (first) return { provider: p.id, model: first.id };
    } catch {}
  }
  return undefined;
}

export function bindPresetModelWatch(agent, presetId, { catalogs, watches, ordinaryPicker, config } = {}) {
  const id = agent && agent.id;
  if (watches && id !== undefined) {
    const prev = watches.get(id);
    if (typeof prev === "function") { try { prev(); } catch {} }
  }

  let stop = () => {};
  if (isAcpPreset(presetId, config)) {
    const def = agentByPreset(presetId, config);
    const catalog = catalogs && typeof catalogs.get === "function" ? catalogs.get(presetId) : undefined;
    if (def && agent && agent.model) {
      let stopped = false;
      let refreshSettled = !(catalog && typeof catalog.refresh === "function");
      let cancelRun;
      let stopCatalog;
      const teardown = () => {
        stopped = true;
        if (stopCatalog) { try { stopCatalog(); } catch {} stopCatalog = undefined; }
        if (cancelRun) { cancelRun(); cancelRun = undefined; }
      };
      const applySelection = () => {
        if (stopped) return;
        const snap = catalog && typeof catalog.snapshot === "function" ? catalog.snapshot() : { currentId: "", models: [] };
        const models = Array.isArray(snap.models) ? snap.models : [];
        const cur = typeof agent.model.current === "function" ? agent.model.current() : undefined;
        if (hasAcpSelection(cur, def.provider, models)) {
          if (refreshSettled) teardown();
          return;
        }
        const model = trimmed(snap.currentId);
        if (model !== "" && model !== DUMMY_MODEL) {
          try { agent.model.select({ provider: def.provider, model }); } catch {}
          if (refreshSettled) teardown();
        }
      };
      const schedule = () => {
        if (stopped || cancelRun) return;
        cancelRun = deferSelect(() => {
          cancelRun = undefined;
          applySelection();
        });
      };
      if (catalog && typeof catalog.onChange === "function") stopCatalog = catalog.onChange(schedule);
      // Apply cached selection immediately so agent-preset/selected and
      // model/selection land together without flashing "请选择模型".
      applySelection();
      // Entering the preset is the moment its picker needs a current catalog.
      // Use cached/scheduled refresh so warm/prewarmed hosts supply models
      // instead of spawning a cold disposable CLI probe on every select/open.
      if (catalog && typeof catalog.refresh === "function") {
        try {
          Promise.resolve(catalog.refresh({ force: false }))
            .catch(() => {})
            .finally(() => {
              refreshSettled = true;
              if (!stopped) schedule();
            });
        } catch {
          refreshSettled = true;
        }
      }
      stop = teardown;
    }
  } else if (agent && agent.model && typeof ordinaryPicker === "function") {
    const cur = typeof agent.model.current === "function" ? agent.model.current() : undefined;
    if (cur && isAcpProvider(cur.provider, config)) {
      let cancelled = false;
      let cancelRun;
      stop = () => { cancelled = true; if (cancelRun) { cancelRun(); cancelRun = undefined; } };
      Promise.resolve(ordinaryPicker()).then((sel) => {
        if (cancelled || !sel || !trimmed(sel.provider) || !trimmed(sel.model) || isAcpProvider(sel.provider, config)) return;
        cancelRun = deferSelect(() => {
          cancelRun = undefined;
          if (cancelled || agent.disposed) return;
          const latest = typeof agent.model.current === "function" ? agent.model.current() : undefined;
          if (latest && trimmed(latest.provider) !== "" && !isAcpProvider(latest.provider, config)) return;
          try { agent.model.select(sel); } catch {}
        });
      }).catch(() => {});
    }
  }

  if (watches && id !== undefined) watches.set(id, stop);
  return stop;
}

function isHealthyPreset(row) {
  return isObject(row) && trimmed(row.id) !== "" && row.broken === undefined;
}

function isRecoverablePresetError(err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  return code === "agent-preset/not-found" || code === "agent-preset/invalid";
}

/**
 * Pick the best healthy preset from the live roster when the current default is
 * disabled, removed, or broken.
 */
export function pickFallbackPreset(roster, configuredDefault, config = {}) {
  const list = Array.isArray(roster) ? roster.filter(isHealthyPreset) : [];
  if (list.length === 0) return undefined;
  const base = trimmed(configuredDefault);
  if (base !== "" && list.some((r) => trimmed(r.id) === base)) return base;
  const nonAcp = list.find((r) => !isAcpPreset(trimmed(r.id), config));
  if (nonAcp) return trimmed(nonAcp.id);
  return trimmed(list[0].id);
}

/**
 * Reconcile a stale `agent-preset-registry.selectedDefault` (and ACP
 * `agent-default-model`) after a preset or the ACP plugin is disabled so
 * creating a new session never fails with `agent-preset/not-found`.
 */
export async function reconcileDefaultPreset(ctx, config = {}) {
  const agentPresets = serviceOf(ctx, "agentPresets");
  if (!agentPresets || typeof agentPresets.list !== "function") return { changed: false };
  const loader = serviceOf(ctx, "loader");
  if (loader && typeof loader.await === "function") {
    try { await loader.await(); } catch { return { changed: false }; }
  }
  const currentDefault = trimmed(agentPresets.defaultId);
  if (currentDefault === "") return { changed: false };

  let roster;
  try { roster = await agentPresets.list(); } catch { return { changed: false }; }
  if (!Array.isArray(roster) || roster.length === 0) return { changed: false };
  if (roster.some((r) => isHealthyPreset(r) && trimmed(r.id) === currentDefault)) {
    return { changed: false };
  }

  const configuredDefault = trimmed(agentPresets.config && agentPresets.config.default);
  const fallbackId = pickFallbackPreset(roster, configuredDefault, config);
  if (!fallbackId) return { changed: false };

  const settings = serviceOf(ctx, "settings");
  let persisted = false;
  if (settings) {
    if (fallbackId === configuredDefault && typeof settings.mutate === "function") {
      try {
        await settings.mutate(AGENT_PRESET_SETTINGS_NS, [{ op: "unset", path: ["selectedDefault"] }]);
        persisted = true;
      } catch {}
    }
    if (!persisted && typeof settings.update === "function") {
      try {
        await settings.update(AGENT_PRESET_SETTINGS_NS, { selectedDefault: fallbackId });
        persisted = true;
      } catch {}
    }
  }

  if (!isAcpPreset(fallbackId, config)) {
    const defSvc = serviceOf(ctx, "agentDefaultModel");
    if (defSvc && typeof defSvc.currentSelection === "function" && typeof defSvc.saveSelection === "function") {
      try {
        const cur = defSvc.currentSelection();
        if (cur && isAcpProvider(cur.provider, config)) {
          const ordinary = await pickOrdinaryFromCtx(ctx, config);
          if (ordinary) await defSvc.saveSelection(ordinary);
        }
      } catch {}
    }
  }

  return { changed: true, from: currentDefault, to: fallbackId, persisted };
}

/**
 * Guard default preset resolution (`resolve(undefined)` / `mount(ctx, undefined)`)
 * against a stale `selectedDefault` during the window before settings persist
 * or when settings are read-only. Explicit preset ids are never intercepted.
 */
export function guardDefaultPresetResolution(agentPresets, { onFallback, config = {} } = {}) {
  if (!agentPresets || typeof agentPresets !== "object") return () => {};
  const existing = agentPresets[PRESET_GUARDED];
  if (existing && typeof existing !== "object") return () => {};
  const applyOwner = (state, owner) => {
    state.onFallback = owner.onFallback;
    state.config = owner.config;
  };
  if (existing) {
    return addGuardOwner(existing, { onFallback, config }, applyOwner);
  }
  const origResolve = typeof agentPresets.resolve === "function" ? agentPresets.resolve : undefined;
  const origMount = typeof agentPresets.mount === "function" ? agentPresets.mount : undefined;
  if (!origResolve && !origMount) return () => {};
  const hadOwnResolve = origResolve ? Object.prototype.hasOwnProperty.call(agentPresets, "resolve") : false;
  const hadOwnMount = origMount ? Object.prototype.hasOwnProperty.call(agentPresets, "mount") : false;
  const state = { stack: [], onFallback, config, unwrap: () => {} };

  const fallbackIdOf = async () => {
    if (typeof agentPresets.list !== "function") return undefined;
    try {
      const roster = await agentPresets.list();
      return pickFallbackPreset(roster, agentPresets.config && agentPresets.config.default, state.config);
    } catch {
      return undefined;
    }
  };

  const notifyFallback = () => {
    if (typeof state.onFallback === "function") {
      try { state.onFallback(); } catch {}
    }
  };

  let wrappedResolve;
  if (origResolve) {
    wrappedResolve = async function (id) {
      try {
        return await origResolve.call(this, id);
      } catch (err) {
        if (id !== undefined || !isRecoverablePresetError(err)) throw err;
        const fallbackId = await fallbackIdOf();
        if (!fallbackId) throw err;
        notifyFallback();
        return await origResolve.call(this, fallbackId);
      }
    };
    agentPresets.resolve = wrappedResolve;
  }

  let wrappedMount;
  if (origMount) {
    wrappedMount = async function (agentCtx, id) {
      try {
        return await origMount.call(this, agentCtx, id);
      } catch (err) {
        if (id !== undefined || !isRecoverablePresetError(err)) throw err;
        const fallbackId = await fallbackIdOf();
        if (!fallbackId) throw err;
        notifyFallback();
        return await origMount.call(this, agentCtx, fallbackId);
      }
    };
    agentPresets.mount = wrappedMount;
  }

  state.unwrap = () => {
    try {
      if (wrappedResolve && agentPresets.resolve === wrappedResolve) {
        if (hadOwnResolve) agentPresets.resolve = origResolve;
        else delete agentPresets.resolve;
      }
    } catch {}
    try {
      if (wrappedMount && agentPresets.mount === wrappedMount) {
        if (hadOwnMount) agentPresets.mount = origMount;
        else delete agentPresets.mount;
      }
    } catch {}
    try { delete agentPresets[PRESET_GUARDED]; } catch {}
  };
  agentPresets[PRESET_GUARDED] = state;
  return addGuardOwner(state, { onFallback, config }, applyOwner);
}


/**
 * DSH 0.3 loads an automatic compaction engine for every preset. ACP sessions
 * own their context inside the ACP agent, and our adapter intentionally refuses
 * `purpose: "compaction"` requests (it forwards only real user turns). Without
 * this guard, DSH 0.3 pressure compaction calls the adapter and blocks model
 * switches with MODEL_SWITCH_COMPACTION_FAILED (and logs a failure every step).
 * Skip compaction for ACP agents at the engine boundary instead of by lying
 * about their context window.
 */
export function guardAcpCompaction(ctx, config = {}) {
  const engine = serviceOf(ctx, "compaction");
  if (!engine || typeof engine !== "object") return () => {};
  const existing = engine[COMPACTION_GUARDED];
  if (existing && typeof existing !== "object") return () => {};
  const applyOwner = (state, owner) => {
    state.ctx = owner.ctx;
    state.config = owner.config;
  };
  if (existing) {
    return addGuardOwner(existing, { ctx, config }, applyOwner);
  }
  const state = { stack: [], ctx, config, unwrap: () => {} };
  const isAcpAgent = (agent) => {
    if (!agent || typeof agent !== "object") return false;
    const agentPresets = serviceOf(state.ctx, "agentPresets");
    return isAcpPreset(presetOf(agent, agentPresets), state.config);
  };
  const patches = [];
  for (const name of ["compactIfNeeded", "compactPressure", "compactNow"]) {
    let original;
    try { original = engine[name]; } catch { continue; }
    if (typeof original !== "function") continue;
    const hadOwn = Object.prototype.hasOwnProperty.call(engine, name);
    const wrapped = function (agent, ...rest) {
      if (isAcpAgent(agent)) return Promise.resolve(null);
      return original.apply(this, [agent, ...rest]);
    };
    try {
      engine[name] = wrapped;
      patches.push({ name, original, hadOwn, wrapped });
    } catch {}
  }
  if (patches.length === 0) return () => {};
  state.unwrap = () => {
    for (const patch of patches) {
      try {
        if (engine[patch.name] === patch.wrapped) {
          if (patch.hadOwn) engine[patch.name] = patch.original;
          else delete engine[patch.name];
        }
      } catch {}
    }
    try { delete engine[COMPACTION_GUARDED]; } catch {}
  };
  try { engine[COMPACTION_GUARDED] = state; } catch {}
  return addGuardOwner(state, { ctx, config }, applyOwner);
}
