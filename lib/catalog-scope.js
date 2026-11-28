/**
 * Per-session model-catalog scope for ACP vs official presets.
 * The official host catalog stays complete; callers filter the directory
 * (or selection) for one session's current preset.
 */

import { listAgents } from "./agents.js";

/** Preset id → provider id derived from the single built-in agent registry. */
export const ACP_PRESET_PROVIDERS = Object.freeze(
  Object.fromEntries(listAgents().map((agent) => [agent.id, agent.provider]))
);

export const OUT_OF_SCOPE_CODE = "session/model-unavailable";

const GUARDED = Symbol.for("dsh-acp-client.model-select-guard");
const WRAPPED = Symbol.for("dsh-acp-client.model-directory-wrap");

export function isAcpProvider(provider) {
  return typeof provider === "string" && Object.prototype.hasOwnProperty.call(ACP_PRESET_PROVIDERS, provider);
}

export function isAcpPreset(presetId) {
  return typeof presetId === "string" && Object.prototype.hasOwnProperty.call(ACP_PRESET_PROVIDERS, presetId);
}

/**
 * Scope for one session preset. Unknown / official presets (standard, ptc,
 * minimal, creator, …) hide every ACP provider.
 */
export function scopeForPreset(presetId) {
  if (isAcpPreset(presetId)) {
    return { type: "acp", provider: ACP_PRESET_PROVIDERS[presetId] };
  }
  return { type: "standard" };
}

export function isSelectionInScope(selection, scope) {
  if (selection === undefined || selection === null || typeof selection !== "object") return false;
  const provider = typeof selection.provider === "string" ? selection.provider : "";
  if (provider === "") return false;
  if (scope && scope.type === "acp") return provider === scope.provider;
  return !isAcpProvider(provider);
}

export function outOfScopeMessage(selection, scope) {
  const provider = selection && typeof selection.provider === "string" ? selection.provider : "";
  const model = selection && typeof selection.model === "string" ? selection.model : "";
  const route = provider === "" ? "model" : (model === "" ? provider : provider + "/" + model);
  if (scope && scope.type === "acp") {
    return "Model " + route + " is not available for the " + scope.provider + " preset.";
  }
  return "Model " + route + " is not available for this agent preset.";
}

export function assertSelectionInScope(selection, presetId) {
  const scope = scopeForPreset(presetId);
  if (isSelectionInScope(selection, scope)) return selection;
  const error = new Error(outOfScopeMessage(selection, scope));
  error.code = OUT_OF_SCOPE_CODE;
  throw error;
}

export function filterCatalogParts(catalog, scope) {
  const source = catalog && typeof catalog === "object" ? catalog : {};
  const groups = Array.isArray(source.groups) ? source.groups : [];
  const failures = Array.isArray(source.failures) ? source.failures : [];
  if (scope && scope.type === "acp") {
    return {
      groups: groups.filter((group) => group && group.id === scope.provider),
      failures: failures.filter((failure) => failure && failure.id === scope.provider)
    };
  }
  return {
    groups: groups.filter((group) => group && !isAcpProvider(group.id)),
    failures: failures.filter((failure) => failure && !isAcpProvider(failure.id))
  };
}

function providerInScope(id, scope) {
  if (typeof id !== "string" || id === "") return false;
  if (scope && scope.type === "acp") return id === scope.provider;
  return !isAcpProvider(id);
}

/**
 * Session catalog for a caller that does not use the web model directory
 * (the mobile session model list). Keeps one ACP provider, or hides every
 * ACP provider for an official preset. `routable` is recomputed against the
 * groups that remain.
 */
export function filterSessionCatalog(catalog, presetId) {
  const source = catalog && typeof catalog === "object" ? catalog : {};
  const scope = scopeForPreset(typeof presetId === "string" && presetId !== "" ? presetId : undefined);
  const { groups, failures } = filterCatalogParts(source, scope);
  const providers = Array.isArray(source.routableProviders) ? source.routableProviders : [];
  const routableProviders = providers.filter((id) => providerInScope(id, scope));
  const current = source.current && typeof source.current === "object" ? source.current : null;
  const routable = !!(current && groups.some((group) => modelInGroup(group, current)));
  return { groups, failures, routableProviders, routable };
}

function modelInGroup(group, selection) {
  if (!group || !selection || group.id !== selection.provider || !Array.isArray(group.models)) return false;
  return group.models.some((model) => model && model.id === selection.model);
}

/**
 * Pick a valid selection from already-scoped groups (for callers like mobile
 * new-chat/blank-session where the global default may be out of scope).
 */
export function pickSelectionInScope(groups, preferredModelId) {
  const list = Array.isArray(groups) ? groups : [];
  const wanted = typeof preferredModelId === "string" ? preferredModelId.trim() : "";
  if (wanted !== "") {
    for (const group of list) {
      if (!group || typeof group.id !== "string" || group.id === "" || !Array.isArray(group.models)) continue;
      const matched = group.models.find((model) => model && model.id === wanted);
      if (matched) return selectionFromGroup(group, matched);
    }
  }
  for (const group of list) {
    if (!group || typeof group.id !== "string" || group.id === "" || !Array.isArray(group.models)) continue;
    for (const model of group.models) {
      if (!model || typeof model.id !== "string" || model.id.trim() === "") continue;
      return selectionFromGroup(group, model);
    }
  }
  return null;
}

export function directoryStateInScope(state, scope) {
  const source = state && typeof state === "object" ? state : {};
  const { groups, failures } = filterCatalogParts(source, scope);
  const current = source.current === undefined ? null : source.current;
  const resolved = source.status === "ready";
  const routable = !resolved
    ? (source.routable === undefined ? null : source.routable)
    : current !== null && groups.some((group) => modelInGroup(group, current));
  return { ...source, groups, failures, routable };
}

function effortOf(model) {
  if (!model || !model.reasoning || typeof model.reasoning !== "object") return undefined;
  const effort = model.reasoning.defaultEffort;
  return typeof effort === "string" && effort !== "" ? effort : undefined;
}

function selectionFromGroup(group, model, fallbackEffort) {
  const next = { provider: group.id, model: model.id };
  const effort = fallbackEffort !== undefined ? fallbackEffort : effortOf(model);
  if (effort !== undefined) next.reasoningEffort = effort;
  return next;
}

function findModel(groups, selection) {
  if (!selection) return undefined;
  for (const group of groups) {
    if (!group || group.id !== selection.provider || !Array.isArray(group.models)) continue;
    const model = group.models.find((entry) => entry && entry.id === selection.model);
    if (model) return { group, model };
  }
  return undefined;
}

/**
 * Pick an ordinary (non-ACP) model when leaving an ACP preset.
 * Prefers the deployment default when it is already a non-ACP model;
 * otherwise the first model of the first ordinary provider group.
 */
export function pickOrdinarySelection({ defaultSelection, groups } = {}) {
  const list = Array.isArray(groups) ? groups.filter((group) => group && !isAcpProvider(group.id)) : [];
  const preferred = defaultSelection && isSelectionInScope(defaultSelection, { type: "standard" })
    ? defaultSelection
    : undefined;
  if (preferred) {
    const found = findModel(list, preferred);
    if (found) {
      return selectionFromGroup(
        found.group,
        found.model,
        typeof preferred.reasoningEffort === "string" ? preferred.reasoningEffort : undefined
      );
    }
    if (typeof preferred.model === "string" && preferred.model.trim() !== "") {
      const next = { provider: preferred.provider, model: preferred.model.trim() };
      if (typeof preferred.reasoningEffort === "string" && preferred.reasoningEffort !== "") {
        next.reasoningEffort = preferred.reasoningEffort;
      }
      return next;
    }
  }
  for (const group of list) {
    if (!Array.isArray(group.models) || group.models.length === 0) continue;
    const model = group.models[0];
    if (!model || typeof model.id !== "string" || model.id.trim() === "") continue;
    return selectionFromGroup(group, model);
  }
  return undefined;
}

async function modelsOf(llm, providerId) {
  const models = await llm.listModels(providerId);
  return Array.isArray(models) ? models : [];
}

/**
 * Build the ordinary-model picker input from the live LLM registry,
 * skipping ACP providers. Does not call official `buildModelCatalog`.
 */
export async function ordinaryCatalogFromLlm(llm, defaultSelection) {
  if (!llm || typeof llm.listProviders !== "function" || typeof llm.listModels !== "function") {
    return { defaultSelection, groups: [] };
  }
  const providers = llm.listProviders();
  const list = Array.isArray(providers) ? providers : [];
  const ordinary = list.filter((provider) => {
    const id = provider && typeof provider.id === "string" ? provider.id : "";
    return id !== "" && !isAcpProvider(id);
  });
  const canResolve = typeof llm.resolveModelInfo === "function";
  const resolvedGroups = await Promise.all(ordinary.map(async (provider) => {
    const id = provider.id;
    try {
      const models = await modelsOf(llm, id);
      const valid = models.filter((model) => model && typeof model.id === "string" && model.id.trim() !== "");
      const entries = await Promise.all(valid.map(async (model) => {
        let reasoning = model.reasoning;
        if (canResolve) {
          try {
            const resolved = await llm.resolveModelInfo(id, model.id);
            if (resolved && resolved.reasoning) reasoning = resolved.reasoning;
          } catch {}
        }
        const entry = { id: model.id, name: typeof model.name === "string" ? model.name : model.id };
        if (reasoning) entry.reasoning = reasoning;
        return entry;
      }));
      if (entries.length === 0) return null;
      return {
        id,
        name: typeof provider.name === "string" ? provider.name : id,
        models: entries
      };
    } catch {
      // A failed ordinary provider is skipped here; the official shared
      // catalog still surfaces that failure in the picker.
      return null;
    }
  }));
  return { defaultSelection, groups: resolvedGroups.filter(Boolean) };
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

export async function pickOrdinaryFromCtx(ctx) {
  const agentDefaultModel = serviceOf(ctx, "agentDefaultModel");
  const defaultSelection = agentDefaultModel && typeof agentDefaultModel.currentSelection === "function"
    ? agentDefaultModel.currentSelection()
    : undefined;
  const llm = serviceOf(ctx, "llm");
  if (defaultSelection && isSelectionInScope(defaultSelection, { type: "standard" })) {
    const model = typeof defaultSelection.model === "string" ? defaultSelection.model.trim() : "";
    if (model !== "") {
      const next = { provider: defaultSelection.provider, model };
      if (typeof defaultSelection.reasoningEffort === "string" && defaultSelection.reasoningEffort !== "") {
        next.reasoningEffort = defaultSelection.reasoningEffort;
        return next;
      }
      if (llm && typeof llm.resolveModelInfo === "function") {
        try {
          const resolved = await llm.resolveModelInfo(defaultSelection.provider, model);
          const effort = effortOf(resolved);
          if (effort !== undefined) next.reasoningEffort = effort;
        } catch {}
      }
      return next;
    }
  }
  const catalog = await ordinaryCatalogFromLlm(llm, defaultSelection);
  return pickOrdinarySelection(catalog);
}

/**
 * Wrap `agent.model.select` so out-of-scope picks (including direct RPCs)
 * are rejected. In-scope auto-select still goes through the original method.
 */
export function guardAgentModelSelect(agent, presetOfFn) {
  if (!agent || !agent.model || typeof agent.model.select !== "function") return () => {};
  if (agent.model[GUARDED]) return () => {};
  const original = agent.model.select.bind(agent.model);
  const guarded = (selection) => {
    const preset = typeof presetOfFn === "function" ? presetOfFn() : undefined;
    assertSelectionInScope(selection, preset);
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

/**
 * Filter a directory snapshot for a preset. The object is new whenever this
 * is called; {@link wrapDirectoryStore} caches it for useSyncExternalStore.
 */
export function wrapDirectoryStore(store, presetOfFn, presetSubscribe) {
  if (!store || typeof store.getSnapshot !== "function") return store;
  if (store[WRAPPED]) return store;
  let cachedSource;
  let cachedPreset;
  let cachedState;
  const getSnapshot = () => {
    const source = store.getSnapshot();
    const preset = typeof presetOfFn === "function" ? presetOfFn() : undefined;
    if (cachedState !== undefined && cachedSource === source && Object.is(cachedPreset, preset)) {
      return cachedState;
    }
    cachedSource = source;
    cachedPreset = preset;
    cachedState = directoryStateInScope(source, scopeForPreset(preset));
    return cachedState;
  };
  const filtered = {
    getSnapshot,
    subscribe(listener) {
      if (typeof listener !== "function") return () => {};
      const stops = [];
      if (typeof store.subscribe === "function") {
        const stop = store.subscribe(listener);
        if (typeof stop === "function") stops.push(stop);
      }
      if (typeof presetSubscribe === "function") {
        const stop = presetSubscribe(() => listener());
        if (typeof stop === "function") stops.push(stop);
      }
      return () => {
        for (const stop of stops) {
          try { stop(); } catch {}
        }
      };
    },
    update: typeof store.update === "function" ? store.update.bind(store) : undefined,
    set: typeof store.set === "function" ? store.set.bind(store) : undefined
  };
  filtered[WRAPPED] = true;
  return filtered;
}

/**
 * Per-session directory wrapper used by the official picker entries.
 * Filters `store` / `load()` and rejects out-of-scope `select()`.
 */
export function wrapModelDirectory(directory, presetOfFn, presetSubscribe) {
  if (!directory || directory[WRAPPED]) return directory;
  const store = wrapDirectoryStore(directory.store, presetOfFn, presetSubscribe);
  const wrapped = {
    get store() { return store; },
    load: async () => {
      const state = typeof directory.load === "function" ? await directory.load() : directory.store.getSnapshot();
      const preset = typeof presetOfFn === "function" ? presetOfFn() : undefined;
      return directoryStateInScope(state, scopeForPreset(preset));
    },
    select: async (selection) => {
      const preset = typeof presetOfFn === "function" ? presetOfFn() : undefined;
      const scope = scopeForPreset(preset);
      if (!isSelectionInScope(selection, scope)) {
        return { ok: false, error: { code: OUT_OF_SCOPE_CODE, message: outOfScopeMessage(selection, scope) } };
      }
      return directory.select(selection);
    },
    resetConnected: (...args) => (typeof directory.resetConnected === "function" ? directory.resetConnected(...args) : undefined),
    dispose: (...args) => (typeof directory.dispose === "function" ? directory.dispose(...args) : undefined)
  };
  wrapped[WRAPPED] = true;
  return wrapped;
}

export function bindModelDirectoryFilter(directories, presetOfSession) {
  if (!directories || typeof directories.directoryFor !== "function") return () => {};
  if (directories[WRAPPED]) return () => {};
  const original = directories.directoryFor.bind(directories);
  directories.directoryFor = (sessionId) => wrapModelDirectory(
    original(sessionId),
    () => (typeof presetOfSession === "function" ? presetOfSession(sessionId) : undefined)
  );
  directories[WRAPPED] = true;
  return () => {
    try { directories.directoryFor = original; } catch {}
    try { delete directories[WRAPPED]; } catch {}
  };
}
