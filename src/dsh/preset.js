/**
 * Preset resolution, per-session model catalog scoping, and auto-select watchers.
 */

import { agentByPreset, listAgents } from "./agents.js";
import { DUMMY_MODEL } from "./models.js";
import { isObject, serviceOf, trimmed } from "../util.js";

export const OUT_OF_SCOPE_CODE = "session/model-unavailable";
const GUARDED = Symbol.for("dsh-acp-client.model-select-guard");

function providerMap(config = {}) {
  return Object.fromEntries(listAgents(config).map((a) => [a.id, a.provider]));
}

export function isAcpProvider(provider, config = {}) {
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

export function isSelectionInScope(selection, scope, config = {}) {
  if (!isObject(selection)) return false;
  const provider = trimmed(selection.provider);
  if (provider === "") return false;
  if (scope && scope.type === "acp") return provider === scope.provider;
  return !isAcpProvider(provider, config);
}

export function assertSelectionInScope(selection, presetId, config = {}) {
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

export function guardAgentModelSelect(agent, presetOfFn, config = {}) {
  if (!agent || !agent.model || typeof agent.model.select !== "function") return () => {};
  if (agent.model[GUARDED]) return () => {};
  const original = agent.model.select.bind(agent.model);
  const guarded = (selection) => {
    const preset = typeof presetOfFn === "function" ? presetOfFn() : undefined;
    assertSelectionInScope(selection, preset, config);
    return original(selection);
  };
  guarded[GUARDED] = true;
  agent.model.select = guarded;
  agent.model[GUARDED] = true;
  return () => {
    try { agent.model.select = original; } catch {}
    try { delete agent.model[GUARDED]; } catch {}
  };
}

function deferSelect(fn) {
  let handle = setImmediate(() => { handle = undefined; try { fn(); } catch {} });
  return () => { if (handle !== undefined) { clearImmediate(handle); handle = undefined; } };
}

function hasAcpSelection(current, provider) {
  if (!isObject(current)) return false;
  return current.provider === provider && trimmed(current.model) !== "" && current.model !== DUMMY_MODEL;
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
      let cancelRun;
      let stopCatalog;
      const teardown = () => {
        stopped = true;
        if (stopCatalog) { try { stopCatalog(); } catch {} stopCatalog = undefined; }
        if (cancelRun) { cancelRun(); cancelRun = undefined; }
      };
      const schedule = () => {
        if (stopped || cancelRun) return;
        cancelRun = deferSelect(() => {
          cancelRun = undefined;
          if (stopped) return;
          const cur = typeof agent.model.current === "function" ? agent.model.current() : undefined;
          if (hasAcpSelection(cur, def.provider)) { teardown(); return; }
          const snap = catalog && typeof catalog.snapshot === "function" ? catalog.snapshot() : { currentId: "" };
          const model = trimmed(snap.currentId);
          if (model !== "" && model !== DUMMY_MODEL) {
            agent.model.select({ provider: def.provider, model });
            teardown();
          }
        });
      };
      if (catalog && typeof catalog.onChange === "function") stopCatalog = catalog.onChange(schedule);
      if (catalog && typeof catalog.scheduleRefresh === "function") { try { catalog.scheduleRefresh(); } catch {} }
      schedule();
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
          if (!cancelled) agent.model.select(sel);
        });
      }).catch(() => {});
    }
  }

  if (watches && id !== undefined) watches.set(id, stop);
  return stop;
}
