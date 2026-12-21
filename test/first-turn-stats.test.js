import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { resolveAcpContextWindow } from "../src/dsh/adapter.js";
import {
  ModelCatalog,
  createCatalogCacheStore,
  defaultContextWindow
} from "../src/dsh/models.js";
import { TurnRegistry } from "../src/dsh/tool-executor.js";
import { estimateOutputTokens } from "../src/dsh/usage.js";
import { CODEBUDDY_STEP1_USAGE_GRACE_MS, TurnMachine, drainTurnStep } from "../src/state/turn-machine.js";

test("estimateOutputTokens handles empty, ASCII, CJK and mixed output", () => {
  assert.equal(estimateOutputTokens(""), 0);
  assert.equal(estimateOutputTokens(null), 0);
  assert.ok(estimateOutputTokens("hello world!!") > 0);
  const cjk = estimateOutputTokens("你好世界测试中文输出速度估算");
  const ascii = estimateOutputTokens("abcdefghij");
  assert.ok(cjk >= 8 && cjk <= 14);
  assert.ok(ascii >= 2 && ascii <= 4);
});

test("ModelCatalog persists per-model contextWindows across reload and retains them on refresh", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-acp-cw-"));
  try {
    const cachePath = join(dir, "catalogs.json");
    const store1 = createCatalogCacheStore({ path: cachePath });
    const cat1 = new ModelCatalog({ cache: store1, cacheKey: "codebuddy", refreshMs: 60_000 });
    cat1.apply({
      models: [{ id: "glm-4.7", name: "GLM 4.7" }, { id: "claude-opus-4", name: "Opus" }],
      currentModel: "glm-4.7"
    });
    assert.equal(cat1.noteContextWindow("glm-4.7", 200_000), true);
    assert.equal(cat1.contextWindowOf("glm-4.7"), 200_000);
    await store1.flush();
    // Wait a tick for writeChain atomic rename
    await new Promise((r) => setTimeout(r, 30));

    const store2 = createCatalogCacheStore({ path: cachePath });
    const cat2 = new ModelCatalog({ cache: store2, cacheKey: "codebuddy", refreshMs: 60_000 });
    assert.equal(cat2.contextWindowOf("glm-4.7"), 200_000);

    // Subsequent catalog refresh without contextWindow retains learned window.
    cat2.apply({
      models: [{ id: "glm-4.7", name: "GLM 4.7" }],
      currentModel: "glm-4.7"
    });
    assert.equal(cat2.contextWindowOf("glm-4.7"), 200_000);
    assert.equal(cat2.list()[0].contextWindow, 200_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveAcpContextWindow prioritizes live per-model window over catalog, defaults and stale agent window", () => {
  assert.equal(defaultContextWindow("grok", "grok-4"), 256_000);
  assert.equal(defaultContextWindow("agy", "gemini-2.5-pro"), 1_048_576);
  assert.equal(defaultContextWindow("claude", "sonnet[1m]"), 1_000_000);
  assert.equal(defaultContextWindow("claude", "sonnet"), 200_000);

  const mockDirector = {
    contextWindowOf(agentId, modelId) {
      if (modelId === "m-live") return 262_144;
      if (!modelId) return 128_000;
      return undefined;
    }
  };
  const mockCatalog = {
    contextWindowOf: (id) => (id === "m-cached" ? 196_608 : undefined)
  };

  assert.equal(resolveAcpContextWindow({ director: mockDirector, catalog: mockCatalog, provider: "codebuddy", modelId: "m-live" }), 262_144);
  assert.equal(resolveAcpContextWindow({ director: mockDirector, catalog: mockCatalog, provider: "codebuddy", modelId: "m-cached" }), 196_608);
  assert.equal(resolveAcpContextWindow({ director: {}, catalog: undefined, provider: "grok", modelId: "grok-beta" }), 256_000);
  assert.equal(resolveAcpContextWindow({ director: mockDirector, catalog: undefined, provider: "codebuddy", modelId: "m-unknown" }), undefined);
});

test("TurnMachine backfills request/context on live usage_update and keeps TurnRegistry liveStats", async () => {
  const appended = [];
  const session = {
    requestContext: () => ({ provider: "acp-codebuddy", model: "glm-5" }),
    append(type, payload) {
      appended.push({ type, payload });
    }
  };
  const registry = new TurnRegistry();
  let resolvePrompt1;
  const host = {
    agentId: "codebuddy",
    cwd: process.cwd(),
    command: "codebuddy",
    prompt: () => new Promise((r) => { resolvePrompt1 = r; })
  };
  const turn = new TurnMachine({
    host,
    sessionId: "sess-1",
    agent: { id: "sess-1", session },
    ctx: {},
    label: "CodeBuddy",
    registry,
    prompt: "hi",
    model: "glm-5",
    contextWindow: 128_000
  });
  registry.set("sess-1", turn);

  turn.noteLiveStepStart();
  turn.noteLiveDelta("这是一段第一轮流式输出内容用来测算实时速度");
  await new Promise((r) => setTimeout(r, 170));
  turn.noteLiveDelta("继续补充更多的生成文字确保超过最小解码阈值");

  turn.onEvent({ type: "context", used: 12_000, size: 200_000 });
  assert.equal(appended.length, 1);
  assert.equal(appended[0].type, "request/context");
  assert.equal(appended[0].payload.contextWindow, 200_000);

  const live = registry.liveStats("sess-1");
  assert.equal(live.running, true);
  assert.equal(live.contextUsed, 12_000);
  assert.equal(live.contextSize, 200_000);
  assert.equal(live.contextPercent, 6);
  assert.ok(live.estimatedOutputTokens > 0);
  assert.ok(live.tps > 0);

  turn.noteLiveStepEnd();
  resolvePrompt1({ stopReason: "end_turn" });
  await turn.cleanup();

  // After turn cleanup, registry retains final non-running snapshot until released.
  const done = registry.liveStats("sess-1");
  assert.equal(done.running, false);
  assert.equal(done.contextPercent, 6);
  registry.release("sess-1");
  assert.equal(registry.liveStats("sess-1"), null);
});

test("CodeBuddy Step-1 grace waits briefly for debounced step_usage and wakes immediately upon arrival", async () => {
  assert.equal(CODEBUDDY_STEP1_USAGE_GRACE_MS, 300);

  let resolvePrompt2;
  const turn = new TurnMachine({
    host: {
      agentId: "codebuddy",
      cwd: process.cwd(),
      command: "codebuddy",
      prompt: () => new Promise((r) => { resolvePrompt2 = r; })
    },
    sessionId: "cb-grace",
    agent: { id: "cb-grace" },
    ctx: {},
    label: "CodeBuddy",
    prompt: "read file",
    stepUsageGraceMs: 250
  });

  // Step 1 emits text and a pending tool call, triggering handoff.
  turn.onEvent({ type: "text", text: "Let me check that file." });
  turn.onEvent({
    type: "tool",
    phase: "update",
    toolCallId: "call_1",
    name: "read_file",
    status: "pending",
    rawInput: { path: "README.md" }
  });

  // Deliver debounced step_usage 60ms later (inside 250ms grace window after 30ms coalesce).
  setTimeout(() => {
    turn.onEvent({
      type: "step_usage",
      usage: { inputTokens: 9_500, outputTokens: 120, totalTokens: 9_620 }
    });
  }, 60);

  const chunks = [];
  const start = Date.now();
  for await (const chunk of drainTurnStep(turn, undefined, "CodeBuddy")) {
    chunks.push(chunk);
  }
  const elapsed = Date.now() - start;

  const usageChunk = chunks.find((c) => c.type === "usage");
  assert.ok(usageChunk, "Step-1 usage should be emitted before tool handoff finishes");
  assert.equal(usageChunk.usage.inputTokens, 9_500);
  assert.equal(usageChunk.usage.outputTokens, 120);
  assert.ok(elapsed < 220, `Should wake promptly when step_usage arrives (took ${elapsed}ms)`);
  resolvePrompt2({ stopReason: "end_turn" });
  await turn.cleanup();

  // Aborting signal cancels waitForStepUsage immediately.
  const ac = new AbortController();
  let resolvePrompt3;
  const nonGrace = new TurnMachine({
    host: {
      agentId: "codebuddy",
      cwd: process.cwd(),
      command: "codebuddy",
      prompt: () => new Promise((r) => { resolvePrompt3 = r; })
    },
    sessionId: "cb-abort",
    agent: { id: "cb-abort" },
    ctx: {},
    label: "CodeBuddy",
    signal: ac.signal,
    prompt: "hi",
    stepUsageGraceMs: 5_000
  });
  setTimeout(() => ac.abort("stop"), 15);
  const t0 = Date.now();
  await nonGrace.waitForStepUsage(5_000);
  assert.ok(Date.now() - t0 < 200);
  resolvePrompt3({ stopReason: "cancelled" });
  await nonGrace.cleanup();
});
