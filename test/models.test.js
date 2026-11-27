import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { CodeBuddyAdapter } from "../lib/adapter.js";
import { AcpDirector } from "../lib/director.js";
import { formatCatalogFailure, logCatalogFailure } from "../lib/catalog-failure.js";
import { ModelCatalog, catalogFromUpdate, createCatalogCacheStore, creditBadgeFromText, isThoughtConfigOption, parseModeConfig, parseModelCatalog, parseThoughtLevel } from "../lib/models.js";
import {
  DUMMY_MODEL,
  PRESET_ID,
  PROVIDER,
  selectCodeBuddyModel,
  shouldSelectCodeBuddy,
  watchCodeBuddySelection
} from "../lib/preset.js";
import { CATALOG_FIXTURE, CATALOG_MODELS, CURRENT_MODEL_ID, THOUGHT_LEVEL_IDS } from "./catalog-fixture.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, "fake-agent.mjs");

function fakeConfig(env = {}) {
  return {
    command: process.execPath,
    args: [FAKE],
    env
  };
}

async function withWorkspace(fn) {
  const dir = await mkdtemp(join(tmpdir(), "dsh-acp-models-"));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test("parseModelCatalog prefers configOptions over legacy models", () => {
  const parsed = parseModelCatalog({
    models: {
      currentModelId: "legacy-current",
      availableModels: [{ modelId: "legacy-only", name: "Legacy Only" }]
    },
    configOptions: [
      {
        id: "model",
        category: "model",
        type: "select",
        currentValue: "preferred-current",
        options: [
          { value: "preferred-current", name: "Preferred Current" },
          { value: "also-preferred", name: "Also Preferred", description: "credits text" }
        ]
      }
    ]
  });
  assert.equal(parsed.currentId, "preferred-current");
  assert.deepEqual(parsed.models.map((model) => model.id), ["preferred-current", "also-preferred"]);
  assert.equal(parsed.models[1].description, "credits text");
  assert.equal(parsed.models.some((model) => model.id === "legacy-only"), false);
});

test("parseModelCatalog falls back to models.availableModels", () => {
  const parsed = parseModelCatalog({
    models: {
      currentModelId: "glm-5.3",
      availableModels: [
        { modelId: "glm-5.3", name: "GLM-5.3", description: "GLM-5.3" },
        { modelId: "custom-from-agent", name: "Custom From Agent" }
      ]
    }
  });
  assert.equal(parsed.currentId, "glm-5.3");
  assert.equal(parsed.models[1].id, "custom-from-agent");
  assert.equal(parsed.models[1].name, "Custom From Agent");
});

test("parseModelCatalog keeps distinct ids that share a display name and is not a hardcoded list", () => {
  const parsed = parseModelCatalog(CATALOG_FIXTURE);
  assert.equal(parsed.currentId, CURRENT_MODEL_ID);
  const flash = parsed.models.filter((model) => model.name === "Hy4 flash");
  assert.deepEqual(flash.map((model) => model.id), ["hy4flash-free", "hy4flash"]);
  assert.ok(parsed.models.some((model) => model.id === "hy4std" && model.name === "Hy4"));
  assert.ok(parsed.models.some((model) => model.id === "deepseek-v4.1-flash" && model.name === "DeepSeek-V4.1-Flash"));
  assert.equal(parsed.models.length, CATALOG_MODELS.length);

  const extra = parseModelCatalog({
    configOptions: [{
      id: "model",
      currentValue: "brand-new-id",
      options: [{ value: "brand-new-id", name: "Brand New Model" }]
    }]
  });
  assert.equal(extra.currentId, "brand-new-id");
  assert.equal(extra.models[0].name, "Brand New Model");
});

test("catalogFromUpdate reads config_option_update current values", () => {
  const parsed = catalogFromUpdate({
    sessionUpdate: "config_option_update",
    configId: "model",
    currentValue: "hy4std"
  });
  assert.equal(parsed.currentId, "hy4std");
  assert.deepEqual(parsed.models, []);
});

test("listModels exposes official catalog ids and never the dummy codebuddy row", async () => {
  const catalog = new ModelCatalog();
  catalog.apply(parseModelCatalog(CATALOG_FIXTURE));
  const adapter = new CodeBuddyAdapter({ catalog });
  const models = await adapter.listModels(PROVIDER);
  assert.equal(models.some((model) => model.id === DUMMY_MODEL), false);
  assert.equal(models.every((model) => model.provider === PROVIDER), true);
  assert.ok(models.some((model) => model.id === "hy4std" && model.name === "Hy4"));
  assert.ok(models.some((model) => model.id === "hy4flash-free" && model.name === "Hy4 flash"));
  assert.ok(models.some((model) => model.id === "hy4flash" && model.name === "Hy4 flash"));
  assert.ok(models.some((model) => model.id === "kimi-k3.1-pro" && model.name === "Kimi-K3.1-Pro"));
  assert.equal(models.length, CATALOG_MODELS.length);
});

test("listModels returns the last successful list (or empty) and does not spawn on each call", async () => {
  const empty = new CodeBuddyAdapter({ catalog: new ModelCatalog() });
  assert.deepEqual(await empty.listModels(PROVIDER), []);

  await withWorkspace(async (dir) => {
    const trace = join(dir, "trace.jsonl");
    const director = new AcpDirector(fakeConfig({ FAKE_ACP_TRACE: trace }));
    const catalog = new ModelCatalog({
      cwd: dir,
      loader: (cwd) => director.fetchCatalog(cwd)
    });
    const adapter = new CodeBuddyAdapter({ director, catalog });
    try {
      await catalog.refresh({ force: true });
      const first = await adapter.listModels(PROVIDER);
      const second = await adapter.listModels(PROVIDER);
      assert.ok(first.some((model) => model.id === "hy4std"));
      assert.equal(first.length, second.length);
      const methods = (await readFile(trace, "utf8")).trim().split("\n")
        .map((line) => JSON.parse(line))
        .filter((row) => row.type === "request")
        .map((row) => row.method);
      assert.deepEqual(methods, ["initialize", "session/new"]);
      assert.equal(director.hosts.size, 0);
    } finally {
      catalog.dispose();
      director.dispose();
    }
  });
});

test("resolveModel uses catalog names and still accepts unknown well-formed ids", async () => {
  const catalog = new ModelCatalog();
  catalog.apply(parseModelCatalog(CATALOG_FIXTURE));
  const adapter = new CodeBuddyAdapter({ catalog });
  const known = await adapter.resolveModel(PROVIDER, "glm-5.3");
  assert.equal(known.id, "glm-5.3");
  assert.equal(known.name, "GLM-5.3");
  const saved = await adapter.resolveModel(PROVIDER, "saved-custom-id");
  assert.equal(saved.id, "saved-custom-id");
  assert.equal(saved.name, "saved-custom-id");
  assert.equal(await adapter.resolveModel(PROVIDER, ""), undefined);
  assert.equal(await adapter.resolveModel(PROVIDER, "not a valid id"), undefined);
});

test("creditBadgeFromText compact official credit wording and omits unknown text", () => {
  assert.deepEqual(creditBadgeFromText("Hy4 · x3.31 credits"), { text: "x3.31", tone: "neutral" });
  assert.deepEqual(creditBadgeFromText("Hy4 flash · x0.00 credits"), { text: "x0.00", tone: "success" });
  assert.deepEqual(creditBadgeFromText("Space-Bunny · 免费"), { text: "免费", tone: "success" });
  assert.deepEqual(creditBadgeFromText("GLM-5.3 · 0.79 积分"), { text: "0.79 积分", tone: "neutral" });
  assert.deepEqual(creditBadgeFromText("MiniMax-M3 (free)"), { text: "free", tone: "success" });
  assert.equal(creditBadgeFromText("MiniMax-M3"), undefined);
  assert.equal(creditBadgeFromText("credits text"), undefined);
});

test("listModels sets a short badge after the official name and keeps the name clean", async () => {
  const catalog = new ModelCatalog();
  catalog.apply(parseModelCatalog(CATALOG_FIXTURE));
  const adapter = new CodeBuddyAdapter({ catalog });
  const models = await adapter.listModels(PROVIDER);
  const byId = Object.fromEntries(models.map((model) => [model.id, model]));
  assert.equal(byId.hy4std.name, "Hy4");
  assert.deepEqual(byId.hy4std.badge, { text: "x3.31", tone: "neutral" });
  assert.match(byId.hy4std.description, /x3\.31 credits/);
  assert.equal(byId["hy4flash-free"].name, "Hy4 flash");
  assert.deepEqual(byId["hy4flash-free"].badge, { text: "x0.00", tone: "success" });
  assert.deepEqual(byId["space-bunny"].badge, { text: "免费", tone: "success" });
  assert.deepEqual(byId["glm-5.3"].badge, { text: "0.79 积分", tone: "neutral" });
  assert.equal(byId["minimax-m3-pay"].name, "MiniMax-M3");
  assert.equal(byId["minimax-m3-pay"].badge, undefined);
  assert.equal(byId["kimi-k3-2"].badge, undefined);
});

test("resolveModel advertises official thought_level efforts and default", async () => {
  const catalog = new ModelCatalog();
  catalog.apply(parseModelCatalog(CATALOG_FIXTURE));
  const adapter = new CodeBuddyAdapter({ catalog });
  const known = await adapter.resolveModel(PROVIDER, "glm-5.3");
  assert.ok(known.reasoning);
  assert.deepEqual(known.reasoning.efforts.map((effort) => effort.id), THOUGHT_LEVEL_IDS);
  assert.equal(known.reasoning.defaultEffort, "enabled");
  assert.equal(known.reasoning.efforts[0].name, "Off");
  assert.equal(known.reasoning.efforts.at(-1).id, "enabled");
  const saved = await adapter.resolveModel(PROVIDER, "saved-custom-id");
  assert.deepEqual(saved.reasoning.efforts.map((effort) => effort.id), THOUGHT_LEVEL_IDS);
  const empty = new CodeBuddyAdapter({ catalog: new ModelCatalog() });
  const unresolved = await empty.resolveModel(PROVIDER, "glm-5.3");
  assert.equal(unresolved.reasoning, undefined);
});

test("parseThoughtLevel reads the official thought_level config option", () => {
  const thought = parseThoughtLevel(CATALOG_FIXTURE);
  assert.equal(thought.id, "thought_level");
  assert.equal(thought.currentValue, "enabled");
  assert.deepEqual(thought.efforts.map((effort) => effort.id), THOUGHT_LEVEL_IDS);
  assert.equal(parseThoughtLevel({ configOptions: [{ id: "model", options: [] }] }), null);
});

test("catalogFromUpdate reads thought_level current values without changing the model", () => {
  const parsed = catalogFromUpdate({
    sessionUpdate: "config_option_update",
    configId: "thought_level",
    currentValue: "high"
  });
  assert.equal(parsed.thoughtLevel.currentValue, "high");
  assert.equal(parsed.currentId, "");
  assert.deepEqual(parsed.models, []);
});

test("selectCodeBuddyModel auto-selects the catalog currentModelId", () => {
  const selections = [];
  const agent = {
    session: { header: { agentPreset: PRESET_ID } },
    model: {
      current: () => ({ provider: "deepseek", model: "deepseek-chat" }),
      select: (value) => selections.push(value)
    }
  };
  const catalog = parseModelCatalog(CATALOG_FIXTURE);
  assert.equal(selectCodeBuddyModel(agent, "startup", PRESET_ID, catalog), true);
  assert.deepEqual(selections, [{ provider: PROVIDER, model: CURRENT_MODEL_ID }]);
});

test("selectCodeBuddyModel does not overwrite an already picked CodeBuddy model, but replaces the dummy", () => {
  const kept = [];
  const keptAgent = {
    model: {
      current: () => ({ provider: PROVIDER, model: "hy4std" }),
      select: (value) => kept.push(value)
    }
  };
  assert.equal(shouldSelectCodeBuddy("startup", PRESET_ID, { provider: PROVIDER, model: "hy4std" }), false);
  assert.equal(selectCodeBuddyModel(keptAgent, "startup", PRESET_ID, parseModelCatalog(CATALOG_FIXTURE)), false);
  assert.deepEqual(kept, []);

  const replaced = [];
  const dummyAgent = {
    model: {
      current: () => ({ provider: PROVIDER, model: DUMMY_MODEL }),
      select: (value) => replaced.push(value)
    }
  };
  assert.equal(shouldSelectCodeBuddy("startup", PRESET_ID, { provider: PROVIDER, model: DUMMY_MODEL }), true);
  assert.equal(selectCodeBuddyModel(dummyAgent, "startup", PRESET_ID, { currentId: "glm-5.3" }), true);
  assert.deepEqual(replaced, [{ provider: PROVIDER, model: "glm-5.3" }]);
});

test("watchCodeBuddySelection selects later when the catalog arrives", async () => {
  const selections = [];
  const agent = {
    model: {
      current: () => selections.at(-1),
      select: (value) => selections.push(value)
    }
  };
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const catalog = new ModelCatalog();
  const stop = watchCodeBuddySelection(agent, "startup", PRESET_ID, catalog);
  assert.deepEqual(selections, []);
  catalog.apply(parseModelCatalog(CATALOG_FIXTURE));
  // The selection is deferred out of the catalog notification.
  assert.deepEqual(selections, []);
  await flush();
  assert.deepEqual(selections, [{ provider: PROVIDER, model: CURRENT_MODEL_ID }]);
  catalog.apply({ models: parseModelCatalog(CATALOG_FIXTURE).models, currentId: "hy4std" });
  await flush();
  assert.deepEqual(selections, [{ provider: PROVIDER, model: CURRENT_MODEL_ID }]);
  stop();
});

test("listModels and resolveModel advertise image input and a context window", async () => {
  const catalog = new ModelCatalog();
  catalog.apply(parseModelCatalog(CATALOG_FIXTURE));
  const adapter = new CodeBuddyAdapter({ catalog, director: { reportedContextWindow: 200000 } });
  const models = await adapter.listModels(PROVIDER);
  assert.deepEqual(models[0].inputModalities, ["text", "image"]);
  const known = await adapter.resolveModel(PROVIDER, "glm-5.3");
  assert.deepEqual(known.inputModalities, ["text", "image"]);
  assert.equal(known.context.contextWindow, 200000);
  const fallback = new CodeBuddyAdapter({ catalog });
  const plain = await fallback.resolveModel(PROVIDER, "glm-5.3");
  assert.equal(plain.context.contextWindow, 1_000_000);
});


test("formatCatalogFailure redacts secrets and explains login failures", () => {
  const leaked = formatCatalogFailure(new Error("session/new failed: token=secret-token-value"), {
    name: "Claude",
    command: "claude-agent-acp"
  });
  assert.equal(leaked.includes("secret-token-value"), false);
  assert.match(leaked, /token=\[redacted\]/);
  const auth = formatCatalogFailure(new Error("not logged in"), {
    name: "Claude",
    command: "claude-agent-acp"
  });
  assert.match(auth, /未能通过认证/);
});

test("a failed catalog refresh is logged and listModels throws so official failures can show", async () => {
  const logs = [];
  const catalog = new ModelCatalog({
    loader: async () => {
      throw new Error("session/new failed: token=secret-token-value");
    },
    formatError: (err) => formatCatalogFailure(err, { name: "Claude", command: "claude-agent-acp" }),
    onError: (message) => logs.push(logCatalogFailure({ warn: (line) => logs.push(line) }, "claude", message))
  });
  const adapter = new CodeBuddyAdapter({ catalog });
  await assert.rejects(() => catalog.refresh({ force: true }), /session\/new failed|token=/);
  const failure = catalog.failure();
  assert.ok(typeof failure === "string" && failure.length > 0);
  assert.equal(failure.includes("secret-token-value"), false);
  assert.match(failure, /token=\[redacted\]/);
  assert.ok(logs.some((line) => line.includes("[dsh-acp-client] claude catalog refresh failed:")));
  assert.ok(logs.every((line) => !String(line).includes("secret-token-value")));
  await assert.rejects(() => adapter.listModels("claude"), (err) => {
    assert.ok(err instanceof Error);
    assert.equal(err.message, failure);
    return true;
  });
  catalog.dispose();
});

test("an empty catalog refresh is a visible failure, not a silently omitted group", async () => {
  const logs = [];
  const catalog = new ModelCatalog({
    loader: async () => ({ sessionId: "s1", configOptions: [] }),
    formatError: (err) => formatCatalogFailure(err, { name: "Claude", command: "claude-agent-acp" }),
    onError: (message) => logs.push(message)
  });
  const adapter = new CodeBuddyAdapter({ catalog });
  await assert.rejects(() => catalog.refresh({ force: true }), (err) => err && err.code === "empty-catalog");
  assert.match(catalog.failure(), /模型目录为空/);
  assert.ok(logs.some((line) => line.includes("模型目录为空")));
  await assert.rejects(() => adapter.listModels("claude"), /模型目录为空/);
  catalog.dispose();
});

test("a later catalog failure keeps the last successful list", async () => {
  const logs = [];
  let calls = 0;
  const catalog = new ModelCatalog({
    loader: async () => {
      calls += 1;
      if (calls === 1) {
        return {
          configOptions: [{
            id: "model",
            options: [{ id: "claude-sonnet-4-5", name: "Sonnet" }],
            currentValue: "claude-sonnet-4-5"
          }]
        };
      }
      throw new Error("login expired");
    },
    formatError: (err) => formatCatalogFailure(err, { name: "Claude", command: "claude-agent-acp" }),
    onError: (message) => logs.push(message)
  });
  const adapter = new CodeBuddyAdapter({ catalog });
  await catalog.refresh({ force: true });
  const first = await adapter.listModels("claude");
  assert.deepEqual(first.map((model) => model.id), ["claude-sonnet-4-5"]);
  await assert.rejects(() => catalog.refresh({ force: true }), /login expired/);
  assert.ok(logs.some((line) => /未能通过认证|login expired/.test(line)));
  const second = await adapter.listModels("claude");
  assert.deepEqual(second.map((model) => model.id), ["claude-sonnet-4-5"]);
  catalog.dispose();
});

test("isThoughtConfigOption recognizes effort and reasoning_effort", () => {
  assert.equal(isThoughtConfigOption({ id: "effort", options: [{ value: "high" }] }), true);
  assert.equal(isThoughtConfigOption({ id: "reasoning_effort", options: [{ value: "low" }] }), true);
  const parsed = parseThoughtLevel({
    configOptions: [{
      id: "effort",
      currentValue: "medium",
      options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }]
    }]
  });
  assert.equal(parsed.id, "effort");
  assert.equal(parsed.currentValue, "medium");
  assert.deepEqual(parsed.efforts.map((e) => e.id), ["low", "medium"]);
});

test("parseModeConfig and ModelCatalog track mode configOptions, legacy modes, and updates", () => {
  const fromConfig = parseModelCatalog({
    configOptions: [
      { id: "model", currentValue: "m1", options: [{ value: "m1", name: "M1" }] },
      {
        id: "mode",
        category: "mode",
        currentValue: "default",
        options: [
          { value: "default", name: "Default", description: "Ask before edits" },
          { value: "plan", name: "Plan", description: "Plan first" }
        ]
      }
    ]
  });
  assert.equal(fromConfig.mode.currentValue, "default");
  assert.deepEqual(fromConfig.mode.options.map((o) => o.id), ["default", "plan"]);

  const catalog = new ModelCatalog();
  catalog.apply(fromConfig);
  assert.equal(catalog.modeConfig().currentValue, "default");
  catalog.apply(catalogFromUpdate({ sessionUpdate: "current_mode_update", currentModeId: "plan" }));
  assert.equal(catalog.modeConfig().currentValue, "plan");
  assert.deepEqual(catalog.modeConfig().options.map((o) => o.id), ["default", "plan"]);

  const legacy = parseModeConfig({
    modes: {
      currentModeId: "auto",
      availableModes: [{ id: "default", name: "Default" }, { id: "auto", name: "Auto" }]
    }
  });
  assert.equal(legacy.currentValue, "auto");
  assert.deepEqual(legacy.options.map((o) => o.id), ["default", "auto"]);
  catalog.dispose();
});

test("parseModelCatalog merges per-model contextWindow and reasoning metadata from availableModels", async () => {
  const parsed = parseModelCatalog({
    models: {
      currentModelId: "grok-4.7",
      availableModels: [
        {
          modelId: "grok-4.7",
          name: "Grok 4.7",
          _meta: {
            totalContextTokens: 256000,
            supportsReasoningEffort: true,
            reasoningEffort: "high",
            reasoningEfforts: [
              { id: "low", label: "Low" },
              { id: "high", label: "High", default: true }
            ]
          }
        },
        {
          modelId: "grok-lite",
          name: "Grok Lite",
          _meta: { totalContextTokens: 128000, supportsReasoningEffort: false }
        }
      ]
    },
    configOptions: [{
      id: "model",
      currentValue: "grok-4.7",
      options: [
        { value: "grok-4.7", name: "Grok 4.7" },
        { value: "grok-lite", name: "Grok Lite" }
      ]
    }]
  });
  const catalog = new ModelCatalog();
  catalog.apply(parsed);
  const adapter = new CodeBuddyAdapter({ catalog });
  const big = await adapter.resolveModel("grok", "grok-4.7");
  assert.equal(big.context.contextWindow, 256000);
  assert.deepEqual(big.reasoning.efforts.map((e) => e.id), ["low", "high"]);
  assert.equal(big.reasoning.defaultEffort, "high");
  const lite = await adapter.resolveModel("grok", "grok-lite");
  assert.equal(lite.context.contextWindow, 128000);
  assert.equal(lite.reasoning, undefined);
  catalog.dispose();
});

test("ModelCatalog hydrates from on-disk cache immediately and persists updates", async () => {
  await withWorkspace(async (dir) => {
    const cachePath = join(dir, "catalogs.json");
    const store1 = createCatalogCacheStore({ path: cachePath });
    const first = new ModelCatalog({ cache: store1, cacheKey: "claude" });
    first.apply(parseModelCatalog(CATALOG_FIXTURE));
    await store1.flush();
    first.dispose();

    const store2 = createCatalogCacheStore({ path: cachePath });
    let loaderCalls = 0;
    const second = new ModelCatalog({
      cache: store2,
      cacheKey: "claude",
      loader: async () => {
        loaderCalls += 1;
        return CATALOG_FIXTURE;
      }
    });
    assert.equal(second.list().length, CATALOG_MODELS.length);
    assert.equal(second.snapshot().currentId, CURRENT_MODEL_ID);
    assert.equal(second.stale(), false, "fresh cached catalog should not immediately trigger a refresh");
    second.scheduleRefresh();
    assert.equal(loaderCalls, 0);
    second.dispose();
  });
});
