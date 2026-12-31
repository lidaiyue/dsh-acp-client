import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import vm from "node:vm";

import { apply } from "../src/index.js";
import { streamTurn } from "../src/dsh/adapter.js";
import { AcpDirector } from "../src/dsh/director.js";
import {
  ACP_BRIDGED_TOOL_NAMES,
  TurnRegistry,
  cleanupAcpTurn,
  createAcpToolRegistry,
  executeAcpToolBatch,
  markRootRegistryAgent,
  normalizeMappedCallForAgent
} from "../src/dsh/tool-executor.js";
import { createAgentsRoute, loopbackRequest } from "../src/dsh/routes.js";

function createFakeSessions() {
  const created = [];
  return {
    created,
    service: {
      create(id, opts) {
        const events = [];
        const s = {
          id: id || `child-${created.length + 1}`,
          header: { version: 4, id: id || `child-${created.length + 1}`, createdAt: Date.now(), isSeeded: false, ...(opts && opts.meta ? opts.meta : {}) },
          events,
          snapshotEvents: () => events,
          append(type, data) { const ev = { seq: events.length + 1, type, data }; events.push(ev); return ev; }
        };
        created.push(s);
        return s;
      }
    }
  };
}

test("End-to-end: concurrent ACP v2 subagents + interleaved parent tool isolate cleanly with zero duplicate text", async () => {
  const { created, service } = createFakeSessions();
  const parentEvents = [];
  const parentSession = {
    id: "dsh-parent",
    header: { cwd: tmpdir(), agentPreset: "agy" },
    append(type, data) { parentEvents.push({ type, data }); return { seq: parentEvents.length }; }
  };
  const agent = { id: "dsh-parent", session: parentSession };

  const host = {
    sessionId: "acp-root",
    command: "agy",
    loginName: "Antigravity",
    async prompt(_input, _cwd, hooks) {
      // 1. Parent spawns two Agent tools with explicit v2 SessionReference links
      hooks.onEvent({
        type: "tool", sessionId: "acp-root", toolCallId: "sub-a", name: "Agent", title: "Audit A",
        status: "in_progress", rawInput: { description: "Audit A", prompt: "do A" },
        content: [{ type: "session", sessionId: "acp-child-a" }], linkedSessionIds: ["acp-child-a"]
      });
      hooks.onEvent({
        type: "tool", sessionId: "acp-root", toolCallId: "sub-b", name: "Agent", title: "Audit B",
        status: "in_progress", rawInput: { description: "Audit B", prompt: "do B" },
        content: [{ type: "session", sessionId: "acp-child-b" }], linkedSessionIds: ["acp-child-b"]
      });

      // 2. Interleaved child events + unattributed parent tool
      hooks.onEvent({ type: "thought", sessionId: "acp-child-a", text: "A thinking" });
      hooks.onEvent({ type: "tool", sessionId: "acp-child-a", toolCallId: "shared-id", name: "read", status: "completed", rawInput: { file_path: "/tmp/a.txt" }, rawOutput: "A content" });
      hooks.onEvent({ type: "tool", sessionId: "acp-child-b", toolCallId: "shared-id", name: "read", status: "completed", rawInput: { file_path: "/tmp/b.txt" }, rawOutput: "B content" });
      hooks.onEvent({ type: "tool", sessionId: "acp-root", toolCallId: "parent-grep", name: "grep", status: "completed", rawInput: { pattern: "TODO" }, rawOutput: "found" });

      // 3. Both subagents finish, then parent produces final answer
      hooks.onEvent({ type: "tool", sessionId: "acp-root", toolCallId: "sub-a", status: "completed", rawOutput: "A report" });
      hooks.onEvent({ type: "tool", sessionId: "acp-root", toolCallId: "sub-b", status: "completed", rawOutput: "B report" });
      hooks.onEvent({ type: "text", sessionId: "acp-root", text: "Final combined summary" });
      return { stopReason: "end_turn" };
    }
  };

  const registry = new TurnRegistry();
  const deps = {
    director: { hostFor: () => host },
    ctx: { agents: { get: () => agent }, sessions: service },
    turnRegistry: registry
  };

  // Step 1: emits parent tool calls (sub-a, sub-b, parent-grep)
  const step1 = [];
  for await (const c of streamTurn({ provider: "agy", sessionId: "dsh-parent", messages: [{ role: "user", content: "audit" }] }, deps)) {
    step1.push(c);
  }
  assert.equal(step1.at(-1).reason.kind, "tool-calls");
  const emittedCalls = step1.filter((c) => c.type === "block-end" && c.block.type === "tool-call").map((c) => c.block);
  const callIds = emittedCalls.map((b) => b.id);
  assert.ok(callIds.includes("sub-a"));
  assert.ok(callIds.includes("sub-b"));
  assert.ok(callIds.includes("parent-grep"), "unattributed parent tool must stay on root timeline");
  assert.ok(!callIds.includes("shared-id"), "child tools must NOT leak to root timeline");

  // Tool executor settles all 3 calls with subagentId metadata
  const batch = await executeAcpToolBatch({
    calls: emittedCalls,
    agent,
    log: { turn: 1, step: 1 }
  }, registry);
  assert.equal(batch.concluded, false);
  const resA = batch.results.find((r) => r.callId === "sub-a").result;
  const resB = batch.results.find((r) => r.callId === "sub-b").result;
  assert.equal(resA.content[0].text, "A report");
  assert.ok(resA.meta && resA.meta.subagentId);
  assert.equal(resB.content[0].text, "B report");
  assert.ok(resB.meta && resB.meta.subagentId);
  assert.notEqual(resA.meta.subagentId, resB.meta.subagentId);

  // Step 2: emits ONLY parent's final answer (NO fake "子智能体 xxx 已完成" duplicate text!)
  const step2 = [];
  for await (const c of streamTurn({ provider: "agy", sessionId: "dsh-parent", messages: [{ role: "user", content: "audit" }] }, deps)) {
    step2.push(c);
  }
  const finalText = step2.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
  assert.equal(finalText, "Final combined summary");
  assert.equal(step2.at(-1).reason.kind, "stop");

  // Verify the two mirrored child sessions got their exact own tool calls (even with identical toolCallId "shared-id"!)
  assert.equal(created.length, 2);
  const sessA = created.find((s) => s.id === resA.meta.subagentId);
  const sessB = created.find((s) => s.id === resB.meta.subagentId);
  assert.ok(sessA.events.some((e) => e.type === "tool/call" && e.data.arguments.includes("/tmp/a.txt")));
  assert.ok(!sessA.events.some((e) => e.type === "tool/call" && e.data.arguments.includes("/tmp/b.txt")));
  assert.ok(sessB.events.some((e) => e.type === "tool/call" && e.data.arguments.includes("/tmp/b.txt")));
  assert.ok(!sessB.events.some((e) => e.type === "tool/call" && e.data.arguments.includes("/tmp/a.txt")));
});

test("End-to-end: upstream 404 retries before tools with original prompt, and mid-turn after tools with continuation prompt", async () => {
  // 1. Pre-tool 404 retries with original prompt
  const seenPre = [];
  const preHost = {
    sessionId: "s1",
    command: "agy",
    loginName: "Antigravity",
    async prompt(input, _c, hooks) {
      seenPre.push(input);
      if (seenPre.length === 1) {
        hooks.onEvent({ type: "text", sessionId: "s1", text: "\n" });
        hooks.onEvent({ type: "text", sessionId: "s1", text: "Agent execution terminated due to error.\n" });
        hooks.onEvent({ type: "text", sessionId: "s1", text: "△ NOT_FOUND (code 404): Requested entity was not found.\nError ID: err-1" });
        return { stopReason: "end_turn" };
      }
      hooks.onEvent({ type: "text", sessionId: "s1", text: "Recovered" });
      return { stopReason: "end_turn" };
    }
  };
  const agent = { id: "s-retry", session: { id: "s-retry", header: { cwd: tmpdir(), agentPreset: "agy" } } };
  const chunks = [];
  for await (const c of streamTurn(
    { provider: "agy", sessionId: "s-retry", messages: [{ role: "user", content: "hi" }] },
    { director: { hostFor: () => preHost }, ctx: { agents: { get: () => agent } }, turnRegistry: new TurnRegistry(), config: { retryBackoffMs: 0, maxPromptAttempts: 3 } }
  )) {
    chunks.push(c);
  }
  assert.equal(seenPre.length, 2);
  assert.equal(seenPre[1][0].text, "hi");
  assert.equal(chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join(""), "Recovered");
  assert.equal(chunks.at(-1).reason.kind, "stop");

  // 2. Mid-turn 404 AFTER tools auto-retries with continuation prompt (never repeats original prompt)
  const seenMid = [];
  const midHost = {
    sessionId: "s2",
    command: "agy",
    loginName: "Antigravity",
    async prompt(input, _c, hooks) {
      seenMid.push(input);
      if (seenMid.length === 1) {
        hooks.onEvent({
          type: "tool", sessionId: "s2", toolCallId: "rd-1", name: "read",
          status: "completed", rawInput: { file_path: "/tmp/a.js" }, rawOutput: "ok"
        });
        hooks.onEvent({ type: "text", sessionId: "s2", text: "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n" });
        return { stopReason: "end_turn" };
      }
      hooks.onEvent({ type: "text", sessionId: "s2", text: "Continued seamlessly" });
      return { stopReason: "end_turn" };
    }
  };
  const midAgent = { id: "s-mid", session: { id: "s-mid", header: { cwd: tmpdir(), agentPreset: "agy" } } };
  const midRegistry = new TurnRegistry();
  const midDeps = {
    director: { hostFor: () => midHost },
    ctx: { agents: { get: () => midAgent } },
    turnRegistry: midRegistry,
    config: { retryBackoffMs: 0, maxPromptAttempts: 3 }
  };
  const step1 = [];
  for await (const c of streamTurn({ provider: "agy", sessionId: "s-mid", messages: [{ role: "user", content: "inspect files" }] }, midDeps)) {
    step1.push(c);
  }
  assert.equal(step1.at(-1).reason.kind, "tool-calls");
  const calls1 = step1.filter((c) => c.type === "block-end" && c.block.type === "tool-call").map((c) => c.block);
  const batch1 = await executeAcpToolBatch({ calls: calls1, agent: midAgent, log: { turn: 1, step: 1 } }, midRegistry);
  assert.equal(batch1.concluded, false);

  const step2 = [];
  for await (const c of streamTurn({ provider: "agy", sessionId: "s-mid", messages: [{ role: "user", content: "inspect files" }, { role: "tool", content: "ok" }] }, midDeps)) {
    step2.push(c);
  }
  assert.equal(seenMid.length, 2);
  assert.notEqual(seenMid[1][0].text, "inspect files", "mid-turn retry must send continuation prompt instead of repeating original prompt");
  assert.match(seenMid[1][0].text, /Continue/i);
  assert.equal(step2.filter((c) => c.type === "text-delta").map((c) => c.text).join(""), "Continued seamlessly");
  assert.equal(step2.at(-1).reason.kind, "stop");
  const thoughts = step2.filter((c) => c.type === "reasoning-delta").map((c) => c.text).join("");
  assert.match(thoughts, /404 NOT_FOUND.*自动续接重试/);
});

test("End-to-end: upstream retry caps at max attempts, skips non-retryable 401/400, recovers RPC 404, and cancels cleanly during backoff", async () => {
  // 1. Exhausted 404 retries report retry count
  let failCalls = 0;
  const always404 = {
    sessionId: "s-fail",
    command: "agy",
    loginName: "Antigravity",
    async prompt(_i, _c, hooks) {
      failCalls += 1;
      hooks.onEvent({ type: "text", sessionId: "s-fail", text: "⚠ NOT_FOUND (code 404): Requested entity was not found." });
      return { stopReason: "end_turn" };
    }
  };
  const agentFail = { id: "s-fail", session: { id: "s-fail", header: { cwd: tmpdir(), agentPreset: "agy" } } };
  const failChunks = [];
  for await (const c of streamTurn(
    { provider: "agy", sessionId: "s-fail", messages: [{ role: "user", content: "go" }] },
    { director: { hostFor: () => always404 }, ctx: { agents: { get: () => agentFail } }, turnRegistry: new TurnRegistry(), config: { retryBackoffMs: 0, maxPromptAttempts: 3 } }
  )) {
    failChunks.push(c);
  }
  assert.equal(failCalls, 3);
  assert.equal(failChunks.at(-1).reason.kind, "error");
  assert.match(failChunks.at(-1).reason.failure.message, /404 NOT_FOUND.*已自动重试 2 次仍失败/);

  // 2. Non-retryable 401 does NOT retry
  let authCalls = 0;
  const authHost = {
    sessionId: "s-auth",
    command: "agy",
    loginName: "Antigravity",
    async prompt(_i, _c, hooks) {
      authCalls += 1;
      hooks.onEvent({ type: "text", sessionId: "s-auth", text: "⚠ UNAUTHENTICATED (code 401): token expired" });
      return { stopReason: "end_turn" };
    }
  };
  const agentAuth = { id: "s-auth", session: { id: "s-auth", header: { cwd: tmpdir(), agentPreset: "agy" } } };
  const authChunks = [];
  for await (const c of streamTurn(
    { provider: "agy", sessionId: "s-auth", messages: [{ role: "user", content: "go" }] },
    { director: { hostFor: () => authHost }, ctx: { agents: { get: () => agentAuth } }, turnRegistry: new TurnRegistry(), config: { retryBackoffMs: 0, maxPromptAttempts: 3 } }
  )) {
    authChunks.push(c);
  }
  assert.equal(authCalls, 1);
  assert.equal(authChunks.at(-1).reason.kind, "error");
  assert.match(authChunks.at(-1).reason.failure.message, /401 UNAUTHENTICATED.*本轮已中止/);

  // 3. Transient RPC transport 404 error recovers automatically
  let rpcCalls = 0;
  const rpcHost = {
    sessionId: "s-rpc",
    command: "agy",
    loginName: "Antigravity",
    async prompt(_i, _c, hooks) {
      rpcCalls += 1;
      if (rpcCalls === 1) {
        throw new Error("generating and executing: transport error (NotFound, HTTP 404): Requested entity was not found.");
      }
      hooks.onEvent({ type: "text", sessionId: "s-rpc", text: "RPC recovered" });
      return { stopReason: "end_turn" };
    }
  };
  const agentRpc = { id: "s-rpc", session: { id: "s-rpc", header: { cwd: tmpdir(), agentPreset: "agy" } } };
  const rpcChunks = [];
  for await (const c of streamTurn(
    { provider: "agy", sessionId: "s-rpc", messages: [{ role: "user", content: "go" }] },
    { director: { hostFor: () => rpcHost }, ctx: { agents: { get: () => agentRpc } }, turnRegistry: new TurnRegistry(), config: { retryBackoffMs: 0, maxPromptAttempts: 3 } }
  )) {
    rpcChunks.push(c);
  }
  assert.equal(rpcCalls, 2);
  assert.equal(rpcChunks.filter((c) => c.type === "text-delta").map((c) => c.text).join(""), "RPC recovered");
  assert.equal(rpcChunks.at(-1).reason.kind, "stop");

  // 4. Aborting during backoff stops immediately without firing retry
  let abortCalls = 0;
  const ac = new AbortController();
  const abortHost = {
    sessionId: "s-abort",
    command: "agy",
    loginName: "Antigravity",
    async prompt(_i, _c, hooks) {
      abortCalls += 1;
      hooks.onEvent({ type: "text", sessionId: "s-abort", text: "⚠ NOT_FOUND (code 404): Requested entity was not found." });
      setTimeout(() => ac.abort(), 15);
      return { stopReason: "end_turn" };
    }
  };
  const agentAbort = { id: "s-abort", session: { id: "s-abort", header: { cwd: tmpdir(), agentPreset: "agy" } } };
  const abortChunks = [];
  for await (const c of streamTurn(
    { provider: "agy", sessionId: "s-abort", signal: ac.signal, messages: [{ role: "user", content: "go" }] },
    { director: { hostFor: () => abortHost }, ctx: { agents: { get: () => agentAbort } }, turnRegistry: new TurnRegistry(), config: { retryBackoffMs: 500, maxPromptAttempts: 3 } }
  )) {
    abortChunks.push(c);
  }
  assert.equal(abortCalls, 1);
  assert.equal(abortChunks.at(-1).reason.kind, "aborted");

  // 5. Default config disables automatic retry (maxPromptAttempts defaults to 1)
  let defaultCalls = 0;
  const defaultHost = {
    sessionId: "s-default-no-retry",
    command: "agy",
    loginName: "Antigravity",
    async prompt(_i, _c, hooks) {
      defaultCalls += 1;
      hooks.onEvent({ type: "text", sessionId: "s-default-no-retry", text: "⚠ NOT_FOUND (code 404): Requested entity was not found." });
      return { stopReason: "end_turn" };
    }
  };
  const agentDefault = { id: "s-default-no-retry", session: { id: "s-default-no-retry", header: { cwd: tmpdir(), agentPreset: "agy" } } };
  const defaultChunks = [];
  for await (const c of streamTurn(
    { provider: "agy", sessionId: "s-default-no-retry", messages: [{ role: "user", content: "go" }] },
    { director: { hostFor: () => defaultHost }, ctx: { agents: { get: () => agentDefault } }, turnRegistry: new TurnRegistry(), config: { retryBackoffMs: 0 } }
  )) {
    defaultChunks.push(c);
  }
  assert.equal(defaultCalls, 1);
  assert.equal(defaultChunks.at(-1).reason.kind, "error");
  assert.match(defaultChunks.at(-1).reason.failure.message, /404 NOT_FOUND.*本轮已中止/);
});

test("HTTP loopback guard & web client directoryFor proxy memoization", () => {
  const sock = { remoteAddress: "127.0.0.1" };
  assert.equal(loopbackRequest({ method: "GET", headers: { host: "127.0.0.1:3080", "sec-fetch-site": "same-origin" }, socket: sock }), true);
  assert.equal(loopbackRequest({ method: "GET", headers: { host: "127.0.0.1:3080", "sec-fetch-site": "cross-site" }, socket: sock }), false);
  assert.equal(loopbackRequest({ method: "POST", headers: { host: "127.0.0.1:3080", "sec-fetch-site": "same-origin" }, socket: sock }), false);

  let loaded;
  const sandbox = {
    window: { __ModuleLoader__: { load(spec) { loaded = spec.factory(); } } },
    console, URL, Proxy, Reflect, Set, WeakMap, Object, Array, Number, String, decodeURIComponent, encodeURIComponent
  };
  vm.runInNewContext(readFileSync(new URL("../src/client.js", import.meta.url), "utf8"), sandbox);
  const rawDir = {
    store: { getSnapshot: () => ({ status: "ready", groups: [], failures: [], current: null }), subscribe: () => () => {} },
    load: async () => ({ status: "ready", groups: [], failures: [], current: null }),
    select: async () => ({ ok: true })
  };
  const models = { directoryFor: () => rawDir };
  loaded.bindScopedModelDirectories({ modelDirectories: models, sessions: {} });
  const w1 = models.directoryFor("s1");
  const w2 = models.directoryFor("s1");
  assert.equal(w1, w2);
  assert.equal(w1.store, w2.store);

  // Background catalog reload ("loading") must not flash loading state when scoped groups/failures already exist.
  let rawSnap = {
    status: "loading",
    groups: [{ id: "glm", models: [{ id: "glm-5.4" }] }],
    failures: [],
    current: { provider: "glm", model: "glm-5.4" }
  };
  const scopedDir = {
    store: { getSnapshot: () => rawSnap, subscribe: () => () => {} },
    load: async () => rawSnap,
    select: async () => ({ ok: true })
  };
  const models2 = { directoryFor: () => scopedDir };
  const sessions2 = {
    binding: () => ({
      session: {
        projections: {
          faceOf: () => ({ getSnapshot: () => "glm", subscribe: () => () => {} })
        }
      }
    })
  };
  loaded.bindScopedModelDirectories({ modelDirectories: models2, sessions: sessions2 });
  const snapLoading = models2.directoryFor("s2").store.getSnapshot();
  assert.equal(snapLoading.status, "ready");
  assert.equal(snapLoading.groups.length, 1);
  assert.equal(snapLoading.routable, true);
});

test("web client registers composer live stats, settings updates & header badge slots with React", () => {
  let factory;
  const loadSandbox = {
    window: { __ModuleLoader__: { load(spec) { factory = spec.factory; } } },
    console, URL, Proxy, Reflect, Set, WeakMap, Object, Array, Number, String, decodeURIComponent, encodeURIComponent,
    setTimeout, clearTimeout, setInterval, clearInterval
  };
  vm.runInNewContext(readFileSync(new URL("../src/client.js", import.meta.url), "utf8"), loadSandbox);

  const mockReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (init) => [typeof init === "function" ? init() : init, () => {}],
    useEffect: () => {},
    useRef: (v) => ({ current: v })
  };
  const mod = factory((id) => (id === "react" ? mockReact : null));

  assert.equal(mod.LIVE_STATS_PATH, "/plugins/dsh-acp-client/live-stats");
  assert.equal(mod.UPDATES_PATH, "/plugins/dsh-acp-client/updates");
  assert.equal(mod.UPDATES_CHECK_PATH, "/plugins/dsh-acp-client/updates/check");
  assert.equal(mod.UPDATES_APPLY_PATH, "/plugins/dsh-acp-client/updates/apply");
  assert.equal(mod.formatTps(42.34), "42");
  assert.equal(mod.formatTps(4.36), "4.4");
  assert.equal(mod.formatCompactTokens(15400), "15.4K");

  assert.equal(mod.computeRollupSessionTps(null), null);
  assert.equal(mod.computeRollupSessionTps({ steps: 3, llmMs: 20000, decodeMs: 0, decodeTokens: 0 }), null);
  // Multi-step agy session: 14,467 output tokens across 33 steps / 331,681ms LLM time (native decodeMs only 35,291ms -> 410 tok/s).
  assert.equal(
    mod.computeRollupSessionTps({ steps: 33, llmMs: 331681, decodeMs: 35291, decodeTokens: 14467 }),
    51.3
  );
  // Single-step streaming session with short TTFT keeps exact decodeMs.
  assert.equal(
    mod.computeRollupSessionTps({ steps: 1, llmMs: 5000, decodeMs: 4200, decodeTokens: 210 }),
    50
  );
  // Per-step usage session: actual summed TTFT reconstructs exact decode wall time (matches DSH decodeMs).
  assert.equal(
    mod.computeRollupSessionTps({
      steps: 68, llmMs: 589685, ttftMs: 117362, ttftSteps: 69, decodeMs: 472323, decodeTokens: 87350
    }),
    184.9
  );
  // Rollup-only provider: decodeMs covers just the final step, so use llmMs - ttftMs across all steps.
  assert.equal(
    mod.computeRollupSessionTps({
      steps: 33, llmMs: 331681, ttftMs: 30000, ttftSteps: 33, decodeMs: 35291, decodeTokens: 14467
    }),
    48
  );
  // Steps without a recorded first token fall back to the per-step prefill estimate.
  assert.equal(
    mod.computeRollupSessionTps({
      steps: 10, llmMs: 100000, ttftMs: 12000, ttftSteps: 8, decodeMs: 10000, decodeTokens: 10000
    }),
    117.6
  );
  // Hidden reasoning / buffered tool-call steps fold generation into ttftMs, leaving an implausibly high raw TPS.
  assert.equal(
    mod.computeRollupSessionTps({
      steps: 20, llmMs: 138985, ttftMs: 130073, ttftSteps: 20, decodeMs: 6487, decodeTokens: 9183
    }),
    84.3
  );
  // Normal slow-TTFT step with plausible decode speed keeps llmMs - ttftMs.
  assert.equal(
    mod.computeRollupSessionTps({
      steps: 1, llmMs: 10000, ttftMs: 8000, ttftSteps: 1, decodeMs: 2000, decodeTokens: 200
    }),
    100
  );
  // Burst / folded-ttft step with avgTtftMs <= 3000ms or rawInferredMs >= 25% of llmMs still guards against 1000+ tok/s spikes.
  const spiked = mod.computeRollupSessionTps({
    steps: 1, llmMs: 4000, ttftMs: 2800, ttftSteps: 1, decodeMs: 200, decodeTokens: 1500
  });
  assert.ok(spiked < 700, `expected burst rollup spike to fall back to estimatedMs, got ${spiked}`);
  assert.equal(
    mod.selectAcpDisplayTps({ isRollup: true, running: true, liveRunningTps: 120, sessionTps: 179 }),
    120
  );
  assert.equal(
    mod.selectAcpDisplayTps({ isRollup: true, running: true, liveRunningTps: null, sessionTps: 179 }),
    179
  );
  assert.equal(
    mod.selectAcpDisplayTps({ isRollup: true, running: false, sessionTps: 184.9, liveTps: 170 }),
    184.9
  );
  assert.equal(
    mod.selectAcpDisplayTps({ isRollup: false, running: true, liveTps: 88 }),
    88
  );
  assert.equal(mod.replaceTpsInText("1 轮 · 5 步 · 532.2 tok/s", "~51 tok/s"), "1 轮 · 5 步 · ~51 tok/s");
  assert.equal(mod.replaceTpsInText("2 turns · 18 steps · 3,133.1 tok/s", "~177 tok/s"), "2 turns · 18 steps · ~177 tok/s");
  assert.equal(mod.replaceTpsInText("1 轮 · 5 步 · ~51 tok/s", "~55 tok/s"), "1 轮 · 5 步 · ~55 tok/s");
  assert.equal(mod.replaceTpsInText("1 轮 · 5 步", "~51 tok/s"), "1 轮 · 5 步");

  assert.deepEqual({ ...mod.shouldShowLiveStats("codebuddy", null, null) }, { showSpeed: true, showContext: true });
  assert.deepEqual({ ...mod.shouldShowLiveStats("claude", { decodeMs: 500 }, { projectedTokens: 1000, contextWindow: 200000 }) }, {
    showSpeed: false,
    showContext: false
  });
  assert.deepEqual({ ...mod.shouldShowLiveStats("agy", { decodeMs: 500 }, { projectedTokens: 816045, contextWindow: 1048576 }) }, {
    showSpeed: true,
    showContext: true
  });
  assert.deepEqual({ ...mod.shouldShowLiveStats("grok", { decodeMs: 500 }, { projectedTokens: 200000, contextWindow: 256000 }) }, {
    showSpeed: true,
    showContext: true
  });
  assert.deepEqual({ ...mod.shouldShowLiveStats("default", null, null) }, { showSpeed: false, showContext: false });

  assert.equal(mod.langFromCtx({ locale: { getSnapshot: () => ({ active: "en" }) } }), "en");
  assert.equal(mod.langFromCtx({ locale: { getSnapshot: () => ({ active: "en-US" }) } }), "en");
  assert.equal(mod.langFromCtx({ locale: { getSnapshot: () => ({ active: "zh" }) } }), "zh");
  assert.equal(mod.langFromCtx({ locale: { getSnapshot: () => ({ id: "en" }) } }), "en");
  assert.equal(mod.langFromCtx({}), "zh");

  const registered = [];
  const effects = [];
  const slots = {
    inject(slotName, fn) {
      return fn();
    },
    register(meta, component) {
      registered.push({ meta, component });
      return () => {};
    }
  };
  const fakeCtx = {
    inject(deps, cb) {
      if (deps.includes("slots")) cb({ get: (k) => (k === "slots" ? slots : undefined), slots });
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === "function") effects.push(cleanup);
    }
  };

  mod.apply(fakeCtx);
  assert.deepEqual(
    registered.map((r) => `${r.meta.name}:${r.meta.id || r.meta.key}`),
    [
      "conversation.composer.dock:acp-live-stats",
      "plugins.bundle.config:dsh-acp-client",
      "conversation.session.header.utilities:acp-quota",
      "conversation.session.header.utilities:acp-update-badge"
    ]
  );
  for (const stop of effects) stop();
});

test("AcpLiveStatsPill patches activity text, aria-label, and portal dialog for agy even when /live-stats is null", () => {
  let factory;
  const activityTextNode = { nodeValue: "409.9 tok/s" };
  const dialogTextNode = { nodeValue: "409.9 tok/s" };
  const buttonAttrs = new Map([
    ["aria-label", "9 轮 · 33 步 · 409.9 tok/s"],
    ["aria-expanded", "true"]
  ]);
  const activityBtn = {
    getAttribute: (k) => buttonAttrs.get(k) ?? null,
    setAttribute: (k, v) => buttonAttrs.set(k, String(v))
  };
  const dialogPanel = { style: { positionAnchor: "--stat-a" } };
  const dialogList = {
    _textNodes: [dialogTextNode],
    closest: (sel) => (sel === '[role="dialog"]' ? dialogPanel : null)
  };
  const activityEl = {
    style: { anchorName: "--stat-a" },
    _textNodes: [{ nodeValue: "9 轮 · 33 步" }, activityTextNode],
    querySelector: (sel) => {
      if (sel === "button[aria-label]" || sel === 'button[aria-expanded="true"]') return activityBtn;
      return null;
    }
  };
  const dockEl = {
    querySelector: (sel) => (sel === '[data-composer-stat="activity"]' ? activityEl : null)
  };
  const rootAttrs = new Map();
  const rootEl = {
    closest: (sel) => (sel === "[data-composer-dock]" ? dockEl : null),
    setAttribute: (k, v) => rootAttrs.set(k, String(v)),
    removeAttribute: (k) => rootAttrs.delete(k)
  };
  const mockDocument = {
    body: {},
    createTreeWalker: (container) => {
      let i = 0;
      const list = container._textNodes || [];
      return { nextNode: () => (i < list.length ? list[i++] : null) };
    },
    querySelectorAll: (sel) => (sel === "[data-session-stats-details]" ? [dialogList] : [])
  };

  const loadSandbox = {
    window: { __ModuleLoader__: { load(spec) { factory = spec.factory; } } },
    document: mockDocument,
    console, URL, Proxy, Reflect, Set, WeakMap, Object, Array, Number, String, decodeURIComponent, encodeURIComponent,
    setTimeout, clearTimeout, setInterval, clearInterval
  };
  vm.runInNewContext(readFileSync(new URL("../src/client.js", import.meta.url), "utf8"), loadSandbox);

  const effectFns = [];
  const refs = [];
  let refCursor = 0;
  const mockReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (init) => [typeof init === "function" ? init() : init, () => {}],
    useEffect: (fn) => { effectFns.push(fn); },
    useRef: (v) => {
      if (!refs[refCursor]) refs[refCursor] = { current: v };
      return refs[refCursor++];
    }
  };
  const mod = factory((id) => (id === "react" ? mockReact : null));

  let AcpLiveStatsPill;
  const slots = {
    inject: (_name, fn) => fn(),
    register: (meta, comp) => {
      if (meta.id === "acp-live-stats") AcpLiveStatsPill = comp;
      return () => {};
    }
  };
  mod.apply({
    inject: (deps, cb) => {
      if (deps.includes("slots")) cb({ get: (k) => (k === "slots" ? slots : undefined), slots });
    }
  });
  assert.equal(typeof AcpLiveStatsPill, "function");

  // Historical agy session: stats is null (no /live-stats response), only persisted sessionStats exists.
  const vnode = AcpLiveStatsPill({
    sessionId: "sess-hist-agy",
    useProjection: (key) => {
      if (key === "agentPreset") return "agy";
      if (key === "sessionStats") return { turns: 9, steps: 33, llmMs: 331681, decodeMs: 35291, decodeTokens: 14467 };
      return undefined;
    },
    useSession: () => false
  });
  assert.ok(vnode, "AcpLiveStatsPill must render for settled agy session even when /live-stats is null");
  assert.equal(vnode.props["data-acp-live-stats"], "true");

  // Bind mounted rootRef and run effects.
  vnode.props.ref.current = rootEl;
  const cleanups = effectFns.map((fn) => fn()).filter((c) => typeof c === "function");

  assert.equal(activityTextNode.nodeValue, "~51 tok/s");
  assert.equal(buttonAttrs.get("aria-label"), "9 轮 · 33 步 · ~51 tok/s");
  assert.equal(dialogTextNode.nodeValue, "~51 tok/s");
  assert.equal(rootAttrs.get("data-acp-tps-inlined"), "true");

  // Unmount cleanup restores original DOM values cleanly.
  for (const cleanup of cleanups) cleanup();
  assert.equal(activityTextNode.nodeValue, "409.9 tok/s");
  assert.equal(buttonAttrs.get("aria-label"), "9 轮 · 33 步 · 409.9 tok/s");
  assert.equal(dialogTextNode.nodeValue, "409.9 tok/s");
  assert.equal(rootAttrs.has("data-acp-tps-inlined"), false);
});

test("End-to-end: ACP v1 _meta.parentToolCallId (CodeBuddy/Claude) routes concurrent subagents + child permissions cleanly", async () => {
  const { created, service } = createFakeSessions();
  const parentSession = { id: "dsh-v1", header: { cwd: tmpdir(), agentPreset: "codebuddy" }, append() { return { seq: 1 }; } };
  const agent = { id: "dsh-v1", session: parentSession };
  const approvalReasons = [];
  const resolvedPerms = [];

  const host = {
    sessionId: "v1-root",
    command: "codebuddy",
    loginName: "CodeBuddy",
    async resolvePermission(payload) { resolvedPerms.push(payload); },
    async prompt(_input, _cwd, hooks) {
      hooks.onEvent({ type: "tool", sessionId: "v1-root", toolCallId: "agent-1", name: "Agent", title: "Explore Auth", status: "in_progress", rawInput: { description: "Explore Auth" } });
      hooks.onEvent({ type: "tool", sessionId: "v1-root", toolCallId: "agent-2", name: "Agent", title: "Explore DB", status: "in_progress", rawInput: { description: "Explore DB" } });
      hooks.onEvent({ type: "tool", sessionId: "v1-root", parentToolCallId: "agent-1", toolCallId: "c1", name: "read", status: "completed", rawInput: { file_path: "/tmp/auth.ts" }, rawOutput: "auth" });
      hooks.onEvent({ type: "tool", sessionId: "v1-root", parentToolCallId: "agent-2", toolCallId: "c2", name: "read", status: "completed", rawInput: { file_path: "/tmp/db.ts" }, rawOutput: "db" });
      hooks.onEvent({
        type: "permission",
        id: "p1",
        sessionId: "v1-root",
        parentToolCallId: "agent-1",
        toolCallId: "c1",
        title: "Run bash",
        options: [{ optionId: "ok", name: "Allow", kind: "allow_once" }]
      });
      hooks.onEvent({ type: "tool", sessionId: "v1-root", toolCallId: "agent-1", status: "completed", rawOutput: "Auth OK" });
      hooks.onEvent({ type: "tool", sessionId: "v1-root", toolCallId: "agent-2", status: "completed", rawOutput: "DB OK" });
      return { stopReason: "end_turn" };
    }
  };

  const registry = new TurnRegistry();
  const ctx = {
    agents: { get: () => agent },
    sessions: service,
    approval: {
      async request(req) {
        approvalReasons.push(req.reason);
        return "allowed-once";
      }
    }
  };
  const step1 = [];
  for await (const c of streamTurn(
    { provider: "codebuddy", sessionId: "dsh-v1", messages: [{ role: "user", content: "check" }] },
    { director: { hostFor: () => host }, ctx, turnRegistry: registry }
  )) {
    step1.push(c);
  }
  const calls = step1.filter((c) => c.type === "block-end" && c.block.type === "tool-call").map((c) => c.block);
  assert.deepEqual(calls.map((c) => c.id).sort(), ["agent-1", "agent-2"]);

  const batch = await executeAcpToolBatch({ calls, agent, log: { turn: 1, step: 1 } }, registry);
  assert.equal(batch.concluded, true);
  assert.equal(created.length, 2);
  assert.ok(approvalReasons[0].includes("[Subagent: Explore Auth]"));
  assert.equal(resolvedPerms.length, 1);
  assert.equal(resolvedPerms[0].decision, "allow-once");
});

test("Cordis plugin apply() mounts llm, webServer, and agents cleanly without touching ctx.subagents", () => {
  const injected = [];
  const effects = [];
  const provided = {};
  const ctx = {
    reflect: { provide: (k, v) => { provided[k] = v; } },
    effect: (fn) => { const d = fn(); if (typeof d === "function") effects.push(d); },
    inject: (deps) => { injected.push(...deps); },
    emit: () => {}
  };
  apply(ctx, { reloadGraceMs: 0 });
  assert.ok(provided.acpModelScope);
  assert.deepEqual(injected.sort(), ["agentPresets", "agents", "compaction", "llm", "webServer"]);
  assert.ok(!injected.includes("subagents"), "must not register fake startActivation provider");
  for (const dispose of effects) dispose();
});

test("End-to-end: agy invoke_subagent (PascalCase Role/Prompt/TypeName) & update_steps map to official DSH subagent + todo_write", async () => {
  const { created, service } = createFakeSessions();
  const parentEvents = [];
  const parentSession = {
    id: "dsh-agy",
    header: { cwd: tmpdir(), agentPreset: "agy" },
    append(type, data) { parentEvents.push({ type, data }); return { seq: parentEvents.length }; }
  };
  const agent = { id: "dsh-agy", session: parentSession };

  const host = {
    sessionId: "agy-root",
    command: "agy",
    loginName: "Antigravity",
    async prompt(_input, _cwd, hooks) {
      hooks.onEvent({
        type: "tool",
        sessionId: "agy-root",
        toolCallId: "steps-1",
        name: "update_steps",
        title: "Run update_steps",
        status: "completed",
        rawInput: {
          steps: [
            { status: "in_progress", title: "Review code quality" },
            { status: "pending", title: "Summarize findings" }
          ]
        }
      });
      hooks.onEvent({
        type: "tool",
        sessionId: "agy-root",
        toolCallId: "inv-1",
        name: "invoke_subagent",
        title: "Run invoke_subagent",
        status: "in_progress",
        rawInput: {
          Prompt: "Review dsh-ai-news architecture and bugs",
          Role: "Code Quality Reviewer",
          TypeName: "research"
        }
      });
      hooks.onEvent({
        type: "tool",
        sessionId: "agy-root",
        toolCallId: "inv-2",
        name: "invoke_subagent",
        title: "Run invoke_subagent",
        status: "in_progress",
        rawInput: {
          Prompt: "Review security and performance",
          Role: "Security & Performance Reviewer",
          TypeName: "research"
        }
      });
      hooks.onEvent({ type: "tool", sessionId: "agy-root", toolCallId: "inv-1", status: "completed", rawOutput: "Quality OK" });
      hooks.onEvent({ type: "tool", sessionId: "agy-root", toolCallId: "inv-2", status: "completed", rawOutput: "Security OK" });
      return { stopReason: "end_turn" };
    }
  };

  const registry = new TurnRegistry();
  const deps = {
    director: { hostFor: () => host },
    ctx: { agents: { get: () => agent }, sessions: service },
    turnRegistry: registry
  };

  const step1 = [];
  for await (const c of streamTurn({ provider: "agy", sessionId: "dsh-agy", messages: [{ role: "user", content: "review" }] }, deps)) {
    step1.push(c);
  }
  const calls = step1.filter((c) => c.type === "block-end" && c.block.type === "tool-call").map((c) => c.block);
  const todoCall = calls.find((c) => c.id === "steps-1");
  const sub1 = calls.find((c) => c.id === "inv-1");
  const sub2 = calls.find((c) => c.id === "inv-2");

  assert.equal(todoCall.name, "todo_write");
  assert.equal(JSON.parse(todoCall.arguments).todos.length, 2);

  assert.equal(sub1.name, "subagent");
  assert.equal(JSON.parse(sub1.arguments).description, "Code Quality Reviewer");
  assert.equal(JSON.parse(sub1.arguments).prompt, "Review dsh-ai-news architecture and bugs");

  assert.equal(sub2.name, "subagent");
  assert.equal(JSON.parse(sub2.arguments).description, "Security & Performance Reviewer");

  const batch = await executeAcpToolBatch({ calls, agent, log: { turn: 1, step: 1 } }, registry);
  const r1 = batch.results.find((r) => r.callId === "inv-1").result;
  const r2 = batch.results.find((r) => r.callId === "inv-2").result;
  assert.ok(r1.meta && r1.meta.subagentId);
  assert.ok(r2.meta && r2.meta.subagentId);
  assert.notEqual(r1.meta.subagentId, r2.meta.subagentId);
  assert.equal(created.length, 2);
  assert.equal(parentEvents.filter((e) => e.type === "subagent/catalog").length, 2);
});

test("End-to-end: session-scoped SubagentRouter carryover reuses child mirror across turns", async () => {
  const { created, service } = createFakeSessions();
  const parentSession = { id: "dsh-carry", header: { cwd: tmpdir(), agentPreset: "agy" }, append() { return { seq: 1 }; } };
  const agent = { id: "dsh-carry", session: parentSession };
  const director = new AcpDirector({ idleTtlMs: 0 });
  const sharedRouter = director.routerFor("dsh-carry", "agy");

  let turnNum = 0;
  const host = {
    sessionId: "acp-root-carry",
    command: "agy",
    loginName: "Antigravity",
    async prompt(_input, _cwd, hooks) {
      turnNum += 1;
      if (turnNum === 1) {
        hooks.onEvent({ type: "subagent", sessionId: "acp-root-carry", childSessionId: "child-reuse", hasTitle: true, title: "Persistent Worker", hasState: true, status: "running" });
        hooks.onEvent({ type: "text", sessionId: "child-reuse", text: "Turn 1 work" });
        hooks.onEvent({ type: "subagent_state", sessionId: "child-reuse", status: "done" });
      } else {
        hooks.onEvent({ type: "session_message", senderSessionId: "acp-root-carry", recipientSessionId: "child-reuse", text: "Follow-up task" });
        hooks.onEvent({ type: "text", sessionId: "child-reuse", text: "Turn 2 work" });
        hooks.onEvent({ type: "subagent_state", sessionId: "child-reuse", status: "done" });
      }
      return { stopReason: "end_turn" };
    }
  };

  const registry = new TurnRegistry();
  const deps = {
    director: { hostFor: () => host, routerFor: () => sharedRouter },
    ctx: { agents: { get: () => agent }, sessions: service },
    turnRegistry: registry
  };

  // Turn 1
  const t1Step1 = [];
  for await (const c of streamTurn({ provider: "agy", sessionId: "dsh-carry", messages: [{ role: "user", content: "first" }] }, deps)) t1Step1.push(c);
  const t1Calls = t1Step1.filter((c) => c.type === "block-end" && c.block.type === "tool-call").map((c) => c.block);
  await executeAcpToolBatch({ calls: t1Calls, agent, log: { turn: 1, step: 1 } }, registry);

  // Turn 2 reuses the SAME child session (still only 1 mirrored child session, now with 2 turns!)
  for await (const _ of streamTurn({ provider: "agy", sessionId: "dsh-carry", messages: [{ role: "user", content: "second" }] }, deps)) {}

  assert.equal(created.length, 1, "carryover must reuse existing child session instead of duplicating");
  const childTurnStarts = created[0].events.filter((e) => e.type === "turn/start");
  assert.equal(childTurnStarts.length, 2);
  director.dispose();
});

test("End-to-end: weak-title guard holds split-frame subagent briefly until rich label arrives", async () => {
  const { service } = createFakeSessions();
  const parentSession = { id: "dsh-weak", header: { cwd: tmpdir(), agentPreset: "agy" }, append() { return { seq: 1 }; } };
  const agent = { id: "dsh-weak", session: parentSession };

  const host = {
    sessionId: "root-weak",
    command: "agy",
    loginName: "Antigravity",
    async prompt(_input, _cwd, hooks) {
      // Frame 1: weak title, no rawInput yet
      hooks.onEvent({ type: "tool", sessionId: "root-weak", toolCallId: "split-1", name: "invoke_subagent", title: "Run invoke_subagent", status: "in_progress" });
      // Frame 2 arrives 20ms later with rich Role
      await new Promise((r) => setTimeout(r, 20));
      hooks.onEvent({ type: "tool", sessionId: "root-weak", toolCallId: "split-1", rawInput: { Role: "Split Reviewer", Prompt: "Check" }, status: "completed", rawOutput: "Done" });
      return { stopReason: "end_turn" };
    }
  };

  const registry = new TurnRegistry();
  const deps = {
    director: { hostFor: () => host },
    ctx: { agents: { get: () => agent }, sessions: service },
    turnRegistry: registry
  };
  const step1 = [];
  for await (const c of streamTurn({ provider: "agy", sessionId: "dsh-weak", messages: [{ role: "user", content: "split" }] }, deps)) step1.push(c);
  const call = step1.find((c) => c.type === "block-end" && c.block.type === "tool-call").block;
  assert.equal(call.name, "subagent");
  assert.equal(JSON.parse(call.arguments).description, "Split Reviewer");
  await executeAcpToolBatch({ calls: [call], agent, log: { turn: 1, step: 1 } }, registry);
});

test("End-to-end: CodeBuddy streaming partial rawInput waits for status:pending before emitting card, catalog label, and child Read path", async () => {
  const { created, service } = createFakeSessions();
  const parentEvents = [];
  const parentSession = {
    id: "dsh-cb-stream",
    header: { cwd: tmpdir(), agentPreset: "codebuddy" },
    append(type, data) { parentEvents.push({ type, data }); return { seq: parentEvents.length }; }
  };
  const agent = { id: "dsh-cb-stream", session: parentSession };

  const host = {
    sessionId: "cb-root",
    command: "codebuddy",
    loginName: "CodeBuddy",
    async prompt(_input, _cwd, hooks) {
      // Exact CodeBuddy incremental JSON streaming sequence
      hooks.onEvent({ type: "tool", sessionId: "cb-root", toolCallId: "ag-1", name: "Agent", title: "Agent", status: "in_progress", rawInput: {} });
      hooks.onEvent({ type: "tool", sessionId: "cb-root", toolCallId: "ag-1", name: "Agent", rawInput: { description: "读取 package" } });
      hooks.onEvent({ type: "tool", sessionId: "cb-root", toolCallId: "ag-1", name: "Agent", rawInput: { description: "读取 package.json 信息", prompt: "读取当前目录 package.json" } });
      hooks.onEvent({ type: "tool", sessionId: "cb-root", toolCallId: "ag-1", name: "Agent", title: "Explore", status: "pending", rawInput: { description: "读取 package.json 信息", prompt: "读取当前目录 package.json", subagent_type: "Explore" } });

      // Child Read also streams partial file_path before status:pending
      hooks.onEvent({ type: "tool", sessionId: "cb-root", parentToolCallId: "ag-1", toolCallId: "rd-1", name: "Read", title: "Read", status: "in_progress", rawInput: {} });
      hooks.onEvent({ type: "tool", sessionId: "cb-root", parentToolCallId: "ag-1", toolCallId: "rd-1", name: "Read", rawInput: { file_path: "/Users" } });
      hooks.onEvent({ type: "tool", sessionId: "cb-root", parentToolCallId: "ag-1", toolCallId: "rd-1", name: "Read", title: "Read /Users/demo/package.json", status: "pending", rawInput: { file_path: "/Users/demo/package.json" } });
      hooks.onEvent({ type: "tool", sessionId: "cb-root", parentToolCallId: "ag-1", toolCallId: "rd-1", name: "Read", status: "completed", rawOutput: '{"name":"dsh-acp"}' });

      hooks.onEvent({ type: "tool", sessionId: "cb-root", toolCallId: "ag-1", name: "Agent", status: "completed", rawOutput: "name: dsh-acp" });
      return { stopReason: "end_turn" };
    }
  };

  const registry = new TurnRegistry();
  const deps = {
    director: { hostFor: () => host },
    ctx: { agents: { get: () => agent }, sessions: service },
    turnRegistry: registry
  };

  const step1 = [];
  for await (const c of streamTurn({ provider: "codebuddy", sessionId: "dsh-cb-stream", messages: [{ role: "user", content: "read" }] }, deps)) step1.push(c);
  const call = step1.find((c) => c.type === "block-end" && c.block.type === "tool-call").block;
  assert.equal(call.name, "subagent");
  assert.equal(JSON.parse(call.arguments).description, "读取 package.json 信息");
  assert.equal(JSON.parse(call.arguments).prompt, "读取当前目录 package.json");

  await executeAcpToolBatch({ calls: [call], agent, log: { turn: 1, step: 1 } }, registry);

  const cat = parentEvents.find((e) => e.type === "subagent/catalog");
  assert.equal(cat.data.label, "读取 package.json 信息");
  assert.equal(created.length, 1);
  const childRead = created[0].events.find((e) => e.type === "tool/call");
  assert.equal(JSON.parse(childRead.data.arguments).file_path, "/Users/demo/package.json");
});

test("End-to-end: Grok spawn_subagent links child sessionId via exact child user_message prompt (no duplicate catalogs)", async () => {
  const { created, service } = createFakeSessions();
  const parentEvents = [];
  const parentSession = {
    id: "dsh-grok",
    header: { cwd: tmpdir(), agentPreset: "grok" },
    append(type, data) { parentEvents.push({ type, data }); return { seq: parentEvents.length }; }
  };
  const agent = { id: "dsh-grok", session: parentSession };

  const host = {
    sessionId: "grok-root",
    command: "grok",
    loginName: "Grok",
    async prompt(_input, _cwd, hooks) {
      hooks.onEvent({ type: "tool", sessionId: "grok-root", toolCallId: "g-0", name: "spawn_subagent", title: "Read package", status: "in_progress", rawInput: { description: "Read package", prompt: "Prompt A" } });
      hooks.onEvent({ type: "tool", sessionId: "grok-root", toolCallId: "g-1", name: "spawn_subagent", title: "Read readme", status: "in_progress", rawInput: { description: "Read readme", prompt: "Prompt B" } });

      // Grok child sessions announce their prompt via user_message_chunk BEFORE running tools
      hooks.onEvent({ type: "user", sessionId: "grok-child-b", text: "Prompt B" });
      hooks.onEvent({ type: "user", sessionId: "grok-child-a", text: "Prompt A" });

      hooks.onEvent({ type: "tool", sessionId: "grok-child-a", toolCallId: "rf-a", name: "read_file", status: "completed", rawInput: { target_file: "/tmp/package.json" }, rawOutput: "{}" });
      hooks.onEvent({ type: "tool", sessionId: "grok-child-b", toolCallId: "rf-b", name: "read_file", status: "completed", rawInput: { target_file: "/tmp/README.md" }, rawOutput: "# hi" });

      hooks.onEvent({ type: "tool", sessionId: "grok-root", toolCallId: "g-0", status: "completed", rawOutput: "A done\n<subagent_meta>id=grok-child-a</subagent_meta>" });
      hooks.onEvent({ type: "tool", sessionId: "grok-root", toolCallId: "g-1", status: "completed", rawOutput: "B done\n<subagent_meta>id=grok-child-b</subagent_meta>" });
      return { stopReason: "end_turn" };
    }
  };

  const registry = new TurnRegistry();
  const deps = {
    director: { hostFor: () => host },
    ctx: { agents: { get: () => agent }, sessions: service },
    turnRegistry: registry
  };

  const step1 = [];
  for await (const c of streamTurn({ provider: "grok", sessionId: "dsh-grok", messages: [{ role: "user", content: "go" }] }, deps)) step1.push(c);
  const calls = step1.filter((c) => c.type === "block-end" && c.block.type === "tool-call").map((c) => c.block);
  const batch = await executeAcpToolBatch({ calls, agent, log: { turn: 1, step: 1 } }, registry);

  assert.equal(parentEvents.filter((e) => e.type === "subagent/catalog").length, 2, "must not duplicate catalogs");
  assert.equal(created.length, 2, "must not create orphan child mirrors");
  const resA = batch.results.find((r) => r.callId === "g-0").result;
  const sessA = created.find((s) => s.id === resA.meta.subagentId);
  assert.ok(sessA.events.some((e) => e.type === "tool/call" && e.data.arguments.includes("/tmp/package.json")));
});

test("End-to-end: todo_write & ACP plan emit official todo/write events in tool/call -> todo/write -> tool/result order, dedupe redundant plan, and clear on plan_removed", async () => {
  const { created, service } = createFakeSessions();
  const parentEvents = [];
  const parentSession = {
    id: "dsh-todo",
    header: { cwd: tmpdir(), agentPreset: "grok" },
    append(type, data) {
      const seq = parentEvents.length + 1;
      parentEvents.push({ seq, type, data });
      return { seq };
    }
  };
  const agent = { id: "dsh-todo", session: parentSession };

  const host = {
    sessionId: "grok-todo-root",
    command: "grok",
    loginName: "Grok",
    async prompt(_input, _cwd, hooks) {
      // 1. Empty initial frame for todo_write should wait until todos arrive!
      hooks.onEvent({ type: "tool", sessionId: "grok-todo-root", toolCallId: "tw-1", name: "todo_write", title: "Update todo list", status: "in_progress", rawInput: {} });
      hooks.onEvent({
        type: "tool",
        sessionId: "grok-todo-root",
        toolCallId: "tw-1",
        status: "completed",
        rawInput: {
          todos: [
            { content: "Write harness", status: "in-progress", priority: "high" },
            { content: "Write harness", status: "in_progress" }, // duplicate content -> deduped
            { content: "Run tests", status: "pending" }
          ]
        }
      });
      // 2. Identical mirror ACP `plan` notification right after should be deduped!
      hooks.onEvent({
        type: "plan",
        sessionId: "grok-todo-root",
        action: "update",
        planId: "default",
        plan: {
          entries: [
            { content: "Write harness", status: "in_progress", priority: "high" },
            { content: "Run tests", status: "pending" }
          ]
        }
      });
      // 3. Grok search_replace maps to official `edit`
      hooks.onEvent({
        type: "tool",
        sessionId: "grok-todo-root",
        toolCallId: "sr-1",
        name: "search_replace",
        status: "completed",
        rawInput: { file_path: "/tmp/a.js", old_string: "foo", new_string: "bar" }
      });
      // 4. Updated ACP `plan` notification (status changed) -> emitted!
      hooks.onEvent({
        type: "plan",
        sessionId: "grok-todo-root",
        action: "update",
        planId: "default",
        plan: {
          entries: [
            { content: "Write harness", status: "completed" },
            { content: "Run tests", status: "in_progress" }
          ]
        }
      });
      // 5. Subagent with its own todo plan
      hooks.onEvent({ type: "subagent", sessionId: "grok-todo-root", childSessionId: "child-todo", hasTitle: true, title: "Child Planner", hasState: true, status: "running" });
      hooks.onEvent({
        type: "plan",
        sessionId: "child-todo",
        action: "update",
        planId: "default",
        plan: { entries: [{ content: "Inspect file", status: "completed" }] }
      });
      hooks.onEvent({ type: "subagent_state", sessionId: "child-todo", status: "done" });
      // 6. plan_removed clears active plan on root
      hooks.onEvent({ type: "plan", sessionId: "grok-todo-root", action: "remove", planId: "default", plan: null });
      return { stopReason: "end_turn" };
    }
  };

  const registry = new TurnRegistry();
  const deps = {
    director: { hostFor: () => host },
    ctx: { agents: { get: () => agent }, sessions: service },
    turnRegistry: registry
  };

  const allCalls = [];
  const allResults = [];
  let stepNum = 0;
  let concluded = false;
  while (!concluded && stepNum < 6) {
    stepNum += 1;
    const chunks = [];
    const req = stepNum === 1
      ? { provider: "grok", sessionId: "dsh-todo", messages: [{ role: "user", content: "go" }] }
      : { provider: "grok", sessionId: "dsh-todo", messages: [{ role: "user", content: "go" }, { role: "tool", content: "ok" }] };
    for await (const c of streamTurn(req, deps)) chunks.push(c);
    const stepCalls = chunks.filter((c) => c.type === "block-end" && c.block.type === "tool-call").map((c) => c.block);
    allCalls.push(...stepCalls);
    if (stepCalls.length === 0) break;
    const batch = await executeAcpToolBatch({ calls: stepCalls, agent, log: { turn: 1, step: stepNum } }, registry);
    allResults.push(...batch.results);
    concluded = batch.concluded;
  }

  // Redundant plan after tw-1 must be deduped -> only tw-1, plan:default:1 (updated), plan:default:2 (removed)
  const todoCalls = allCalls.filter((c) => c.name === "todo_write");
  assert.equal(todoCalls.length, 3);
  assert.deepEqual(JSON.parse(todoCalls[0].arguments).todos, [
    { content: "Write harness", status: "in_progress" },
    { content: "Run tests", status: "pending" }
  ]);
  assert.deepEqual(JSON.parse(todoCalls[1].arguments).todos, [
    { content: "Write harness", status: "completed" },
    { content: "Run tests", status: "in_progress" }
  ]);
  assert.deepEqual(JSON.parse(todoCalls[2].arguments).todos, []);

  // search_replace -> edit
  const editCall = allCalls.find((c) => c.id === "sr-1");
  assert.equal(editCall.name, "edit");
  assert.deepEqual(JSON.parse(editCall.arguments), { file_path: "/tmp/a.js", old_string: "foo", new_string: "bar" });

  // Verify exact interleaving across all 3 todo_write calls:
  // call1 < write1 < result1 < call2 < write2 < result2 < call3 < write3 < result3
  const todoWrites = parentEvents.filter((e) => e.type === "todo/write");
  assert.equal(todoWrites.length, 3);
  assert.deepEqual(todoWrites[0].data.todos, [
    { content: "Write harness", status: "in_progress" },
    { content: "Run tests", status: "pending" }
  ]);
  assert.deepEqual(todoWrites[1].data.todos, [
    { content: "Write harness", status: "completed" },
    { content: "Run tests", status: "in_progress" }
  ]);
  assert.deepEqual(todoWrites[2].data.todos, []);

  for (let i = 0; i < 3; i += 1) {
    const callId = todoCalls[i].id;
    const callEv = parentEvents.find((e) => e.type === "tool/call" && e.data.callId === callId);
    const resEv = parentEvents.find((e) => e.type === "tool/result" && e.data.message.toolCallId === callId);
    assert.ok(callEv.seq < todoWrites[i].seq && todoWrites[i].seq < resEv.seq, `ordering violated for todo #${i}`);
    if (i > 0) {
      assert.ok(todoWrites[i - 1].seq < callEv.seq, `todo/write #${i - 1} must precede tool/call #${i} for TodoRow diff baseline`);
    }
  }

  // Verify official summary string format
  const tw1Res = allResults.find((r) => r.callId === "tw-1").result;
  assert.equal(tw1Res.content[0].text, "Updated todo list: 1 pending, 1 in progress, 0 completed.");

  // Verify child mirror session ALSO received tool/call -> todo/write -> tool/result
  assert.equal(created.length, 1);
  const childEvs = created[0].events;
  const cCallIdx = childEvs.findIndex((e) => e.type === "tool/call" && e.data.name === "todo_write");
  const cWriteIdx = childEvs.findIndex((e) => e.type === "todo/write");
  const cResIdx = childEvs.findIndex((e) => e.type === "tool/result");
  assert.ok(cCallIdx >= 0 && cCallIdx < cWriteIdx && cWriteIdx < cResIdx);
  assert.deepEqual(childEvs[cWriteIdx].data.todos, [{ content: "Inspect file", status: "completed" }]);
});

test("End-to-end: CodeBuddy streaming TaskCreate/TaskUpdate synthesizes official todo_write + todo/write events and Grok non-array todo_write does not wipe panel", async () => {
  const { service } = createFakeSessions();
  const parentEvents = [];
  const parentSession = {
    id: "dsh-cb-todo",
    header: { cwd: tmpdir(), agentPreset: "codebuddy" },
    append(type, data) {
      const seq = parentEvents.length + 1;
      parentEvents.push({ seq, type, data });
      return { seq };
    }
  };
  const agent = { id: "dsh-cb-todo", session: parentSession };

  const host = {
    sessionId: "cb-todo-root",
    command: "codebuddy",
    loginName: "CodeBuddy",
    async prompt(_input, _cwd, hooks) {
      // Streaming TaskCreate #1
      hooks.onEvent({ type: "tool", sessionId: "cb-todo-root", toolCallId: "tc-1", title: "TaskCreate", status: "in_progress", rawInput: {} });
      hooks.onEvent({ type: "tool", sessionId: "cb-todo-root", toolCallId: "tc-1", status: "pending", rawInput: { subject: "读 README", description: "阅读 README" } });
      hooks.onEvent({ type: "tool", sessionId: "cb-todo-root", toolCallId: "tc-1", status: "completed", rawOutput: { type: "text", text: "Task #1 created successfully: 读 README" } });

      // Streaming TaskCreate #2
      hooks.onEvent({ type: "tool", sessionId: "cb-todo-root", toolCallId: "tc-2", title: "TaskCreate", status: "in_progress", rawInput: {} });
      hooks.onEvent({ type: "tool", sessionId: "cb-todo-root", toolCallId: "tc-2", status: "pending", rawInput: { subject: "总结差异" } });
      hooks.onEvent({ type: "tool", sessionId: "cb-todo-root", toolCallId: "tc-2", status: "completed", rawOutput: { type: "text", text: "Task #2 created successfully: 总结差异" } });

      // Streaming TaskUpdate #1 -> in_progress
      hooks.onEvent({ type: "tool", sessionId: "cb-todo-root", toolCallId: "tu-1", title: "TaskUpdate", status: "in_progress", rawInput: {} });
      hooks.onEvent({ type: "tool", sessionId: "cb-todo-root", toolCallId: "tu-1", status: "pending", rawInput: { taskId: "1", status: "in_progress" } });
      hooks.onEvent({ type: "tool", sessionId: "cb-todo-root", toolCallId: "tu-1", status: "completed", rawOutput: { type: "text", text: "Updated task #1 status" } });

      // Streaming TaskUpdate #1 -> completed
      hooks.onEvent({ type: "tool", sessionId: "cb-todo-root", toolCallId: "tu-2", title: "TaskUpdate", status: "in_progress", rawInput: {} });
      hooks.onEvent({ type: "tool", sessionId: "cb-todo-root", toolCallId: "tu-2", status: "pending", rawInput: { taskId: "1", status: "completed" } });
      hooks.onEvent({ type: "tool", sessionId: "cb-todo-root", toolCallId: "tu-2", status: "completed", rawOutput: { type: "text", text: "Updated task #1 status" } });

      // Non-array todo_write (like Grok incremental update without todos array) must NOT emit todo/write: { todos: [] }
      hooks.onEvent({ type: "tool", sessionId: "cb-todo-root", toolCallId: "tw-nonarray", name: "todo_write", status: "completed", rawInput: { id: "2", status: "in_progress" } });

      // TaskUpdate #2 -> deleted removes task #2
      hooks.onEvent({ type: "tool", sessionId: "cb-todo-root", toolCallId: "tu-3", title: "TaskUpdate", status: "pending", rawInput: { taskId: "2", status: "deleted" } });
      hooks.onEvent({ type: "tool", sessionId: "cb-todo-root", toolCallId: "tu-3", status: "completed", rawOutput: { type: "text", text: "Updated task #2 status" } });
      return { stopReason: "end_turn" };
    }
  };

  const registry = new TurnRegistry();
  const deps = {
    director: { hostFor: () => host },
    ctx: { agents: { get: () => agent }, sessions: service },
    turnRegistry: registry
  };

  let stepNum = 0;
  let concluded = false;
  while (!concluded && stepNum < 10) {
    stepNum += 1;
    const chunks = [];
    const req = stepNum === 1
      ? { provider: "codebuddy", sessionId: "dsh-cb-todo", messages: [{ role: "user", content: "go" }] }
      : { provider: "codebuddy", sessionId: "dsh-cb-todo", messages: [{ role: "user", content: "go" }, { role: "tool", content: "ok" }] };
    for await (const c of streamTurn(req, deps)) chunks.push(c);
    const stepCalls = chunks.filter((c) => c.type === "block-end" && c.block.type === "tool-call").map((c) => c.block);
    if (stepCalls.length === 0) break;
    const batch = await executeAcpToolBatch({ calls: stepCalls, agent, log: { turn: 1, step: stepNum } }, registry);
    concluded = batch.concluded;
  }

  const todoWrites = parentEvents.filter((e) => e.type === "todo/write");
  assert.equal(todoWrites.length, 5, "5 incremental task mutations emit 5 todo/write events; non-array todo_write must not wipe");
  assert.deepEqual(todoWrites[0].data.todos, [{ content: "读 README", status: "pending" }]);
  assert.deepEqual(todoWrites[1].data.todos, [
    { content: "读 README", status: "pending" },
    { content: "总结差异", status: "pending" }
  ]);
  assert.deepEqual(todoWrites[2].data.todos, [
    { content: "读 README", status: "in_progress" },
    { content: "总结差异", status: "pending" }
  ]);
  assert.deepEqual(todoWrites[3].data.todos, [
    { content: "读 README", status: "completed" },
    { content: "总结差异", status: "pending" }
  ]);
  assert.deepEqual(todoWrites[4].data.todos, [{ content: "读 README", status: "completed" }]);
});

test("End-to-end: unexpected upstream stopReason=cancelled aborts turn and marks in-flight tool cancelled instead of fake completed", async () => {
  const { service } = createFakeSessions();
  const parentEvents = [];
  const parentSession = {
    id: "dsh-upstream-cancel",
    header: { cwd: tmpdir(), agentPreset: "codebuddy" },
    append(type, data) {
      const seq = parentEvents.length + 1;
      parentEvents.push({ seq, type, data });
      return { seq };
    }
  };
  const agent = { id: "dsh-upstream-cancel", session: parentSession };

  let releasePrompt;
  const host = {
    sessionId: "cb-cancel-root",
    command: "codebuddy",
    loginName: "CodeBuddy",
    async prompt(_input, _cwd, hooks) {
      hooks.onEvent({
        type: "tool",
        sessionId: "cb-cancel-root",
        toolCallId: "call-git-1",
        name: "Bash",
        title: "回退文档改动",
        status: "in_progress",
        rawInput: { command: "git checkout -- README.md", description: "回退文档改动" }
      });
      await new Promise((resolve) => { releasePrompt = resolve; });
      return { stopReason: "cancelled" };
    }
  };

  const registry = new TurnRegistry();
  const deps = {
    director: { hostFor: () => host },
    ctx: { agents: { get: () => agent }, sessions: service },
    turnRegistry: registry
  };

  // Step 1 yields the Bash tool-call while host.prompt is still pending.
  const step1Chunks = [];
  for await (const c of streamTurn({ provider: "codebuddy", sessionId: "dsh-upstream-cancel", messages: [{ role: "user", content: "revert docs" }] }, deps)) {
    step1Chunks.push(c);
  }
  const calls = step1Chunks.filter((c) => c.type === "block-end" && c.block.type === "tool-call").map((c) => c.block);
  assert.equal(calls.length, 1);

  // While DSH awaits the tool result, upstream abruptly ends the prompt with stopReason: "cancelled".
  const batchPromise = executeAcpToolBatch({ calls, agent, log: { turn: 1, step: 1 } }, registry);
  releasePrompt();
  const batch = await batchPromise;
  assert.equal(batch.concluded, false);

  const toolResultEvent = parentEvents.find((e) => e.type === "tool/result");
  assert.ok(toolResultEvent);
  assert.equal(toolResultEvent.data.message.isError, true, "in-flight tool must fail/cancel, not fake-complete");

  // Step 2 must emit finish(aborted) instead of silently emitting finish(stop).
  const step2Chunks = [];
  for await (const c of streamTurn({ provider: "codebuddy", sessionId: "dsh-upstream-cancel", messages: [{ role: "user", content: "revert docs" }, { role: "tool", content: "Cancelled" }] }, deps)) {
    step2Chunks.push(c);
  }
  const finish = step2Chunks.find((c) => c.type === "finish");
  assert.ok(finish);
  assert.equal(finish.reason.kind, "aborted");
  assert.match(finish.reason.failure.message, /CodeBuddy.*中止/);
});

test("DSH 0.3 ToolRegistry bridge: setRoot per-agent executes ACP tools, preserves error meta, normalizes dynamic MCP names, and delegates non-ACP presets", async () => {
  const { service } = createFakeSessions();
  const parentEvents = [];
  const parentSession = {
    id: "dsh-v03",
    header: { cwd: tmpdir(), agentPreset: "codebuddy" },
    append(type, data) {
      const seq = parentEvents.length + 1;
      parentEvents.push({ seq, type, data });
      return { seq };
    }
  };
  let currentPreset = "codebuddy";
  const agent = { id: "dsh-v03", session: parentSession };

  const host = {
    sessionId: "cb-v03-root",
    command: "codebuddy",
    loginName: "CodeBuddy",
    async prompt(_input, _cwd, hooks) {
      hooks.onEvent({
        type: "tool",
        sessionId: "cb-v03-root",
        toolCallId: "t-edit",
        name: "edit",
        status: "completed",
        rawInput: { file_path: "/tmp/a.js", old_string: "a", new_string: "b" },
        content: [{ type: "diff", path: "/tmp/a.js", oldText: "a", newText: "b" }],
        rawOutput: "patched"
      });
      hooks.onEvent({
        type: "tool",
        sessionId: "cb-v03-root",
        toolCallId: "t-todo",
        name: "todo_write",
        status: "completed",
        rawInput: { todos: [{ content: "ship 0.3 bridge", status: "completed" }] }
      });
      hooks.onEvent({
        type: "tool",
        sessionId: "cb-v03-root",
        toolCallId: "t-mcp",
        name: "mcp__github__list_issues",
        title: "List GitHub issues",
        status: "completed",
        rawInput: { repo: "dsh" },
        rawOutput: "issue #1"
      });
      hooks.onEvent({
        type: "tool",
        sessionId: "cb-v03-root",
        toolCallId: "t-fail",
        name: "bash",
        status: "failed",
        rawInput: { command: "false" },
        content: [{ type: "diff", path: "/tmp/err.js", oldText: "x", newText: "y" }],
        rawOutput: "exit 1",
        error: "exit 1"
      });
      return { stopReason: "end_turn" };
    }
  };

  const turnRegistry = new TurnRegistry();
  const failedOutcomes = new WeakMap();
  const agentPresets = { presetOf: () => currentPreset };
  const registry = createAcpToolRegistry({ agent, turnRegistry, agentPresets, failedOutcomes });
  const fallbackTool = {
    name: "native_only",
    description: "native",
    parameters: { type: "object", properties: {} },
    output: { schema: {}, render: () => [{ type: "text", text: "native" }] },
    execute: async () => "native"
  };
  registry.include({
    get: (name) => (name === "native_only" ? fallbackTool : undefined),
    getAll: () => [fallbackTool]
  });

  // Active ACP preset exposes all bridged tools, NOT native fallback
  const declared = registry.getAll(agent);
  assert.deepEqual(declared.map((d) => d.name), [...ACP_BRIDGED_TOOL_NAMES]);
  assert.equal(registry.get("native_only", agent), undefined);

  // Mark agent as root-registry bridged so drainTurnStep normalizes dynamic MCP tool names
  markRootRegistryAgent(agent);
  const step1 = [];
  for await (const c of streamTurn(
    { provider: "codebuddy", sessionId: "dsh-v03", messages: [{ role: "user", content: "go" }] },
    { director: { hostFor: () => host }, ctx: { agents: { get: () => agent }, sessions: service }, turnRegistry }
  )) {
    step1.push(c);
  }
  const calls = step1.filter((c) => c.type === "block-end" && c.block.type === "tool-call").map((c) => c.block);
  const mcpCall = calls.find((c) => c.id === "t-mcp");
  assert.equal(mcpCall.name, "tool", "undeclared MCP tool must normalize to pre-declared 'tool' on DSH 0.3");
  assert.equal(JSON.parse(mcpCall.arguments).tool, "mcp__github__list_issues");

  // Execute edit, todo_write, and normalized MCP tool through registry definitions
  let concludedCount = 0;
  const editDef = registry.get("edit", agent);
  const editVal = await editDef.execute(JSON.parse(calls.find((c) => c.id === "t-edit").arguments), {
    callId: "t-edit",
    agent,
    concludeTurn: () => { concludedCount += 1; }
  });
  assert.equal(editDef.output.render({}, editVal)[0].text, "patched");
  assert.equal(editDef.output.presentationMeta({}, editVal).diffs[0].path, "/tmp/a.js");
  assert.equal(concludedCount, 1);

  const todoDef = registry.get("todo_write", agent);
  await todoDef.execute(JSON.parse(calls.find((c) => c.id === "t-todo").arguments), {
    callId: "t-todo",
    agent,
    concludeTurn: () => {}
  });
  const todoEv = parentEvents.find((e) => e.type === "todo/write");
  assert.ok(todoEv);
  assert.equal(todoEv.data.todos[0].content, "ship 0.3 bridge");

  const mcpDef = registry.get("tool", agent);
  const mcpVal = await mcpDef.execute(JSON.parse(mcpCall.arguments), {
    callId: "t-mcp",
    agent,
    concludeTurn: () => {}
  });
  assert.equal(mcpDef.output.render({}, mcpVal)[0].text, "issue #1");
  assert.equal(mcpDef.output.presentationMeta({}, mcpVal), null, "absent meta must return JSON null, never undefined");

  // Failed ACP tool throws AcpToolExecutionError and stashes exact ToolExecutionFailure (with meta) on token
  const failToken = Symbol("exec");
  const bashDef = registry.get("bash", agent);
  await assert.rejects(
    () => bashDef.execute({ command: "false" }, { callId: "t-fail", agent, token: failToken }),
    (err) => err.code === "TOOL_FAILED" && err.message === "exit 1"
  );
  const exactFail = failedOutcomes.get(failToken);
  assert.equal(exactFail.isError, true);
  assert.equal(exactFail.content[0].text, "exit 1");
  assert.equal(exactFail.meta.diffs[0].path, "/tmp/err.js");

  // Turn cleanup runs after batch completes
  assert.ok(turnRegistry.get("dsh-v03"));
  await cleanupAcpTurn(agent, turnRegistry, { force: false });
  assert.equal(turnRegistry.get("dsh-v03"), undefined);

  // Switching to a non-ACP preset delegates transparently to included native registrations
  currentPreset = "standard";
  agent.session.header.agentPreset = "standard";
  assert.equal(registry.get("native_only", agent), fallbackTool);
  assert.deepEqual(registry.getAll(agent), [fallbackTool]);
});

test("Cordis 4.2 Symbol.for('cordis.root') preserves runtime across reloads and routes.js enforces admit() & comma Sec-Fetch-Site", async () => {
  // 1. Cordis 4.2 root symbol sharing (even when string property `ctx.root` throws)
  const sharedRoot = {};
  const makeChildCtx = () => {
    const effects = [];
    const ctx = {
      [Symbol.for("cordis.root")]: sharedRoot,
      get root() { throw new Error('cannot get property "root" without inject'); },
      reflect: { provide: () => {} },
      effect: (fn) => { const d = fn(); if (typeof d === "function") effects.push(d); },
      inject: () => {},
      emit: () => {}
    };
    return { ctx, dispose: () => { for (const d of effects) d(); } };
  };
  const c1 = makeChildCtx();
  const c2 = makeChildCtx();
  apply(c1.ctx, { reloadGraceMs: 500 });
  const rt1 = sharedRoot[Symbol.for("dsh-acp-client.runtime.v1")];
  assert.ok(rt1, "runtime must be anchored on ctx[Symbol.for('cordis.root')]");
  assert.equal(rt1.owners, 1);

  apply(c2.ctx, { reloadGraceMs: 0 });
  const rt2 = sharedRoot[Symbol.for("dsh-acp-client.runtime.v1")];
  assert.equal(rt2, rt1, "reloaded plugin instance must share the same runtime");
  assert.equal(rt1.owners, 2);
  c1.dispose();
  assert.equal(rt1.owners, 1);
  c2.dispose();
  assert.equal(rt1.owners, 0);

  // 2. routes.js comma Sec-Fetch-Site rejection and connection.admit() branch
  const sock = { remoteAddress: "127.0.0.1" };
  assert.equal(loopbackRequest({ method: "GET", headers: { host: "127.0.0.1:3080", "sec-fetch-site": "," }, socket: sock }), false);
  assert.equal(loopbackRequest({ method: "GET", headers: { host: "127.0.0.1:3080", "sec-fetch-site": " , " }, socket: sock }), false);

  const runAgentsRoute = async (admitResult) => {
    let status = 0;
    let body = "";
    const handler = createAgentsRoute({ get: (k) => (k === "connection" ? { admit: () => admitResult } : undefined) });
    await handler(
      { method: "GET", headers: {} },
      { writeHead(code) { status = code; }, end(chunk) { body = String(chunk ?? ""); } }
    );
    return { status, body };
  };
  assert.deepEqual(await runAgentsRoute({ rejection: 401 }), { status: 401, body: "unauthorized" });
  assert.deepEqual(await runAgentsRoute({ rejection: 403 }), { status: 403, body: "forbidden" });
  const okRes = await runAgentsRoute({ peer: { id: "p1" } });
  assert.equal(okRes.status, 200);
  assert.equal(JSON.parse(okRes.body).ok, true);
});

test("streamTurn surfaces provider Unknown model ID as an actionable hint and refreshes the catalog", async () => {
  const { tmpdir } = await import("node:os");
  const { TurnRegistry } = await import("../src/dsh/tool-executor.js");
  let refreshes = 0;
  const catalog = {
    list: () => [{ id: "gemini-4-neon", name: "Gemini 4 Neon" }],
    failure: () => "Post loadCodeAssist: EOF",
    refresh: () => { refreshes += 1; return Promise.resolve(); }
  };
  const host = {
    sessionId: "s-model",
    command: "agy",
    loginName: "Antigravity",
    async prompt() { throw new Error("-32602: Unknown model ID: gemini-4-neon"); }
  };
  const agent = { id: "s-model", session: { id: "s-model", header: { cwd: tmpdir(), agentPreset: "agy" } } };
  const chunks = [];
  for await (const c of streamTurn(
    { provider: "agy", sessionId: "s-model", config: { model: "gemini-4-neon" }, messages: [{ role: "user", content: "go" }] },
    {
      director: { hostFor: () => host },
      ctx: { agents: { get: () => agent } },
      turnRegistry: new TurnRegistry(),
      catalogs: new Map([["agy", catalog]]),
      config: { retryBackoffMs: 0 }
    }
  )) {
    chunks.push(c);
  }
  const failure = chunks.at(-1).reason.failure;
  assert.equal(chunks.at(-1).reason.kind, "error");
  assert.match(failure.message, /无法识别模型「gemini-4-neon」/);
  assert.match(failure.message, /最近一次模型目录刷新失败：Post loadCodeAssist: EOF/);
  assert.match(failure.message, /网络\/代理/);
  assert.equal(refreshes, 1);
});
