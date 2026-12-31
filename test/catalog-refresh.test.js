import test from "node:test";
import assert from "node:assert/strict";

import { bindPresetModelWatch } from "../src/dsh/preset.js";
import { ModelCatalog } from "../src/dsh/models.js";

test("entering an ACP preset requests a cached catalog refresh", () => {
  const calls = [];
  const catalog = {
    refresh: (opts) => { calls.push(opts); return Promise.resolve(); },
    onChange: () => () => {},
    snapshot: () => ({ currentId: "" })
  };
  const agent = { id: "s1", model: { current: () => undefined, select: () => {} } };
  const stop = bindPresetModelWatch(agent, "codebuddy", {
    catalogs: new Map([["codebuddy", catalog]]),
    watches: new Map(),
    config: {}
  });

  assert.deepEqual(calls, [{ force: false }]);
  stop();
});

test("ModelCatalog force refresh bypasses the stale window", async () => {
  let loads = 0;
  const catalog = new ModelCatalog({
    loader: async () => {
      loads += 1;
      return { models: [{ id: "m1", name: "M1" }], currentId: "m1" };
    }
  });

  await catalog.refresh();
  assert.equal(loads, 1);

  await catalog.refresh();
  assert.equal(loads, 1, "a fresh snapshot is not re-fetched without force");

  await catalog.refresh({ force: true });
  assert.equal(loads, 2);

  catalog.dispose();
});

test("a forced refresh that finds a new model notifies list listeners", async () => {
  let size = 1;
  const seen = [];
  const catalog = new ModelCatalog({
    loader: async () => ({
      models: Array.from({ length: size }, (_, i) => ({ id: `m${i}`, name: `M${i}` })),
      currentId: "m0"
    }),
    onListChange: (snap) => seen.push(snap.models.length)
  });

  await catalog.refresh({ force: true });
  assert.deepEqual(seen, [1]);

  size = 2;
  await catalog.refresh({ force: true });
  assert.deepEqual(seen, [1, 2]);

  catalog.dispose();
});

test("ModelCatalog deduplicates repeated failures and clears stale models on auth failure", async () => {
  let clearedKey = null;
  const listChanges = [];
  const catalog = new ModelCatalog({
    cacheKey: "qianwen",
    cache: {
      get: () => ({ models: [{ id: "hy4std", name: "Hy4" }], currentId: "hy4std", updatedAt: 1 }),
      save: () => {},
      clear: (k) => { clearedKey = k; }
    },
    loader: async () => {
      throw new Error("-32000: Authentication required: Use /auth to sign in");
    },
    onListChange: (snap) => listChanges.push({ count: snap.models.length, err: snap.error })
  });

  assert.equal(catalog.list().length, 1);
  await assert.rejects(() => catalog.refresh({ force: true }));
  assert.equal(catalog.list().length, 0);
  assert.equal(clearedKey, "qianwen");
  assert.equal(listChanges.length, 1);

  // Repeating the same failure must not emit another list change (prevents UI flicker loop).
  await assert.rejects(() => catalog.refresh({ force: true }));
  assert.equal(listChanges.length, 1);
  catalog.dispose();
});

test("bindPresetModelWatch selects cached model synchronously and updates when forced refresh replaces stale models", async () => {
  const listeners = new Set();
  let snap = { models: [{ id: "stale", name: "Stale" }], currentId: "stale" };
  let finishRefresh;
  const catalog = {
    refresh: () => new Promise((resolve) => { finishRefresh = resolve; }),
    onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    snapshot: () => snap
  };
  let current = { provider: "agy", model: "gemini-4-neon" };
  const selected = [];
  const agent = {
    id: "s1",
    model: {
      current: () => current,
      select: (sel) => { current = sel; selected.push(sel); }
    }
  };

  const stop = bindPresetModelWatch(agent, "kimi", {
    catalogs: new Map([["kimi", catalog]]),
    watches: new Map(),
    config: {}
  });

  // Immediately selects cached model on the same tick (no transient "请选择模型" flash).
  assert.deepEqual(selected, [{ provider: "kimi", model: "stale" }]);

  // Fresh catalog arrives with completely different models: stale model must be replaced.
  snap = { models: [{ id: "k2.8-preview", name: "K2.8 Preview" }], currentId: "k2.8-preview" };
  for (const fn of listeners) fn(snap);
  finishRefresh();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(selected, [
    { provider: "kimi", model: "stale" },
    { provider: "kimi", model: "k2.8-preview" }
  ]);
  stop();
});

test("explainUnknownModelError turns provider Unknown model ID into an actionable network/stale hint", async () => {
  const { explainUnknownModelError, isUnknownModelError } = await import("../src/dsh/models.js");
  const err = new Error("-32602: Unknown model ID: gemini-4-neon");
  assert.equal(isUnknownModelError(err), true);
  const plain = explainUnknownModelError(err, { label: "Antigravity", modelId: "gemini-4-neon" });
  assert.match(plain, /Antigravity 无法识别模型「gemini-4-neon」/);
  assert.match(plain, /Unknown model ID: gemini-4-neon/);
  assert.match(plain, /网络\/代理/);
  assert.match(plain, /刷新模型列表.*切换其他模型/);
  assert.equal(explainUnknownModelError(new Error("boom")), undefined);

  const withFailure = explainUnknownModelError(err, {
    label: "Antigravity",
    modelId: "gemini-4-neon",
    catalog: { failure: () => "Post loadCodeAssist: EOF" }
  });
  assert.match(withFailure, /最近一次模型目录刷新失败：Post loadCodeAssist: EOF/);
});

test("parseModelCatalog derives credit badges from bare multiplier descriptions", async () => {
  const { parseModelCatalog } = await import("../src/dsh/models.js");
  const parsed = parseModelCatalog({
    models: {
      availableModels: [
        { modelId: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash", description: "x0.11 credits" },
        { modelId: "deepseek-v4.1-flash-paid", name: "Deepseek-V4.1-Flash", description: "x0.11" },
        { modelId: "glm-5.3-flash", name: "GLM-5.3-Flash", description: "x0.08 credits" },
        { modelId: "glm-5.3-flash-paid", name: "GLM-5.3-Flash", description: "x0.08" },
        { modelId: "solo-paid", name: "Solo Paid", description: "x0.5" },
        { modelId: "zero-bare", name: "Zero Bare", description: "x0.00" },
        { modelId: "non-credit", name: "Fast", description: "x2 faster" },
        { modelId: "name-x1", name: "X1", description: "" },
        { modelId: "name-x2", name: "x2", description: "Reasoning model" }
      ],
      currentModelId: "deepseek-v4.1-flash"
    }
  });
  const byId = Object.fromEntries(parsed.models.map((m) => [m.id, m]));
  assert.deepEqual(byId["deepseek-v4.1-flash"].badge, { text: "x0.11", tone: "neutral" });
  assert.deepEqual(byId["deepseek-v4.1-flash-paid"].badge, { text: "x0.11", tone: "neutral" });
  assert.equal(byId["deepseek-v4.1-flash"].name, "DeepSeek-V4.1-Flash");
  assert.equal(byId["deepseek-v4.1-flash-paid"].name, "Deepseek-V4.1-Flash (paid)");
  assert.equal(byId["glm-5.3-flash"].name, "GLM-5.3-Flash");
  assert.equal(byId["glm-5.3-flash-paid"].name, "GLM-5.3-Flash (paid)");
  assert.equal(byId["solo-paid"].name, "Solo Paid");
  assert.deepEqual(byId["glm-5.3-flash-paid"].badge, { text: "x0.08", tone: "neutral" });
  assert.deepEqual(byId["zero-bare"].badge, { text: "x0.00", tone: "success" });
  assert.equal(byId["non-credit"].badge, undefined);
  assert.equal(byId["name-x1"].badge, undefined);
  assert.equal(byId["name-x2"].badge, undefined);
});
