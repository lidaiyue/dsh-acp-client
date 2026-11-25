import { CODEBUDDY_ID, agentById, agentByPreset, listAgents } from "./agents.js";
import { isAcpPreset, isAcpProvider } from "./catalog-scope.js";

export const PRESET_ID = "codebuddy";
export const PROVIDER = "codebuddy";
export const MODEL_NAME = "CodeBuddy";
export const MODEL_DESCRIPTION = "通过官方 ACP 调用本机 CodeBuddy 编程智能体";
export const PRESET_DESCRIPTION = "通过官方 ACP 协议调用本机已登录的 CodeBuddy 编程智能体（codebuddy --acp）。使用它自己的工具与权限确认，而不是 DSH 的工具。";

/** Legacy dummy model id from earlier builds. It is no longer advertised. */
export const DUMMY_MODEL = "codebuddy";

export { agentById, agentByPreset, listAgents };

function asPresetId(value) {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function serviceOfPresets(agent, agentPresets) {
  if (agentPresets && typeof agentPresets === "object") return agentPresets;
  const ctx = agent && agent.ctx;
  if (!ctx || typeof ctx !== "object") return undefined;
  if (typeof ctx.get === "function") {
    try {
      const got = ctx.get("agentPresets");
      if (got && typeof got === "object") return got;
    } catch {}
  }
  try {
    const got = ctx.agentPresets;
    if (got && typeof got === "object") return got;
  } catch {}
  return undefined;
}

/**
 * Live preset for an Agent. Prefer the official live binding, then the
 * session projection (which records blank-session switches). The session
 * header is only a last resort: it is written once at creation and is not
 * updated by `agent-preset/selected`.
 */
export function presetOf(agent, agentPresets) {
  const service = serviceOfPresets(agent, agentPresets);
  if (service && typeof service.composedPreset === "function" && agent && agent.ctx) {
    try {
      const composed = asPresetId(service.composedPreset(agent.ctx));
      if (composed) return composed;
    } catch {}
  }
  if (service && typeof service.presetForSession === "function" && agent && agent.session) {
    try {
      const recorded = asPresetId(service.presetForSession(agent.session));
      if (recorded) return recorded;
    } catch {}
  }
  const fromHeader = agent && agent.session && agent.session.header
    ? agent.session.header.agentPreset
    : undefined;
  return asPresetId(fromHeader);
}

function selectionOf(current) {
  if (current === undefined || current === null || typeof current !== "object") return undefined;
  const provider = typeof current.provider === "string" ? current.provider : "";
  const model = typeof current.model === "string" ? current.model : "";
  if (provider === "" && model === "") return undefined;
  return { provider, model };
}

function dummyIdFor(provider) {
  return provider === CODEBUDDY_ID ? DUMMY_MODEL : "";
}

/** A real model the user (or a previous auto-select) already picked for this provider. */
export function hasAcpSelection(current, provider) {
  const selection = selectionOf(current);
  if (!selection) return false;
  const dummy = dummyIdFor(provider);
  return selection.provider === provider && selection.model !== "" && selection.model !== dummy;
}

/** A real CodeBuddy model the user (or a previous auto-select) already picked. */
export function hasCodeBuddySelection(current) {
  return hasAcpSelection(current, PROVIDER);
}

/**
 * Whether to auto-select an ACP catalog model.
 * `source` is accepted for existing call sites but no longer gates selection:
 * a blank-session `agent-preset/selected` (and resume of a session still on a
 * non-ACP model) must also switch.
 */
export function shouldSelectAcpModel(source, presetId, current, provider) {
  void source;
  const agent = agentByPreset(presetId);
  if (!agent) return false;
  const expected = typeof provider === "string" && provider !== "" ? provider : agent.provider;
  if (agent.provider !== expected) return false;
  if (presetId !== agent.id) return false;
  if (hasAcpSelection(current, agent.provider)) return false;
  return true;
}

export function shouldSelectCodeBuddy(source, presetId, current) {
  return shouldSelectAcpModel(source, presetId, current, PROVIDER);
}

export function catalogSnapshot(catalog) {
  if (catalog === undefined || catalog === null) return { models: [], currentId: "" };
  if (typeof catalog.snapshot === "function") return catalog.snapshot();
  const models = Array.isArray(catalog.models) ? catalog.models : [];
  const currentId = typeof catalog.currentId === "string" ? catalog.currentId : "";
  return { models, currentId };
}

export function selectAcpModel(agent, source, presetId, catalog) {
  if (agent === undefined || agent === null || agent.model === undefined) return false;
  const def = agentByPreset(presetId);
  if (!def) return false;
  const current = typeof agent.model.current === "function" ? agent.model.current() : undefined;
  if (!shouldSelectAcpModel(source, presetId, current, def.provider)) return false;
  const snapshot = catalogSnapshot(catalog);
  const model = typeof snapshot.currentId === "string" ? snapshot.currentId.trim() : "";
  if (model === "" || model === dummyIdFor(def.provider)) return false;
  agent.model.select({ provider: def.provider, model });
  return true;
}

export function selectCodeBuddyModel(agent, source, presetId, catalog) {
  return selectAcpModel(agent, source, presetId, catalog);
}

/**
 * Run `fn` on a later macrotask; returns a function that cancels the pending run.
 *
 * The Session refuses a nested append while it is still publishing an event
 * ("session append cannot reenter while another append is being published"),
 * and that error is swallowed with the event. A selection made synchronously
 * inside the `agent-preset/selected` or `agent/created` dispatch is therefore
 * lost, so `agent.model.select` must run after the dispatch returns.
 */
export function deferModelSelect(fn) {
  let handle = setImmediate(() => {
    handle = undefined;
    try { fn(); } catch {}
  });
  return () => {
    if (handle === undefined) return;
    const pending = handle;
    handle = undefined;
    clearImmediate(pending);
  };
}

/**
 * Auto-select the catalog's current model. If the catalog has not arrived yet,
 * select once it does, unless the user already picked a model for this preset.
 * The selection itself always runs on a later macrotask (see deferModelSelect),
 * and an empty or stale catalog is refreshed right away so the selection does
 * not depend on someone opening the model picker.
 */
export function watchAcpSelection(agent, source, presetId, catalog) {
  const def = agentByPreset(presetId);
  if (!def || !agent || agent.model === undefined) return () => {};
  const current = typeof agent.model.current === "function" ? agent.model.current() : undefined;
  if (!shouldSelectAcpModel(source, presetId, current, def.provider)) return () => {};

  let stopped = false;
  let cancelRun;
  let stopCatalog;
  const teardown = () => {
    stopped = true;
    if (typeof stopCatalog === "function") {
      try { stopCatalog(); } catch {}
    }
    stopCatalog = undefined;
    if (typeof cancelRun === "function") cancelRun();
    cancelRun = undefined;
  };
  const schedule = () => {
    if (stopped || cancelRun !== undefined) return;
    cancelRun = deferModelSelect(() => {
      cancelRun = undefined;
      if (stopped) return;
      if (selectAcpModel(agent, source, presetId, catalog)) teardown();
    });
  };

  if (catalog && typeof catalog.onChange === "function") {
    stopCatalog = catalog.onChange(schedule);
  }
  if (catalog && typeof catalog.scheduleRefresh === "function") {
    try { catalog.scheduleRefresh(); } catch {}
  }
  schedule();
  return teardown;
}

export function watchCodeBuddySelection(agent, source, presetId, catalog) {
  return watchAcpSelection(agent, source, presetId, catalog);
}

/**
 * Start or refresh auto-select for one Agent, replacing any previous watch
 * keyed by `agent.id`.
 */
export function bindAcpModelWatch(agent, source, presetId, catalog, watches) {
  const id = agent && agent.id;
  if (watches && id !== undefined) {
    const previous = watches.get(id);
    if (typeof previous === "function") {
      try { previous(); } catch {}
    }
  }
  const stop = watchAcpSelection(agent, source, presetId, catalog);
  if (watches && id !== undefined) watches.set(id, stop);
  return stop;
}

/**
 * Whether to auto-select an ordinary (non-ACP) LLM: the live preset is not an
 * ACP agent, and the session is still parked on an ACP provider.
 */
export function shouldSelectStandardModel(presetId, current) {
  if (isAcpPreset(presetId)) return false;
  if (!current || typeof current !== "object") return false;
  const provider = typeof current.provider === "string" ? current.provider : "";
  return provider !== "" && isAcpProvider(provider);
}

export function selectStandardModel(agent, source, presetId, selection) {
  void source;
  if (agent === undefined || agent === null || agent.model === undefined) return false;
  const current = typeof agent.model.current === "function" ? agent.model.current() : undefined;
  if (!shouldSelectStandardModel(presetId, current)) return false;
  if (!selection || typeof selection !== "object") return false;
  const provider = typeof selection.provider === "string" ? selection.provider : "";
  const model = typeof selection.model === "string" ? selection.model.trim() : "";
  if (provider === "" || model === "" || isAcpProvider(provider)) return false;
  const next = { provider, model };
  if (typeof selection.reasoningEffort === "string" && selection.reasoningEffort !== "") {
    next.reasoningEffort = selection.reasoningEffort;
  }
  agent.model.select(next);
  return true;
}

/**
 * Auto-select an ordinary LLM when leaving an ACP preset. `picker` may return
 * a selection or a Promise; a missing picker is a no-op. Like the ACP path,
 * the selection runs on a later macrotask so it never re-enters the Session
 * dispatch that reported the preset change.
 */
export function watchStandardSelection(agent, source, presetId, picker) {
  const current = agent && agent.model && typeof agent.model.current === "function"
    ? agent.model.current()
    : undefined;
  if (!shouldSelectStandardModel(presetId, current)) return () => {};
  if (typeof picker !== "function") return () => {};
  let cancelled = false;
  let cancelRun;
  const stop = () => {
    cancelled = true;
    if (typeof cancelRun === "function") cancelRun();
    cancelRun = undefined;
  };
  const apply = (selection) => {
    if (cancelled || cancelRun !== undefined) return;
    cancelRun = deferModelSelect(() => {
      cancelRun = undefined;
      if (!cancelled) selectStandardModel(agent, source, presetId, selection);
    });
  };
  try {
    const result = picker();
    if (result && typeof result.then === "function") {
      result.then(apply).catch(() => {});
    } else {
      apply(result);
    }
  } catch {
    return () => {};
  }
  return stop;
}

export function bindStandardModelWatch(agent, source, presetId, picker, watches) {
  const id = agent && agent.id;
  if (watches && id !== undefined) {
    const previous = watches.get(id);
    if (typeof previous === "function") {
      try { previous(); } catch {}
    }
  }
  const stop = watchStandardSelection(agent, source, presetId, picker);
  if (watches && id !== undefined) watches.set(id, stop);
  return stop;
}

/**
 * Bind the auto-select path that matches the live preset: ACP catalog current
 * model, or an ordinary LLM when switching away from an ACP provider.
 */
export function bindPresetModelWatch(agent, source, presetId, deps = {}) {
  if (isAcpPreset(presetId)) {
    const catalogs = deps.catalogs;
    const catalog = typeof presetId === "string" && catalogs && typeof catalogs.get === "function"
      ? catalogs.get(presetId)
      : undefined;
    return bindAcpModelWatch(agent, source, presetId, catalog, deps.watches);
  }
  return bindStandardModelWatch(agent, source, presetId, deps.ordinaryPicker, deps.watches);
}

/**
 * Official `agent-preset/selected` hook (`sessionId`, committed preset id).
 * Auto-selects the catalog current model when the preset is an ACP agent and
 * the live model is not already a real model for that provider. Switching to
 * standard (or another official preset) auto-selects an ordinary LLM when the
 * session is still on an ACP provider.
 */
export function onAgentPresetSelected(sessionId, agentPreset, deps = {}) {
  const agents = deps.agents;
  if (!agents || typeof agents.get !== "function") return () => {};
  const agent = agents.get(sessionId);
  if (!agent) return () => {};
  const preset = asPresetId(agentPreset) || presetOf(agent, deps.agentPresets);
  return bindPresetModelWatch(agent, "preset", preset, deps);
}

export function workspaceOf(agent) {
  const cwd = agent && agent.session && agent.session.header ? agent.session.header.cwd : undefined;
  return typeof cwd === "string" && cwd.trim() !== "" ? cwd.trim() : "";
}
