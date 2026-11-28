import assert from "node:assert/strict";
import test from "node:test";

import {
  assertSelectionInScope,
  bindModelDirectoryFilter,
  directoryStateInScope,
  filterCatalogParts,
  filterSessionCatalog,
  guardAgentModelSelect,
  isAcpPreset,
  isSelectionInScope,
  ordinaryCatalogFromLlm,
  pickOrdinaryFromCtx,
  pickOrdinarySelection,
  pickSelectionInScope,
  scopeForPreset,
  wrapDirectoryStore,
  wrapModelDirectory
} from "../lib/catalog-scope.js";
import { apply } from "../lib/index.js";

const FULL_CATALOG = {
  groups: [
    { id: "deepseek-official", name: "DeepSeek", models: [{ id: "deepseek-flash", name: "Flash", reasoning: { defaultEffort: "high", efforts: [{ id: "high", name: "High" }] } }] },
    { id: "claude", name: "Claude", models: [{ id: "sonnet", name: "Sonnet" }] },
    { id: "codex", name: "Codex", models: [{ id: "gpt-5", name: "GPT-5" }] },
    { id: "codebuddy", name: "CodeBuddy", models: [{ id: "hy4std", name: "HY" }] }
  ],
  failures: [
    { id: "claude", name: "Claude", message: "catalog refresh failed" },
    { id: "zai", name: "ZAI", message: "unauthorized" }
  ]
};

test("Claude preset directory keeps only the claude group and its load failure", () => {
  const scoped = filterCatalogParts(FULL_CATALOG, scopeForPreset("claude"));
  assert.deepEqual(scoped.groups.map((group) => group.id), ["claude"]);
  assert.deepEqual(scoped.failures.map((failure) => failure.id), ["claude"]);
  assert.equal(scoped.groups[0].models[0].id, "sonnet");
});

test("a claude catalog failure is still visible when the group is missing", () => {
  const scoped = filterCatalogParts({
    groups: [{ id: "deepseek-official", name: "DeepSeek", models: [{ id: "flash", name: "Flash" }] }],
    failures: [{ id: "claude", name: "Claude", message: "ENOENT" }]
  }, scopeForPreset("claude"));
  assert.deepEqual(scoped.groups, []);
  assert.deepEqual(scoped.failures, [{ id: "claude", name: "Claude", message: "ENOENT" }]);
});

test("filterSessionCatalog keeps one ACP provider and drops the rest, including routable", () => {
  const catalog = {
    current: { provider: "agy", model: "gemini-4-neon" },
    routableProviders: ["deepseek-account", "zai", "workbuddy", "codebuddy", "agy"],
    groups: [
      { id: "deepseek-account", name: "DeepSeek Account", models: [{ id: "deepseek-v4-pro" }] },
      { id: "zai", name: "Z.ai (GLM)", models: [{ id: "glm-5.4" }] },
      { id: "workbuddy", name: "WorkBuddy", models: [{ id: "deepseek-v4-pro" }] },
      { id: "codebuddy", name: "CodeBuddy", models: [{ id: "hy4" }] },
      { id: "agy", name: "Antigravity", models: [{ id: "gemini-4-neon" }] }
    ],
    failures: [{ id: "claude", message: "missing" }, { id: "zai", message: "unauthorized" }]
  };
  const agy = filterSessionCatalog(catalog, "agy");
  assert.deepEqual(agy.groups.map((group) => group.id), ["agy"]);
  assert.deepEqual(agy.routableProviders, ["agy"]);
  assert.equal(agy.routable, true);
  assert.deepEqual(agy.failures, []);

  const standard = filterSessionCatalog(catalog, "standard");
  assert.deepEqual(standard.groups.map((group) => group.id), ["deepseek-account", "zai", "workbuddy"]);
  assert.deepEqual(standard.routableProviders, ["deepseek-account", "zai", "workbuddy"]);
  assert.equal(standard.routable, false);
  assert.deepEqual(standard.failures.map((failure) => failure.id), ["zai"]);

  const unset = filterSessionCatalog(catalog, null);
  assert.deepEqual(unset.groups.map((group) => group.id), standard.groups.map((group) => group.id));
});

test("standard and other official presets hide every ACP provider, including failures", () => {
  for (const preset of ["standard", "ptc", "minimal", undefined, ""]) {
    const scoped = filterCatalogParts(FULL_CATALOG, scopeForPreset(preset));
    assert.deepEqual(scoped.groups.map((group) => group.id), ["deepseek-official"]);
    assert.deepEqual(scoped.failures.map((failure) => failure.id), ["zai"]);
  }
});

test("isSelectionInScope rejects a model outside the current preset", () => {
  assert.equal(isSelectionInScope({ provider: "claude", model: "sonnet" }, scopeForPreset("claude")), true);
  assert.equal(isSelectionInScope({ provider: "deepseek-official", model: "flash" }, scopeForPreset("claude")), false);
  assert.equal(isSelectionInScope({ provider: "claude", model: "sonnet" }, scopeForPreset("standard")), false);
  assert.equal(isSelectionInScope({ provider: "deepseek-official", model: "flash" }, scopeForPreset("standard")), true);
  assert.throws(
    () => assertSelectionInScope({ provider: "codex", model: "gpt-5" }, "claude"),
    (err) => err && err.code === "session/model-unavailable"
  );
});

test("directoryStateInScope recomputes routable against the filtered groups", () => {
  const state = directoryStateInScope({
    status: "ready",
    current: { provider: "deepseek-official", model: "deepseek-flash" },
    routable: true,
    ...FULL_CATALOG
  }, scopeForPreset("claude"));
  assert.deepEqual(state.groups.map((group) => group.id), ["claude"]);
  assert.equal(state.routable, false);
});

test("pickOrdinarySelection prefers a non-ACP default, otherwise the first ordinary model", () => {
  const groups = FULL_CATALOG.groups;
  assert.deepEqual(
    pickOrdinarySelection({
      defaultSelection: { provider: "deepseek-official", model: "deepseek-flash", reasoningEffort: "high" },
      groups
    }),
    { provider: "deepseek-official", model: "deepseek-flash", reasoningEffort: "high" }
  );
  assert.deepEqual(
    pickOrdinarySelection({
      defaultSelection: { provider: "claude", model: "sonnet" },
      groups
    }),
    { provider: "deepseek-official", model: "deepseek-flash", reasoningEffort: "high" }
  );
  assert.equal(pickOrdinarySelection({ defaultSelection: { provider: "claude", model: "sonnet" }, groups: [] }), undefined);
});

test("ordinaryCatalogFromLlm skips ACP providers and does not need buildModelCatalog", async () => {
  const listed = [];
  const llm = {
    listProviders() {
      return [
        { id: "deepseek-official", name: "DeepSeek" },
        { id: "claude", name: "Claude" },
        { id: "zai", name: "ZAI" }
      ];
    },
    async listModels(id) {
      listed.push(id);
      if (id === "deepseek-official") return [{ id: "flash", name: "Flash", reasoning: { defaultEffort: "high" } }];
      if (id === "claude") return [{ id: "sonnet", name: "Sonnet" }];
      if (id === "zai") return [{ id: "glm", name: "GLM" }];
      return [];
    }
  };
  const catalog = await ordinaryCatalogFromLlm(llm, { provider: "claude", model: "sonnet" });
  assert.deepEqual(listed, ["deepseek-official", "zai"]);
  assert.deepEqual(catalog.groups.map((group) => group.id), ["deepseek-official", "zai"]);
  const picked = await pickOrdinaryFromCtx({ llm, agentDefaultModel: { currentSelection: () => ({ provider: "claude", model: "sonnet" }) } });
  assert.deepEqual(picked, { provider: "deepseek-official", model: "flash", reasoningEffort: "high" });
});

test("pickOrdinaryFromCtx fast-paths a valid ordinary default without listing all providers", async () => {
  let listCalls = 0;
  let resolveCalls = 0;
  const llm = {
    listProviders() { throw new Error("should not list providers"); },
    async listModels() { listCalls += 1; return []; },
    async resolveModelInfo(provider, model) {
      resolveCalls += 1;
      assert.equal(provider, "deepseek-official");
      assert.equal(model, "deepseek-chat");
      return { reasoning: { defaultEffort: "medium" } };
    }
  };
  const withEffort = await pickOrdinaryFromCtx({
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: "deepseek-official", model: "deepseek-chat", reasoningEffort: "high" }) }
  });
  assert.deepEqual(withEffort, { provider: "deepseek-official", model: "deepseek-chat", reasoningEffort: "high" });
  assert.equal(listCalls, 0);
  assert.equal(resolveCalls, 0);

  const withoutEffort = await pickOrdinaryFromCtx({
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: "deepseek-official", model: "deepseek-chat" }) }
  });
  assert.deepEqual(withoutEffort, { provider: "deepseek-official", model: "deepseek-chat", reasoningEffort: "medium" });
  assert.equal(listCalls, 0);
  assert.equal(resolveCalls, 1);
});

test("wrapModelDirectory filters load results and rejects an out-of-scope select", async () => {
  let selected;
  const directory = {
    store: {
      getSnapshot() {
        return { status: "ready", current: { provider: "claude", model: "sonnet" }, routable: true, ...FULL_CATALOG };
      },
      subscribe() { return () => {}; }
    },
    async load() { return { status: "ready", current: { provider: "claude", model: "sonnet" }, routable: true, ...FULL_CATALOG }; },
    async select(selection) { selected = selection; return { ok: true, value: undefined }; }
  };
  const wrapped = wrapModelDirectory(directory, () => "standard");
  const loaded = await wrapped.load();
  assert.deepEqual(loaded.groups.map((group) => group.id), ["deepseek-official"]);
  const rejected = await wrapped.select({ provider: "claude", model: "sonnet" });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, "session/model-unavailable");
  assert.equal(selected, undefined);
  const allowed = await wrapModelDirectory(directory, () => "claude").select({ provider: "claude", model: "sonnet" });
  assert.equal(allowed.ok, true);
  assert.deepEqual(selected, { provider: "claude", model: "sonnet" });
});

test("bindModelDirectoryFilter scopes directoryFor to the session preset", async () => {
  const inner = {
    store: { getSnapshot() { return { status: "ready", current: null, ...FULL_CATALOG }; }, subscribe() { return () => {}; } },
    async load() { return { status: "ready", current: null, ...FULL_CATALOG }; },
    async select() { return { ok: true, value: undefined }; }
  };
  const directories = { directoryFor() { return inner; } };
  const presets = { "s-claude": "claude", "s-standard": "standard" };
  const stop = bindModelDirectoryFilter(directories, (sessionId) => presets[sessionId]);
  const claude = await directories.directoryFor("s-claude").load();
  const standard = await directories.directoryFor("s-standard").load();
  assert.deepEqual(claude.groups.map((group) => group.id), ["claude"]);
  assert.deepEqual(standard.groups.map((group) => group.id), ["deepseek-official"]);
  stop();
});

test("guardAgentModelSelect rejects an out-of-scope select and allows an in-scope one", () => {
  const selections = [];
  const agent = {
    model: {
      current() { return { provider: "claude", model: "sonnet" }; },
      select(value) { selections.push(value); }
    }
  };
  let preset = "claude";
  guardAgentModelSelect(agent, () => preset);
  agent.model.select({ provider: "claude", model: "opus" });
  assert.deepEqual(selections, [{ provider: "claude", model: "opus" }]);
  assert.throws(
    () => agent.model.select({ provider: "deepseek-official", model: "flash" }),
    (err) => err && err.code === "session/model-unavailable"
  );
  preset = "standard";
  assert.throws(
    () => agent.model.select({ provider: "claude", model: "opus" }),
    (err) => err && err.code === "session/model-unavailable"
  );
  agent.model.select({ provider: "deepseek-official", model: "flash" });
  assert.deepEqual(selections, [
    { provider: "claude", model: "opus" },
    { provider: "deepseek-official", model: "flash" }
  ]);
});


test("wrapDirectoryStore getSnapshot is referentially stable until the source or preset changes", () => {
  let snapshot = { status: "ready", current: { provider: "claude", model: "sonnet" }, routable: true, ...FULL_CATALOG };
  let preset = "claude";
  const storeListeners = [];
  const presetListeners = [];
  const store = {
    getSnapshot() { return snapshot; },
    subscribe(fn) {
      storeListeners.push(fn);
      return () => {
        const index = storeListeners.indexOf(fn);
        if (index >= 0) storeListeners.splice(index, 1);
      };
    }
  };
  const wrapped = wrapDirectoryStore(
    store,
    () => preset,
    (fn) => {
      presetListeners.push(fn);
      return () => {
        const index = presetListeners.indexOf(fn);
        if (index >= 0) presetListeners.splice(index, 1);
      };
    }
  );

  const first = wrapped.getSnapshot();
  const second = wrapped.getSnapshot();
  assert.equal(second, first);
  assert.deepEqual(first.groups.map((group) => group.id), ["claude"]);

  const notices = [];
  const stop = wrapped.subscribe(() => notices.push("update"));

  snapshot = { status: "ready", current: { provider: "claude", model: "sonnet" }, routable: true, ...FULL_CATALOG };
  for (const listener of storeListeners.slice()) listener();
  const afterSource = wrapped.getSnapshot();
  assert.notEqual(afterSource, first);
  assert.equal(wrapped.getSnapshot(), afterSource);
  assert.deepEqual(notices, ["update"]);
  assert.deepEqual(afterSource.groups.map((group) => group.id), ["claude"]);

  preset = "standard";
  for (const listener of presetListeners.slice()) listener();
  const afterPreset = wrapped.getSnapshot();
  assert.notEqual(afterPreset, afterSource);
  assert.equal(wrapped.getSnapshot(), afterPreset);
  assert.deepEqual(afterPreset.groups.map((group) => group.id), ["deepseek-official"]);
  assert.deepEqual(notices, ["update", "update"]);

  stop();
});

test("wrapModelDirectory store getSnapshot stays referentially stable while unused", () => {
  const snapshot = { status: "ready", current: null, routable: false, ...FULL_CATALOG };
  const directory = {
    store: {
      getSnapshot() { return snapshot; },
      subscribe() { return () => {}; }
    },
    async load() { return snapshot; },
    async select() { return { ok: true, value: undefined }; }
  };
  const wrapped = wrapModelDirectory(directory, () => "standard");
  const first = wrapped.store.getSnapshot();
  assert.equal(wrapped.store.getSnapshot(), first);
  assert.deepEqual(first.groups.map((group) => group.id), ["deepseek-official"]);
});

test("pickSelectionInScope prefers the requested model and falls back to the first model with defaultEffort", () => {
  const groups = [
    {
      id: "agy",
      name: "Antigravity",
      models: [
        { id: "gemini-3-flash", name: "Flash", reasoning: { defaultEffort: "low" } },
        { id: "gemini-4-neon", name: "Neon", reasoning: { defaultEffort: "high" } }
      ]
    }
  ];
  assert.deepEqual(
    pickSelectionInScope(groups, "gemini-4-neon"),
    { provider: "agy", model: "gemini-4-neon", reasoningEffort: "high" }
  );
  assert.deepEqual(
    pickSelectionInScope(groups, "missing-model"),
    { provider: "agy", model: "gemini-3-flash", reasoningEffort: "low" }
  );
  assert.equal(pickSelectionInScope([], "gemini-4-neon"), null);
});

test("apply publishes acpModelScope via ctx.reflect.provide", () => {
  const provided = new Map();
  const disposers = [];
  const fakeCtx = {
    reflect: {
      provide(name, value) {
        provided.set(name, value);
      }
    },
    effect(fn) {
      const stop = fn();
      if (typeof stop === "function") disposers.push(stop);
    },
    inject() {},
    emit() {}
  };
  apply(fakeCtx, {});
  try {
    const api = provided.get("acpModelScope");
    assert.ok(api, "expected acpModelScope to be provided");
    assert.equal(api.scopeForPreset, scopeForPreset);
    assert.equal(api.filterSessionCatalog, filterSessionCatalog);
    assert.equal(api.isAcpPreset, isAcpPreset);
    assert.equal(api.pickSelectionInScope, pickSelectionInScope);
    assert.equal(typeof api.preferredModelForPreset, "function");
  } finally {
    for (const stop of disposers) stop();
  }
});
