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

test("TurnMachine buffered single-chunk tool steps use effective decode window and switch to exact outputTokens after settlement", async () => {
  const registry = new TurnRegistry();
  let resolvePrompt;
  const host = {
    agentId: "agy",
    cwd: process.cwd(),
    command: "agy",
    prompt: () => new Promise((r) => { resolvePrompt = r; })
  };
  const turn = new TurnMachine({
    host,
    sessionId: "agy-buffered",
    agent: { id: "agy-buffered" },
    ctx: {},
    label: "Antigravity",
    registry,
    prompt: "inspect repo",
    model: "gemini-4-neon"
  });
  registry.set("agy-buffered", turn);

  // Step 1: buffered tool call arrives in a single chunk after ~260ms wall time.
  turn.noteLiveStepStart();
  await new Promise((r) => setTimeout(r, 260));
  turn.noteLiveDelta('{"command":"git status && ls -la && echo hello world from buffered tool call"}');
  turn.noteLiveStepEnd();

  const mid = registry.liveStats("agy-buffered");
  assert.equal(mid.running, true);
  // Must NOT compress the buffered step down to 1ms.
  assert.ok(mid.decodeMs >= 100, `expected buffered step decodeMs >= 100ms, got ${mid.decodeMs}`);
  assert.ok(mid.tps === null || mid.tps < 300, `buffered step tps should not spike, got ${mid.tps}`);

  // Step 2: short final response + whole-turn rollup usage with much larger exact outputTokens (hidden reasoning).
  turn.noteLiveStepStart();
  await new Promise((r) => setTimeout(r, 220));
  turn.noteLiveDelta("Done.");
  turn.noteLiveStepEnd();

  turn.onEvent({
    type: "usage",
    usage: {
      inputTokens: 10_000,
      outputTokens: 200,
      totalTokens: 10_200,
      reasoningTokens: 150
    },
    singleRequest: false
  });
  resolvePrompt({ stopReason: "end_turn" });
  await turn.cleanup();

  const done = registry.liveStats("agy-buffered");
  assert.equal(done.running, false);
  assert.equal(done.exactOutputTokens, 200);
  assert.ok(done.decodeMs >= 200, `expected combined effective decodeMs >= 200ms, got ${done.decodeMs}`);
  const expectedTps = Math.round((200 / (done.decodeMs / 1000)) * 10) / 10;
  assert.equal(done.tps, expectedTps);
});

test("TurnMachine streaming step with slow TTFT keeps rawDecodeMs and ignores post-token wait at step end", async () => {
  const registry = new TurnRegistry();
  let resolvePrompt;
  const host = {
    agentId: "agy",
    cwd: process.cwd(),
    command: "agy",
    prompt: () => new Promise((r) => { resolvePrompt = r; })
  };
  const turn = new TurnMachine({
    host,
    sessionId: "agy-slow-ttft",
    agent: { id: "agy-slow-ttft" },
    ctx: {},
    label: "Antigravity",
    registry,
    prompt: "think deeply",
    model: "gemini-4-neon"
  });
  registry.set("agy-slow-ttft", turn);

  const t0 = Date.now();
  turn.turnPromptSentAt = t0 - 4000;
  turn.liveMetrics.startedAt = t0 - 4000;
  turn.noteLiveStepStart(t0 - 4000);
  // Slow TTFT (3.8s), fast multi-chunk streaming decode (200ms), then 2s post-token wait before step end.
  turn.liveMetrics.firstTokenAt = t0 - 200;
  turn.liveMetrics.lastTokenAt = t0;
  turn.liveMetrics.stepFirstTokenAt = t0 - 200;
  turn.liveMetrics.stepLastTokenAt = t0;
  turn.liveMetrics.stepDeltaCount = 5;
  turn.liveMetrics.outputTokensEst = 20;
  turn.noteLiveStepEnd(t0 + 2000);

  const snap = registry.liveStats("agy-slow-ttft");
  assert.equal(snap.decodeMs, 200, "slow TTFT streaming step must keep rawDecodeMs and exclude post-token wait");
  assert.equal(snap.tps, 100);

  resolvePrompt({ stopReason: "end_turn" });
  await turn.cleanup();
});

test("TurnMachine uses enqueue timestamps and burst fallback so queued multi-chunk steps never spike above 1000 tok/s", async () => {
  const registry = new TurnRegistry();
  let resolvePrompt;
  const host = {
    agentId: "agy",
    cwd: process.cwd(),
    command: "agy",
    prompt: () => new Promise((r) => { resolvePrompt = r; })
  };
  const turn = new TurnMachine({
    host,
    sessionId: "agy-queued-burst",
    agent: { id: "agy-queued-burst" },
    ctx: {},
    label: "Antigravity",
    registry,
    prompt: "write code",
    model: "gemini-4-neon"
  });
  registry.set("agy-queued-burst", turn);

  const t0 = Date.now();
  turn.turnPromptSentAt = t0 - 2000;
  turn.liveMetrics.startedAt = t0 - 2000;
  // Simulate 4 chunks arriving over 1.2s before drainTurnStep enters the step.
  turn.noteLiveStepStart(t0);
  const chunk = "a".repeat(200); // ~50 est tokens each -> ~200 est tokens total
  turn.noteLiveDelta(chunk, t0 - 1200);
  turn.noteLiveDelta(chunk, t0 - 800);
  turn.noteLiveDelta(chunk, t0 - 400);
  turn.noteLiveDelta(chunk, t0);
  turn.noteLiveStepEnd(t0);

  const queued = registry.liveStats("agy-queued-burst");
  assert.equal(queued.decodeMs, 1200, "queued chunks should use enqueue span rather than drain time");
  assert.ok(queued.tps > 0 && queued.tps < 250, `expected reasonable queued tps, got ${queued.tps}`);

  // Simulate a fast burst (4 chunks in 10ms after a 2s wall window).
  turn.noteLiveStepStart(t0 + 100);
  turn.noteLiveDelta(chunk, t0 + 2100);
  turn.noteLiveDelta(chunk, t0 + 2103);
  turn.noteLiveDelta(chunk, t0 + 2106);
  turn.noteLiveDelta(chunk, t0 + 2110);
  turn.noteLiveStepEnd(t0 + 2110);

  const burst = registry.liveStats("agy-queued-burst");
  assert.ok(burst.tps > 0 && burst.tps < 400, `burst step should fall back to effectiveDecodeMs, got ${burst.tps}`);

  resolvePrompt({ stopReason: "end_turn" });
  await turn.cleanup();
});

test("TurnMachine excludes inter-step root tool execution and permission wait when Step 2 chunks queue early", async () => {
  const registry = new TurnRegistry();
  const resolvers = [];
  const host = {
    agentId: "agy",
    cwd: process.cwd(),
    command: "agy",
    prompt: () => new Promise((r) => { resolvers.push(r); })
  };
  const turn = new TurnMachine({
    host,
    sessionId: "agy-step2-anchor",
    agent: { id: "agy-step2-anchor" },
    ctx: {},
    label: "Antigravity",
    registry,
    prompt: "run tool then answer",
    model: "gemini-4-neon"
  });
  registry.set("agy-step2-anchor", turn);

  const t0 = Date.now();
  turn.turnPromptSentAt = t0 - 35_000;
  turn.liveMetrics.startedAt = t0 - 35_000;

  // Step 1 ended 31s ago (20s tool run + 10s permission wait + 1s Step 2 response).
  turn.noteLiveStepStart(t0 - 35_000);
  turn.noteLiveDelta("Checking...", t0 - 34_000);
  turn.noteLiveStepEnd(t0 - 31_000);

  // 10s permission wait occurred while the root tool ran before settling at t0 - 1_000.
  turn.permissionWaitMs = 10_000;
  turn.noteRootToolSettled(t0 - 1_000);

  // Step 2 chunks arrive between t0 - 800 and t0 - 790 (queued before drainTurnStep enters Step 2 at t0).
  const chunk = "a".repeat(200); // ~50 est tokens each -> ~200 est tokens total
  turn.noteLiveStepStart(t0);
  turn.noteLiveDelta(chunk, t0 - 800);
  turn.noteLiveDelta(chunk, t0 - 797);
  turn.noteLiveDelta(chunk, t0 - 794);
  turn.noteLiveDelta(chunk, t0 - 790);
  turn.noteLiveStepEnd(t0 - 790);

  // Step 1 (500ms) + Step 2 wallMs ~210ms (effective 105ms) => ~605ms, NOT >15,000ms.
  const snap = registry.liveStats("agy-step2-anchor");
  assert.ok(snap.decodeMs < 1_000, `expected Step 2 decodeMs to exclude tool & permission wait, got ${snap.decodeMs}`);

  // Also test permission wait between root tool settlement and Step 2 first chunk.
  const turn2 = new TurnMachine({
    host,
    sessionId: "agy-step2-perm",
    agent: { id: "agy-step2-perm" },
    ctx: {},
    label: "Antigravity",
    registry,
    prompt: "perm wait",
    model: "gemini-4-neon"
  });
  registry.set("agy-step2-perm", turn2);
  turn2.turnPromptSentAt = t0 - 20_000;
  turn2.liveMetrics.startedAt = t0 - 20_000;
  turn2.noteLiveStepStart(t0 - 20_000);
  turn2.noteLiveDelta("Start", t0 - 19_000);
  turn2.noteLiveStepEnd(t0 - 18_000);
  // 10s permission wait started after Step 1 ended and finished before Step 2 tokens.
  turn2.permissionWaitMs = 0;
  turn2.noteRootToolSettled(t0 - 12_000);
  turn2.permissionWaitMs = 10_000;
  turn2.noteLiveStepStart(t0);
  turn2.noteLiveDelta(chunk, t0 - 500);
  turn2.noteLiveDelta(chunk, t0 - 497);
  turn2.noteLiveDelta(chunk, t0 - 494);
  turn2.noteLiveDelta(chunk, t0 - 490);
  turn2.noteLiveStepEnd(t0 - 490);

  // Step 1 (500ms) + Step 2 wallMs 1_510ms (effective 755ms) => ~1_255ms, NOT >5,000ms.
  const snap2 = registry.liveStats("agy-step2-perm");
  assert.ok(snap2.decodeMs < 2_000, `expected inter-step permission wait to be subtracted, got ${snap2.decodeMs}`);

  for (const r of resolvers) r({ stopReason: "end_turn" });
  await turn.cleanup();
  await turn2.cleanup();
});
