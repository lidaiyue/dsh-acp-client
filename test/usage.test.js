import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  combineUsage,
  extractPromptUsage,
  readAcpUsage,
  readRequestUsage,
  settleUsage,
  usageWithOccupancy
} from "../src/dsh/usage.js";
import { AcpSessionRuntime } from "../src/protocol/runtime.js";
import { TurnMachine, drainTurnStep } from "../src/state/turn-machine.js";

// Grok turn_completed rollup: input includes cache, total = input + output.
const GROK_TURNS = [
  { inputTokens: 205523, outputTokens: 6113, totalTokens: 211636, cachedReadTokens: 147968, cacheCreationTokens: 0, reasoningTokens: 5091 },
  { inputTokens: 7097966, outputTokens: 54037, totalTokens: 7152003, cachedReadTokens: 6960384, cacheCreationTokens: 0, reasoningTokens: 38029 },
  { inputTokens: 6374246, outputTokens: 51482, totalTokens: 6425728, cachedReadTokens: 6211456, cacheCreationTokens: 0, reasoningTokens: 36950 },
  { inputTokens: 5096937, outputTokens: 24061, totalTokens: 5120998, cachedReadTokens: 5038464, cacheCreationTokens: 0, reasoningTokens: 15441 }
];

// Real Grok session/prompt _meta: top-level is the final single request
// (note totalTokens 16769 != 16712 + 49), while _meta.usage is the turn rollup.
const GROK_PROMPT_RESULT = {
  stopReason: "end_turn",
  _meta: {
    totalTokens: 16769,
    inputTokens: 16712,
    outputTokens: 49,
    cachedReadTokens: 16512,
    reasoningTokens: 37,
    usage: {
      inputTokens: 33303,
      outputTokens: 111,
      totalTokens: 33414,
      cachedReadTokens: 18688,
      cacheCreationTokens: 0,
      reasoningTokens: 69,
      modelCalls: 2,
      numTurns: 2
    }
  }
};

function usagesOf(chunks) {
  return chunks.filter((chunk) => chunk.type === "usage").map((chunk) => chunk.usage);
}

function hostWouldKeep(usage) {
  const known = usage.inputTokens
    + (usage.cacheReadTokens ?? 0)
    + (usage.cacheWriteTokens ?? 0);
  if (usage.reasoningTokens !== undefined && usage.reasoningTokens > usage.outputTokens) return false;
  if (usage.totalTokens === undefined) return usage.cacheReadTokens !== undefined && usage.cacheWriteTokens !== undefined;
  const exactPrompt = usage.totalTokens - usage.outputTokens;
  if (exactPrompt < known) return false;
  if (usage.cacheReadTokens !== undefined && usage.cacheWriteTokens !== undefined && exactPrompt !== known) return false;
  return true;
}

async function collect(gen) {
  const chunks = [];
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`drain timed out after ${chunks.length} chunks`)), 1500);
  });
  try {
    while (true) {
      const next = await Promise.race([gen.next(), timeout]);
      if (next.done) return chunks;
      chunks.push(next.value);
    }
  } finally {
    clearTimeout(timer);
  }
}

function openTurn() {
  let resolvePrompt = () => {};
  const host = {
    sessionId: "acp-root",
    replaying: false,
    prompt() {
      return new Promise((resolve) => { resolvePrompt = resolve; });
    }
  };
  const turn = new TurnMachine({
    host,
    sessionId: "dsh-1",
    agent: { id: "dsh-1", session: { id: "dsh-1", header: { cwd: "/tmp" } } },
    ctx: {},
    label: "ACP",
    prompt: "go",
    cwd: "/tmp"
  });
  return {
    turn,
    settle() { resolvePrompt(); return turn.promptPromise; },
    async close() {
      resolvePrompt();
      try { await turn.promptPromise; } catch {}
      turn.abort("cancelled");
    }
  };
}

function toolEvent(id) {
  return {
    type: "tool",
    toolCallId: id,
    name: "bash",
    title: "List files",
    status: "completed",
    rawInput: { command: "ls" }
  };
}

test("grok prompt _meta prefers whole-turn _meta.usage rollup while keeping top-level occupancy", () => {
  const extracted = extractPromptUsage(GROK_PROMPT_RESULT, "grok");
  assert.equal(extracted.perTurn, true);
  assert.equal(extracted.singleRequest, false);
  assert.equal(extracted.subtractFoldedCache, true);
  assert.equal(extracted.occupancy, 16712);

  const settled = settleUsage(null, extracted.raw, {
    perTurn: extracted.perTurn,
    subtractFoldedCache: extracted.subtractFoldedCache
  });
  assert.deepEqual(settled.sample, {
    inputTokens: 14615,
    outputTokens: 111,
    totalTokens: 33414,
    cacheReadTokens: 18688,
    cacheWriteTokens: 0,
    reasoningTokens: 69
  });
  assert.equal(hostWouldKeep(settled.sample), true);
  assert.equal(
    usageWithOccupancy(settled.sample, { used: 16712 }, { singleRequest: false, decodeShare: 0.1 }),
    settled.sample
  );

  // When _meta.usage is absent, fall back to top-level single-request fields.
  const { usage: _omit, ...singleOnlyMeta } = GROK_PROMPT_RESULT._meta;
  const fallback = extractPromptUsage({ stopReason: "end_turn", _meta: singleOnlyMeta }, "grok");
  assert.equal(fallback.perTurn, true);
  assert.equal(fallback.singleRequest, true);
  assert.equal(fallback.forceSubtractFoldedCache, true);
  assert.equal(fallback.occupancy, 16712);
});

test("grok rollup fallback preserves exact cumulative billing", () => {
  const extracted = extractPromptUsage({ _meta: { usage: GROK_TURNS[2], inputTokens: 124769 } }, "grok");
  assert.equal(extracted.perTurn, true);
  assert.equal(extracted.singleRequest, false);
  assert.equal(extracted.occupancy, 124769);

  const settled = settleUsage(null, extracted.raw, { perTurn: true, subtractFoldedCache: true });
  const fitted = usageWithOccupancy(settled.sample, { used: extracted.occupancy }, { singleRequest: false, decodeShare: 0.1 });
  assert.equal(fitted, settled.sample);
  assert.equal(fitted.inputTokens + fitted.cacheReadTokens + fitted.cacheWriteTokens, 6374246);
  assert.equal(fitted.outputTokens, 51482);
  assert.equal(fitted.reasoningTokens, 36950);
  assert.equal(fitted.totalTokens, 6425728);
  assert.equal(hostWouldKeep(fitted), true);
});

test("camel and snake cache aliases fold the same way", () => {
  const expected = {
    inputTokens: 60,
    outputTokens: 10,
    totalTokens: 110,
    cacheReadTokens: 40,
    cacheWriteTokens: 0
  };
  assert.deepEqual(readAcpUsage({
    inputTokens: 100,
    outputTokens: 10,
    totalTokens: 110,
    cacheReadInputTokens: 40,
    cacheCreationInputTokens: 0
  }), expected);
  assert.deepEqual(readAcpUsage({
    input_tokens: 100,
    output_tokens: 10,
    total_tokens: 110,
    cached_prompt_tokens: 40,
    cache_creation_tokens: 0
  }), expected);
});

test("codebuddy and codex samples stay disjoint and combineUsage sums all queued requests", () => {
  const codebuddy = { inputTokens: 221, outputTokens: 380, totalTokens: 26073, cacheReadTokens: 25472 };
  assert.deepEqual(readAcpUsage(codebuddy), codebuddy);
  const codebuddyOpen = readRequestUsage({
    prompt_tokens: 25693,
    completion_tokens: 380,
    total_tokens: 26073,
    prompt_cache_hit_tokens: 25472
  });
  assert.equal(codebuddyOpen.inputTokens, 221);
  assert.equal(codebuddyOpen.cacheReadTokens, 25472);
  const alreadyUncached = readRequestUsage({
    prompt_tokens: 1424,
    completion_tokens: 819,
    cached_tokens: 28160
  });
  assert.equal(alreadyUncached.inputTokens, 1424);
  assert.equal(alreadyUncached.cacheReadTokens, 28160);

  const codex = {
    inputTokens: 3917,
    outputTokens: 12,
    totalTokens: 14681,
    cacheReadTokens: 10752,
    cacheWriteTokens: 0
  };
  assert.deepEqual(readAcpUsage(codex), codex);

  const req1 = { inputTokens: 500, outputTokens: 140, totalTokens: 25640, cacheReadTokens: 25000 };
  const req2 = { inputTokens: 311, outputTokens: 32, totalTokens: 26071, cacheReadTokens: 25728 };
  assert.deepEqual(combineUsage([req1, req2]), {
    inputTokens: 811,
    outputTokens: 172,
    totalTokens: 51711,
    cacheReadTokens: 50728
  });
});

test("antigravity single-step and multi-step turn rollups both preserve exact cumulative billing", () => {
  const raw = { inputTokens: 14388, outputTokens: 2260, totalTokens: 16648, reasoningTokens: 1333 };
  const extracted = extractPromptUsage({ usage: raw }, "agy");
  assert.equal(extracted.perTurn, true);
  assert.equal(extracted.singleRequest, false);
  const settled = settleUsage(null, extracted.raw, { perTurn: extracted.perTurn });
  assert.deepEqual(settled.sample, raw);
  assert.equal(usageWithOccupancy(settled.sample, { used: 14388 }), settled.sample);

  const agyRollup = {
    inputTokens: 151642,
    outputTokens: 35510,
    totalTokens: 12420519,
    cacheReadTokens: 12233367,
    cacheWriteTokens: 0,
    reasoningTokens: 11943
  };
  const fitted = usageWithOccupancy(agyRollup, { used: 280000 }, { decodeShare: 0.05 });
  assert.equal(fitted, agyRollup);
  assert.equal(fitted.inputTokens + fitted.cacheReadTokens + fitted.cacheWriteTokens, 12385009);
  assert.equal(fitted.outputTokens, 35510);
  assert.equal(fitted.reasoningTokens, 11943);
  assert.equal(fitted.totalTokens, 12420519);
  assert.equal(hostWouldKeep(fitted), true);
});

test("missing billing does not fabricate fake usage from context occupancy", () => {
  assert.equal(usageWithOccupancy(null, { used: 38180 }), null);
  assert.equal(usageWithOccupancy(undefined, { used: 38180 }), null);
  assert.equal(usageWithOccupancy(null, null), null);
});

test("intermediate tool steps omit placeholder usage so context ring never drops to 0%", async () => {
  const opened = openTurn();
  try {
    const singleReq = readAcpUsage(GROK_PROMPT_RESULT._meta, { forceSubtractFoldedCache: true });
    opened.turn.onEvent({ type: "thought", text: "look" });
    opened.turn.onEvent(toolEvent("c1"));
    const step1 = await collect(drainTurnStep(opened.turn, undefined, "ACP"));
    assert.deepEqual(usagesOf(step1), []);
    assert.equal(step1.at(-1).reason.kind, "tool-calls");
    assert.equal(opened.turn.usageEmitted, false);
    assert.ok(opened.turn.unbilledDecodeMs > 0);

    opened.turn.onEvent({ type: "thought", text: "look again" });
    opened.turn.onEvent(toolEvent("c2"));
    const step2 = await collect(drainTurnStep(opened.turn, undefined, "ACP"));
    assert.deepEqual(usagesOf(step2), []);

    opened.turn.onEvent({ type: "text", text: "done" });
    opened.turn.onEvent({ type: "usage", usage: singleReq, singleRequest: true });
    opened.turn.onEvent({ type: "context", used: 16712, size: 256000 });
    await opened.settle();
    const step3 = await collect(drainTurnStep(opened.turn, undefined, "ACP"));
    assert.deepEqual(usagesOf(step3), [singleReq]);
    assert.equal(step3.at(-1).reason.kind, "stop");
    assert.equal(opened.turn.usageEmitted, true);
  } finally {
    await opened.close();
  }
});

test("multi-step turn rollup emits exact cumulative billing without shrinking", async () => {
  const opened = openTurn();
  try {
    const rollup = readAcpUsage(GROK_TURNS[2]);
    opened.turn.onEvent({ type: "thought", text: "step 1" });
    opened.turn.onEvent(toolEvent("c1"));
    const step1 = await collect(drainTurnStep(opened.turn, undefined, "ACP"));
    assert.deepEqual(usagesOf(step1), []);
    assert.ok(opened.turn.unbilledDecodeMs > 0);

    opened.turn.onEvent({ type: "text", text: "done" });
    opened.turn.onEvent({ type: "usage", usage: rollup, singleRequest: false });
    opened.turn.onEvent({ type: "context", used: 124769, size: 256000 });
    await opened.settle();
    const step2 = await collect(drainTurnStep(opened.turn, undefined, "ACP"));
    const emitted = usagesOf(step2);
    assert.equal(emitted.length, 1);
    const u = emitted[0];
    assert.deepEqual(u, rollup);
    assert.equal(hostWouldKeep(u), true);
  } finally {
    await opened.close();
  }
});

test("turn without billing emits no synthetic usage from context occupancy or surface seed", async () => {
  const opened = openTurn();
  try {
    opened.turn.ctx = {
      tokenMeter: {
        contextPressure: () => ({ pressureTokens: 0 }),
        measure: () => ({ surfaceTokens: 45000 })
      }
    };
    opened.turn.onEvent({ type: "text", text: "partial" });
    opened.turn.onEvent({ type: "context", used: 333278, size: 1048576 });
    await opened.settle();
    const chunks = await collect(drainTurnStep(opened.turn, undefined, "Antigravity"));
    assert.deepEqual(usagesOf(chunks), []);
  } finally {
    await opened.close();
  }
});

test("a settled tool step emits the final usage cleanly", async () => {
  const opened = openTurn();
  try {
    const bill = readAcpUsage(GROK_PROMPT_RESULT._meta, { forceSubtractFoldedCache: true });
    opened.turn.onEvent({ type: "thought", text: "look" });
    opened.turn.onEvent(toolEvent("c1"));
    opened.turn.onEvent({ type: "usage", usage: bill, singleRequest: true });
    opened.turn.onEvent({ type: "context", used: 16712 });
    await opened.settle();
    const chunks = await collect(drainTurnStep(opened.turn, undefined, "ACP"));
    assert.deepEqual(usagesOf(chunks), [bill]);
  } finally {
    await opened.close();
  }
});

test("per-step usage is not replaced by a turn rollup", async () => {
  const opened = openTurn();
  try {
    const stepUsage = { inputTokens: 221, outputTokens: 380, totalTokens: 26073, cacheReadTokens: 25472 };
    opened.turn.onEvent({ type: "step_usage", usage: stepUsage });
    opened.turn.onEvent({ type: "thought", text: "look" });
    opened.turn.onEvent(toolEvent("c1"));
    const step1 = await collect(drainTurnStep(opened.turn, undefined, "ACP"));
    assert.deepEqual(usagesOf(step1), [stepUsage]);

    opened.turn.onEvent({ type: "text", text: "done" });
    opened.turn.onEvent({ type: "usage", usage: readAcpUsage(GROK_TURNS[0]), singleRequest: false });
    await opened.settle();
    const step2 = await collect(drainTurnStep(opened.turn, undefined, "ACP"));
    assert.deepEqual(usagesOf(step2), []);
  } finally {
    await opened.close();
  }
});

test("streaming tool_call emits early tool-call-delta for firstTokenTime and stays open until toolArgumentsComplete", async () => {
  const opened = openTurn();
  try {
    const timestamps = [];
    const draining = (async () => {
      const chunks = [];
      for await (const chunk of drainTurnStep(opened.turn, undefined, "CodeBuddy")) {
        timestamps.push({ type: chunk.type, name: chunk.name, argsDelta: chunk.argumentsDelta, t: Date.now() });
        chunks.push(chunk);
      }
      return chunks;
    })();

    // Initial streaming frame (empty rawInput + generic title) -> should open tool-call block immediately.
    opened.turn.onEvent({
      type: "tool",
      toolCallId: "w-1",
      name: "Write",
      title: "Write",
      status: "in_progress",
      rawInput: {}
    });
    await new Promise((r) => setTimeout(r, 80));
    // Partial streaming update with >150ms total span must NOT cut the step prematurely.
    opened.turn.onEvent({
      type: "tool",
      toolCallId: "w-1",
      name: "Write",
      title: "Write game.html",
      status: "in_progress",
      rawInput: { file_path: "/tmp/game.html", content: "<!DOCTYPE" }
    });
    await new Promise((r) => setTimeout(r, 180));
    // Completion frame closes the tool-call block cleanly.
    opened.turn.onEvent({
      type: "tool",
      toolCallId: "w-1",
      name: "Write",
      title: "Write game.html",
      status: "pending",
      rawInput: { file_path: "/tmp/game.html", content: "<!DOCTYPE html></html>" },
      _meta: { "codebuddy.ai/toolArgumentsComplete": true }
    });

    const chunks = await draining;
    const deltas = timestamps.filter((x) => x.type === "tool-call-delta");
    const finish = timestamps.find((x) => x.type === "finish");
    assert.equal(deltas.length, 2, "must emit opening name-bearing delta then final arguments delta");
    assert.equal(deltas[0].name, "write");
    assert.equal(deltas[0].argsDelta, "");
    assert.ok(finish.t - deltas[0].t >= 200, "decode window must cover the full streaming args duration");

    const blockEnd = chunks.find((c) => c.type === "block-end" && c.block.type === "tool-call");
    assert.equal(JSON.parse(blockEnd.block.arguments).content, "<!DOCTYPE html></html>");
  } finally {
    await opened.close();
  }
});

test("late per-step usage preserves exact outputTokens instead of shrinking", async () => {
  const opened = openTurn();
  try {
    // Step 1 streams thinking for ~220ms and hands off before CodeBuddy's debounced step_usage arrives.
    const step1Promise = collect(drainTurnStep(opened.turn, undefined, "CodeBuddy"));
    opened.turn.onEvent({ type: "thought", text: "long thinking" });
    await new Promise((r) => setTimeout(r, 220));
    opened.turn.onEvent(toolEvent("c1"));
    const step1 = await step1Promise;
    assert.deepEqual(usagesOf(step1), []);
    assert.ok(opened.turn.unbilledDecodeMs >= 200);

    // Step 1's late step_usage (10,000 output tokens) arrives before Step 2 finishes (~30ms).
    const lateStep1Usage = {
      inputTokens: 1000,
      outputTokens: 10000,
      totalTokens: 31000,
      cacheReadTokens: 20000,
      reasoningTokens: 9000
    };
    opened.turn.onEvent({ type: "step_usage", usage: lateStep1Usage });
    opened.turn.onEvent({ type: "thought", text: "quick" });
    opened.turn.onEvent(toolEvent("c2"));
    const step2 = await collect(drainTurnStep(opened.turn, undefined, "CodeBuddy"));
    const emitted = usagesOf(step2);
    assert.equal(emitted.length, 1);
    assert.deepEqual(emitted[0], lateStep1Usage);
    assert.equal(hostWouldKeep(emitted[0]), true);
    assert.equal(opened.turn.unbilledDecodeMs, 0);
  } finally {
    await opened.close();
  }
});

test("buffered tool-only intermediate steps contribute estimated decode time to unbilledDecodeMs for turn rollups", async () => {
  const opened = openTurn();
  try {
    // Step 1 has NO thought/text; agent spends ~240ms generating a buffered tool call.
    const step1Promise = collect(drainTurnStep(opened.turn, undefined, "Antigravity"));
    await new Promise((r) => setTimeout(r, 240));
    opened.turn.onEvent(toolEvent("c-buffered"));
    await step1Promise;
    assert.ok(
      opened.turn.unbilledDecodeMs >= 100,
      `expected buffered tool-only step to record >=100ms unbilledDecodeMs, got ${opened.turn.unbilledDecodeMs}`
    );
  } finally {
    await opened.close();
  }
});

test("runtime tracks Grok live _meta.totalTokens and emits whole-turn rollup usage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "acp-usage-grok-"));
  const script = join(dir, "fake-grok.mjs");
  writeFileSync(script, `
    import readline from "node:readline";
    const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
    const rl = readline.createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        send({ jsonrpc: "2.0", id: msg.id, result: { agentInfo: { name: "grok" }, agentCapabilities: {} } });
      } else if (msg.method === "session/new") {
        send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "g-1" } });
      } else if (msg.method === "session/prompt") {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "g-1",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
            _meta: { totalTokens: 124769 }
          }
        });
        send({ jsonrpc: "2.0", id: msg.id, result: ${JSON.stringify(GROK_PROMPT_RESULT)} });
      }
    });
  `, "utf8");

  const host = new AcpSessionRuntime({ command: process.execPath, args: [script], agentId: "grok" });
  const events = [];
  try {
    await host.prompt("go", dir, { onEvent: (e) => events.push(e) });
    const contexts = events.filter((e) => e.type === "context").map((e) => e.used);
    assert.deepEqual(contexts, [124769, 16712]);
    const usages = events.filter((e) => e.type === "usage");
    assert.equal(usages.length, 1);
    assert.equal(usages[0].singleRequest, false);
    assert.deepEqual(usages[0].usage, {
      inputTokens: 14615,
      outputTokens: 111,
      totalTokens: 33414,
      cacheReadTokens: 18688,
      cacheWriteTokens: 0,
      reasoningTokens: 69
    });
  } finally {
    host.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});


test("queued per-step usage samples are emitted combined instead of dropping earlier ones", async () => {
  const opened = openTurn();
  try {
    const first = { inputTokens: 100, outputTokens: 10, totalTokens: 110 };
    const second = { inputTokens: 200, outputTokens: 20, totalTokens: 220 };
    opened.turn.onEvent({ type: "step_usage", usage: first });
    opened.turn.onEvent({ type: "step_usage", usage: second });
    opened.turn.onEvent(toolEvent("c-combine"));
    const chunks = await collect(drainTurnStep(opened.turn, undefined, "CodeBuddy"));
    assert.deepEqual(usagesOf(chunks), [{
      inputTokens: 300,
      outputTokens: 30,
      totalTokens: 330
    }]);
  } finally {
    await opened.close();
  }
});

test("duplicate step_usage updates are ignored instead of being attributed to a later step", async () => {
  const opened = openTurn();
  try {
    const first = { inputTokens: 1000, outputTokens: 100, totalTokens: 1100 };
    opened.turn.onEvent({ type: "step_usage", usage: first });
    opened.turn.onEvent({ type: "step_usage", usage: first });
    opened.turn.onEvent(toolEvent("c-dup-1"));
    const step1 = await collect(drainTurnStep(opened.turn, undefined, "CodeBuddy"));
    assert.deepEqual(usagesOf(step1), [first]);

    opened.turn.onEvent({ type: "step_usage", usage: first });
    const second = { inputTokens: 1500, outputTokens: 50, totalTokens: 1550 };
    opened.turn.onEvent({ type: "step_usage", usage: second });
    opened.turn.onEvent(toolEvent("c-dup-2"));
    const step2 = await collect(drainTurnStep(opened.turn, undefined, "CodeBuddy"));
    assert.deepEqual(usagesOf(step2), [second]);
  } finally {
    await opened.close();
  }
});

test("usage grace applies to every tool step, not only the first step", async () => {
  let resolvePrompt;
  const host = {
    agentId: "codebuddy",
    sessionId: "acp-root",
    prompt: () => new Promise((resolve) => { resolvePrompt = resolve; })
  };
  const turn = new TurnMachine({
    host,
    sessionId: "cb-grace-later",
    agent: { id: "cb-grace-later", ctx: {}, session: { id: "cb-grace-later", header: { cwd: "/tmp" } } },
    ctx: {},
    label: "CodeBuddy",
    prompt: "go",
    cwd: "/tmp",
    stepUsageGraceMs: 180
  });
  try {
    const step1Usage = { inputTokens: 100, outputTokens: 10, totalTokens: 110 };
    turn.onEvent({ type: "step_usage", usage: step1Usage });
    turn.onEvent({ type: "tool", toolCallId: "g-1", name: "read", status: "completed", rawInput: { file_path: "/tmp/a" } });
    const step1 = await collect(drainTurnStep(turn, undefined, "CodeBuddy"));
    assert.deepEqual(usagesOf(step1), [step1Usage]);

    turn.onEvent({ type: "tool", toolCallId: "g-2", name: "read", status: "completed", rawInput: { file_path: "/tmp/b" } });
    const pending = collect(drainTurnStep(turn, undefined, "CodeBuddy"));
    setTimeout(() => {
      turn.onEvent({ type: "step_usage", usage: { inputTokens: 200, outputTokens: 20, totalTokens: 220 } });
    }, 50);
    const step2 = await pending;
    assert.deepEqual(usagesOf(step2), [{ inputTokens: 200, outputTokens: 20, totalTokens: 220 }]);
  } finally {
    try { resolvePrompt({ stopReason: "end_turn" }); } catch {}
    turn.abort("cancelled");
    await turn.cleanup();
  }
});

test("sibling tool frames arriving during usage grace stay in the same DSH step", async () => {
  const opened = openTurn();
  try {
    opened.turn.stepUsageGraceMs = 180;
    opened.turn.onEvent({ type: "tool", toolCallId: "sib-1", name: "edit", status: "completed", rawInput: { file_path: "/tmp/a" } });
    const pending = collect(drainTurnStep(opened.turn, undefined, "CodeBuddy"));
    setTimeout(() => {
      opened.turn.onEvent({ type: "tool", toolCallId: "sib-2", name: "edit", status: "completed", rawInput: { file_path: "/tmp/b" } });
    }, 80);
    const chunks = await pending;
    const toolBlocks = chunks.filter((c) => c.type === "block-end" && c.block && c.block.type === "tool-call").map((c) => c.block.id);
    assert.deepEqual(toolBlocks.sort(), ["sib-1", "sib-2"]);
    assert.equal(chunks.filter((c) => c.type === "finish" && c.reason.kind === "tool-calls").length, 1);
  } finally {
    await opened.close();
  }
});
