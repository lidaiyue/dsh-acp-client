import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { apply } from "../src/index.js";
import { agentByPreset, BUILTIN_AGENTS, resolveLaunch } from "../src/dsh/agents.js";
import { buildUpdateTargets } from "../src/dsh/updater.js";
import {
  AGENT_PRESET_SETTINGS_NS,
  guardAcpCompaction,
  guardDefaultPresetResolution,
  pickFallbackPreset,
  reconcileDefaultPreset
} from "../src/dsh/preset.js";

function makeNotFoundError(id) {
  return Object.assign(new Error(`Unknown agent preset: ${id}`), { code: "agent-preset/not-found" });
}

test("built-in vendor presets resolve to their ACP CLI commands, npx fallbacks, cordis.patch.yml, client defaults, and updater targets", () => {
  const expected = {
    kimi: { bin: "kimi", args: ["acp"], npxArgs: ["-y", "@moonshot-ai/kimi-code", "acp"] },
    glm: { bin: "glm-acp-agent", args: [], npxArgs: ["-y", "glm-acp-agent"] },
    minimax: { bin: "mcode", args: ["acp"], npxArgs: ["-y", "-p", "@minimax-ai/code", "mcode", "acp"] },
    qianwen: { bin: "qwen", args: ["--acp"], npxArgs: ["-y", "@qwen-code/qwen-code", "--acp"] },
    doubao: { bin: "doubao", args: ["acp", "serve"], npxArgs: ["-y", "@bytedance/doubao-cli", "acp", "serve"] }
  };
  for (const [id, spec] of Object.entries(expected)) {
    const def = agentByPreset(id);
    assert.ok(def);
    assert.deepEqual(resolveLaunch(id, {}, { which: () => `/usr/local/bin/${spec.bin}` }), {
      command: `/usr/local/bin/${spec.bin}`,
      args: spec.args,
      env: undefined,
      agentId: id,
      loginName: def.name,
      source: "path"
    });
    assert.deepEqual(resolveLaunch(id, {}, { which: () => undefined }), {
      command: "npx",
      args: spec.npxArgs,
      env: undefined,
      agentId: id,
      loginName: def.name,
      source: "npx"
    });
  }
  assert.equal(BUILTIN_AGENTS.length, 10);

  // Every built-in agent must be registered in cordis.patch.yml, client defaults, and updater targets.
  const patchYml = readFileSync(new URL("../cordis.patch.yml", import.meta.url), "utf8");
  const clientJs = readFileSync(new URL("../src/client.js", import.meta.url), "utf8");
  const updaterAgentIds = new Set(buildUpdateTargets().map((t) => t.agentId).filter(Boolean));
  for (const agent of BUILTIN_AGENTS) {
    assert.match(patchYml, new RegExp(`id:\\s*preset-${agent.id}\\b`), `cordis.patch.yml missing preset-${agent.id}`);
    assert.match(patchYml, new RegExp(`\\n\\s+id:\\s*${agent.id}\\b`), `cordis.patch.yml missing config.id ${agent.id}`);
    assert.match(clientJs, new RegExp(`\\b${agent.id}:\\s*"${agent.id}"`), `src/client.js DEFAULT_ACP_PROVIDERS missing ${agent.id}`);
    assert.ok(updaterAgentIds.has(agent.id), `src/dsh/updater.js missing target for ${agent.id}`);
  }
  assert.doesNotMatch(patchYml, /经 ACP 接入/);
  assert.equal((patchYml.match(/^\s+description:\s*''$/gm) || []).length, BUILTIN_AGENTS.length);
  assert.throws(() => resolveLaunch("nonexistent-agent", {}, { which: () => "/bin/codebuddy" }), { code: "UNKNOWN_ACP_AGENT" });
});

function makeFakeRegistry({ presets, defaultId = "standard", selectedDefault } = {}) {
  const map = new Map(presets.map((p) => [p.id, { ...p }]));
  let selected = selectedDefault;
  return {
    config: { default: defaultId },
    get defaultId() { return selected ?? defaultId; },
    setSelected(id) { selected = id; },
    remove(id) { map.delete(id); },
    async list() { return [...map.values()]; },
    async resolve(id) {
      const wanted = id ?? (selected ?? defaultId);
      const row = map.get(wanted);
      if (!row) throw makeNotFoundError(wanted);
      return { id: wanted, ...(row.broken ? { broken: row.broken } : {}) };
    },
    async mount(_ctx, id) {
      const wanted = id ?? (selected ?? defaultId);
      const row = map.get(wanted);
      if (!row) throw makeNotFoundError(wanted);
      if (row.broken) throw Object.assign(new Error(row.broken), { code: "agent-preset/invalid" });
      return { id: wanted };
    }
  };
}

test("pickFallbackPreset prefers configured default, then non-ACP, then any healthy preset", () => {
  assert.equal(pickFallbackPreset([{ id: "agy" }, { id: "standard" }, { id: "ptc" }], "standard"), "standard");
  assert.equal(pickFallbackPreset([{ id: "agy" }, { id: "standard", broken: "boom" }, { id: "ptc" }], "standard"), "ptc");
  assert.equal(pickFallbackPreset([{ id: "agy" }, { id: "codebuddy" }], "standard"), "agy");
  assert.equal(pickFallbackPreset([{ id: "standard", broken: "boom" }], "standard"), undefined);
  assert.equal(pickFallbackPreset([], "standard"), undefined);
});

test("reconcileDefaultPreset unsets stale grok selectedDefault and resets ACP default model", async () => {
  const agentPresets = makeFakeRegistry({
    presets: [{ id: "standard" }, { id: "ptc" }, { id: "agy" }],
    defaultId: "standard",
    selectedDefault: "grok"
  });
  const mutations = [];
  const savedModels = [];
  const ctx = {
    agentPresets,
    loader: { async await() {} },
    settings: {
      async mutate(ns, ops) {
        mutations.push({ ns, ops });
        if (ns === AGENT_PRESET_SETTINGS_NS && ops.some((op) => op.op === "unset" && op.path[0] === "selectedDefault")) {
          agentPresets.setSelected(undefined);
        }
      }
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: "grok", model: "grok-4.7" }),
      async saveSelection(sel) { savedModels.push(sel); }
    },
    llm: {
      listProviders: () => [{ id: "grok" }, { id: "deepseek" }],
      async listModels(p) { return p === "deepseek" ? [{ id: "deepseek-chat" }] : [{ id: "grok-4.7" }]; }
    }
  };

  const res = await reconcileDefaultPreset(ctx);
  assert.equal(res.changed, true);
  assert.equal(res.from, "grok");
  assert.equal(res.to, "standard");
  assert.equal(agentPresets.defaultId, "standard");
  assert.deepEqual(mutations, [{ ns: AGENT_PRESET_SETTINGS_NS, ops: [{ op: "unset", path: ["selectedDefault"] }] }]);
  assert.deepEqual(savedModels, [{ provider: "deepseek", model: "deepseek-chat" }]);
});

test("reconcileDefaultPreset handles disabling ALL ACP presets and custom fallback when standard is disabled", async () => {
  const agentPresets = makeFakeRegistry({
    presets: [{ id: "ptc" }, { id: "minimal" }],
    defaultId: "standard",
    selectedDefault: "agy"
  });
  const updates = [];
  const ctx = {
    agentPresets,
    settings: {
      async update(ns, patch) {
        updates.push({ ns, patch });
        agentPresets.setSelected(patch.selectedDefault);
      }
    }
  };

  const res = await reconcileDefaultPreset(ctx);
  assert.equal(res.changed, true);
  assert.equal(res.to, "ptc");
  assert.deepEqual(updates, [{ ns: AGENT_PRESET_SETTINGS_NS, patch: { selectedDefault: "ptc" } }]);
});

test("reconcileDefaultPreset leaves healthy selectedDefault and empty rosters untouched", async () => {
  const healthy = makeFakeRegistry({
    presets: [{ id: "standard" }, { id: "grok" }],
    defaultId: "standard",
    selectedDefault: "grok"
  });
  let touched = 0;
  const ctx1 = {
    agentPresets: healthy,
    settings: { async update() { touched++; }, async mutate() { touched++; } }
  };
  assert.deepEqual(await reconcileDefaultPreset(ctx1), { changed: false });
  assert.equal(touched, 0);

  const empty = makeFakeRegistry({ presets: [], defaultId: "standard", selectedDefault: "grok" });
  const ctx2 = {
    agentPresets: empty,
    settings: { async update() { touched++; }, async mutate() { touched++; } }
  };
  assert.deepEqual(await reconcileDefaultPreset(ctx2), { changed: false });
  assert.equal(touched, 0);
});

test("guardDefaultPresetResolution falls back on default resolve/mount while preserving explicit preset errors", async () => {
  const agentPresets = makeFakeRegistry({
    presets: [{ id: "standard" }, { id: "ptc" }],
    defaultId: "standard",
    selectedDefault: "grok"
  });
  let fallbackCalls = 0;
  const stop = guardDefaultPresetResolution(agentPresets, {
    onFallback: () => { fallbackCalls += 1; }
  });

  // Creating a new session (id === undefined) must succeed via fallback instead of throwing!
  assert.deepEqual(await agentPresets.resolve(undefined), { id: "standard" });
  assert.deepEqual(await agentPresets.mount({}, undefined), { id: "standard" });
  assert.equal(fallbackCalls, 2);

  // Explicit request for removed preset still throws agent-preset/not-found.
  await assert.rejects(() => agentPresets.resolve("grok"), { code: "agent-preset/not-found" });
  await assert.rejects(() => agentPresets.mount({}, "grok"), { code: "agent-preset/not-found" });

  // Teardown restores original behavior.
  stop();
  await assert.rejects(() => agentPresets.resolve(undefined), { code: "agent-preset/not-found" });
});

test("apply() heals stale default preset on preset disable events and on plugin unload", async () => {
  const agentPresets = makeFakeRegistry({
    presets: [{ id: "standard" }, { id: "grok" }],
    defaultId: "standard",
    selectedDefault: "grok"
  });
  const listeners = new Map();
  const effects = [];
  const updates = [];
  const rootCtx = {
    agentPresets,
    settings: {
      async mutate(ns, ops) {
        updates.push({ kind: "mutate", ns, ops });
        agentPresets.setSelected(undefined);
      },
      async update(ns, patch) {
        updates.push({ kind: "update", ns, patch });
        agentPresets.setSelected(patch.selectedDefault);
      }
    },
    loader: { async await() {} },
    llm: {
      registerAdapter: () => () => {},
      listProviders: () => [{ id: "deepseek" }],
      async listModels() { return [{ id: "deepseek-chat" }]; }
    },
    webServer: { register: () => () => {} },
    agents: {},
    reflect: { provide() {} },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === "function") effects.push(dispose);
      return dispose;
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) || []) fn(...args);
    },
    inject(deps, fn) {
      fn(rootCtx);
    }
  };
  rootCtx.root = rootCtx;

  apply(rootCtx, { reloadGraceMs: 0 });
  await new Promise((r) => setTimeout(r, 20));
  // grok is still registered on boot -> must stay default.
  assert.equal(agentPresets.defaultId, "grok");
  assert.equal(updates.length, 0);

  // User disables preset-grok -> loader/partial-dispose fires.
  agentPresets.remove("grok");
  // Even BEFORE async reconcile finishes, resolve(undefined) succeeds!
  assert.deepEqual(await agentPresets.resolve(undefined), { id: "standard" });
  rootCtx.emit("loader/partial-dispose", { options: { id: "preset-grok" } });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(agentPresets.defaultId, "standard");
  assert.equal(updates.length, 1);

  for (const dispose of effects) dispose();
});

test("disabling the entire dsh-acp-client plugin still cleans up stale ACP selectedDefault", async () => {
  const agentPresets = makeFakeRegistry({
    presets: [{ id: "standard" }, { id: "grok" }],
    defaultId: "standard",
    selectedDefault: "grok"
  });
  const effects = [];
  const rootCtx = {
    agentPresets,
    settings: {
      async mutate(ns, ops) {
        if (ns === AGENT_PRESET_SETTINGS_NS && ops.some((op) => op.op === "unset")) {
          agentPresets.setSelected(undefined);
        }
      }
    },
    loader: { async await() {} },
    llm: { registerAdapter: () => () => {} },
    webServer: { register: () => () => {} },
    agents: {},
    reflect: { provide() {} },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === "function") effects.push(dispose);
      return dispose;
    },
    on: () => () => {},
    emit() {},
    inject(_deps, fn) { fn(rootCtx); }
  };
  rootCtx.root = rootCtx;

  apply(rootCtx, { reloadGraceMs: 0 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(agentPresets.defaultId, "grok");

  // Simulate disabling the entire plugin: presets unregister AND acp-client disposes.
  agentPresets.remove("grok");
  for (const dispose of effects) dispose();
  await new Promise((r) => setTimeout(r, 220));
  assert.equal(agentPresets.defaultId, "standard");
});


test("DSH 0.3 compaction guard skips ACP agents while preserving standard compaction", async () => {
  const calls = [];
  class FakeCompaction {
    async compactIfNeeded(agent) { calls.push(["if-needed", agent.id]); return { shadowedSeqs: [1] }; }
    async compactPressure(agent) { calls.push(["pressure", agent.id]); return { shadowedSeqs: [2] }; }
    async compactNow(agent) { calls.push(["now", agent.id]); return { shadowedSeqs: [3] }; }
  }
  const engine = new FakeCompaction();
  const agentPresets = {
    composedPreset(ctx) { return ctx.preset; },
    presetForSession() { return null; }
  };
  const ctx = { compaction: engine, agentPresets };
  const dispose = guardAcpCompaction(ctx, {});
  const acpAgent = { id: "acp-1", session: { header: { agentPreset: "codebuddy" } }, ctx: { preset: "codebuddy" } };
  const standardAgent = { id: "std-1", session: { header: { agentPreset: "standard" } }, ctx: { preset: "standard" } };

  assert.equal(await engine.compactIfNeeded(acpAgent, "pressure", new AbortController().signal), null);
  assert.equal(await engine.compactPressure(acpAgent, {}, new AbortController().signal, true), null);
  assert.equal(await engine.compactNow(acpAgent, new AbortController().signal), null);
  assert.deepEqual(calls, []);
  assert.deepEqual(await engine.compactIfNeeded(standardAgent, "pressure", new AbortController().signal), { shadowedSeqs: [1] });
  assert.deepEqual(await engine.compactPressure(standardAgent, {}, new AbortController().signal, true), { shadowedSeqs: [2] });
  assert.deepEqual(await engine.compactNow(standardAgent, new AbortController().signal), { shadowedSeqs: [3] });
  assert.deepEqual(calls, [["if-needed", "std-1"], ["pressure", "std-1"], ["now", "std-1"]]);

  dispose();
  assert.deepEqual(await engine.compactIfNeeded(acpAgent), { shadowedSeqs: [1] });
  assert.deepEqual(calls.at(-1), ["if-needed", "acp-1"]);
});

test("apply() listens to workspace/session-stop and immediately releases matching ACP sessions", () => {
  const listeners = new Map();
  const released = [];
  const runtimeKey = Symbol.for("dsh-acp-client.runtime.v1");
  const rootSym = Symbol.for("cordis.root");
  const fakeDirector = {
    updateConfig() {},
    release(id) { released.push(["director", id]); },
    dispose() {}
  };
  const fakeTurnRegistry = {
    turns: new Map(),
    get() { return undefined; },
    release(id) { released.push(["turn", id]); }
  };
  const fakeCommandStore = {
    record() {},
    releaseSession(id) { released.push(["cmd", id]); }
  };
  const builtinKey = BUILTIN_AGENTS.map((a) => a.id).join(",");
  const host = {
    [runtimeKey]: {
      director: fakeDirector,
      turnRegistry: fakeTurnRegistry,
      commandStore: fakeCommandStore,
      updater: null,
      boundAgents: new Map(),
      builtinKey,
      owners: 1,
      finalized: false,
      detachTimer: null,
      onFinalize: new Set()
    }
  };
  let cleanup;
  const ctx = {
    [rootSym]: host,
    logger: { info() {}, warn() {}, error() {} },
    effect(fn) { const res = fn(); if (typeof res === "function") cleanup = res; },
    emit() {},
    inject(deps, cb) {
      if (Array.isArray(deps) && deps.includes("agents")) {
        cb({
          agents: { list: () => [], get: () => undefined },
          effect(fn) { const res = fn(); if (typeof res === "function") cleanup = res; },
          on(event, listener) {
            listeners.set(event, listener);
            return () => { if (listeners.get(event) === listener) listeners.delete(event); };
          },
          get: () => undefined
        });
      }
    }
  };
  apply(ctx, {});
  const stopListener = listeners.get("workspace/session-stop");
  assert.equal(typeof stopListener, "function", "workspace/session-stop listener must be registered");
  stopListener({ sessionIds: ["s1", "s2"] });
  assert.deepEqual(released, [
    ["turn", "s1"], ["cmd", "s1"], ["director", "s1"],
    ["turn", "s2"], ["cmd", "s2"], ["director", "s2"]
  ]);
  released.length = 0;
  // v0.3 single-session fallback shape
  stopListener({ sessionId: "s3" });
  assert.deepEqual(released, [["turn", "s3"], ["cmd", "s3"], ["director", "s3"]]);
  if (typeof cleanup === "function") cleanup();
  assert.equal(listeners.has("workspace/session-stop"), false);
});
