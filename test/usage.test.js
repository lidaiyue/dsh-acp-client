import assert from "node:assert/strict";
import test from "node:test";

import { eventFromUpdate } from "../lib/acp.js";
import { readAcpUsage, readUsageUpdate, settleUsage } from "../lib/usage.js";

test("readAcpUsage maps official ACP fields onto official DSH TokenUsage", () => {
  assert.deepEqual(readAcpUsage({
    inputTokens: 100,
    outputTokens: 40,
    totalTokens: 140,
    thoughtTokens: 12,
    cachedReadTokens: 8,
    cachedWriteTokens: 2
  }), {
    inputTokens: 100,
    outputTokens: 40,
    totalTokens: 140,
    cacheReadTokens: 8,
    cacheWriteTokens: 2,
    reasoningTokens: 12
  });
  assert.equal(readAcpUsage(undefined), null);
  assert.equal(readAcpUsage({ inputTokens: 10 }), null);
  assert.equal(readAcpUsage({ outputTokens: 10 }), null);
});

test("the first usage report of a session is emitted as-is", () => {
  const first = { inputTokens: 100, outputTokens: 40, totalTokens: 140, cachedReadTokens: 8 };
  const settled = settleUsage(null, first);
  assert.equal(settled.reason, "first");
  assert.deepEqual(settled.sample, {
    inputTokens: 100,
    outputTokens: 40,
    totalTokens: 140,
    cacheReadTokens: 8
  });
  assert.deepEqual(settled.baseline, settled.sample);
});

test("later cumulative totals are emitted as a non-negative per-turn delta", () => {
  const first = settleUsage(null, { inputTokens: 100, outputTokens: 40, totalTokens: 140, cachedReadTokens: 8 });
  const second = settleUsage(first.baseline, {
    inputTokens: 250,
    outputTokens: 90,
    totalTokens: 340,
    cachedReadTokens: 20
  });
  assert.equal(second.reason, "diff");
  assert.deepEqual(second.sample, {
    inputTokens: 150,
    outputTokens: 50,
    totalTokens: 200,
    cacheReadTokens: 12
  });
});

test("a non-monotonic later report is ignored rather than guessed as per-turn", () => {
  const first = settleUsage(null, { inputTokens: 100, outputTokens: 40, totalTokens: 140 });
  const second = settleUsage(first.baseline, { inputTokens: 80, outputTokens: 30, totalTokens: 110 });
  assert.equal(second.reason, "not-monotonic");
  assert.equal(second.sample, null);
  assert.deepEqual(second.baseline, first.baseline);
});

test("missing usage stays missing and is not invented", () => {
  assert.equal(settleUsage(null, undefined).sample, null);
  assert.equal(settleUsage(null, {}).sample, null);
  assert.equal(readUsageUpdate({}), null);
  assert.equal(eventFromUpdate({ sessionUpdate: "usage_update" }), null);
});

test("usage_update maps only used and size, never a billing split", () => {
  assert.deepEqual(readUsageUpdate({ used: 48000, size: 100000, cost: { amount: 1 } }), {
    used: 48000,
    size: 100000
  });
  assert.deepEqual(eventFromUpdate({ sessionUpdate: "usage_update", used: 48000, size: 100000 }), {
    type: "context",
    used: 48000,
    size: 100000
  });
});
