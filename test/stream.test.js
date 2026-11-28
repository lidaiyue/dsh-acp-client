import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { AcpDirector } from "../lib/director.js";
import { CodeBuddyAdapter } from "../lib/adapter.js";
import { apply as applyPlugin } from "../lib/index.js";
import { pickOrdinaryFromCtx } from "../lib/catalog-scope.js";
import { AcpTurnRegistry, createAcpToolExecutor, executeAcpToolBatch } from "../lib/tool-executor.js";
import {
  FULL_ACCESS_PRESET,
  decisionFromApproval,
  isFullAccessSession,
  selectedModelId,
  selectedReasoningEffort,
  serviceOf,
  streamTurn,
  titleFromTitleRequest
} from "../lib/stream.js";
import { SessionLoadError } from "../lib/session-store.js";
import { placeholderStepUsage } from "../lib/usage.js";

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, "fake-agent.mjs");

function fakeConfig(env = {}) {
  return {
    command: process.execPath,
    args: [FAKE],
    env,
    idleToolGraceMs: 80,
    idleQuietMs: 40
  };
}

async function withWorkspace(fn) {
  const dir = await mkdtemp(join(tmpdir(), "dsh-stream-"));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

function makeAgent({ id = "s1", cwd = "/tmp", preset = "codebuddy", permissionPreset = "workspace-write" } = {}) {
  const events = [];
  let seq = 0;
  const session = {
    id,
    header: { cwd, agentPreset: preset },
    events,
    append(type, data, intent) {
      seq += 1;
      const ev = { seq, type, data, ...(intent ? { intent } : {}) };
      events.push(ev);
      return ev;
    }
  };
  return {
    id,
    session,
    _permissionPreset: permissionPreset
  };
}

function makeCtx(agent, { approval, userQuestions, attachments, permissionPreset } = {}) {
  const presetValue = permissionPreset ?? (agent && agent._permissionPreset) ?? "workspace-write";
  return {
    agents: {
      currentInitiator() { return agent; },
      get(id) { return agent && String(agent.id) === String(id) ? agent : undefined; }
    },
    permissionPresets: {
      current() { return presetValue; }
    },
    ...(approval ? { approval } : {}),
    ...(userQuestions ? { userQuestions } : {}),
    ...(attachments ? { attachments } : {})
  };
}

/**
 * Simulates the official `ReactLoopAgent` step loop (`stream -> tools.execute -> stream`)
 * so tests verify the exact multi-step official event sequence.
 */
async function runOfficialLoop(options, deps) {
  const turnRegistry = deps.turnRegistry || new AcpTurnRegistry();
  const agent = deps.agent || (deps.ctx && deps.ctx.agents && deps.ctx.agents.currentInitiator());
  const steps = [];
  let stepNum = 0;

  while (stepNum < 20) {
    stepNum += 1;
    const chunks = [];
    const blocks = [];
    let finish;
    let usage;
    for await (const chunk of streamTurn(options, { ...deps, turnRegistry })) {
      chunks.push(chunk);
      if (chunk.type === "block-end") blocks.push(chunk.block);
      if (chunk.type === "finish") finish = chunk.reason;
      if (chunk.type === "usage") usage = chunk.usage;
    }
    const toolCalls = blocks.filter((b) => b.type === "tool-call");
    steps.push({ step: stepNum, chunks, blocks, toolCalls, finish, usage });

    if (!finish || finish.kind === "error" || finish.kind === "aborted" || toolCalls.length === 0) {
      break;
    }
    const batch = await executeAcpToolBatch({
      calls: toolCalls,
      signal: options.signal,
      agent,
      log: { turn: 1, step: stepNum }
    }, turnRegistry);
    if (batch.concluded) break;
  }

  return {
    steps,
    sessionEvents: agent && agent.session ? agent.session.events : [],
    finalText: steps.map((s) => s.blocks.filter((b) => b.type === "text").map((b) => b.text).join("")).join(""),
    reasoning: steps.map((s) => s.blocks.filter((b) => b.type === "reasoning").map((b) => b.text).join("")).join("")
  };
}

function fakeHost(script) {
  const resolvedPermissions = [];
  const resolvedElicitations = [];
  const host = {
    command: "fake-acp",
    loginName: "CodeBuddy",
    sessionId: "acp-parent",
    resolvedPermissions,
    resolvedElicitations,
    async resolvePermission(payload) {
      resolvedPermissions.push(payload);
    },
    async resolveElicitation(payload) {
      resolvedElicitations.push(payload);
    },
    async prompt(prompt, cwd, opts) {
      return await script({ prompt, cwd, ...opts, host });
    }
  };
  return host;
}

test("streamTurn streams reasoning and text in one step when no tools are called", async () => {
  const agent = makeAgent({ cwd: "/repo" });
  const ctx = makeCtx(agent);
  const host = fakeHost(async ({ onEvent }) => {
    onEvent({ type: "thought", text: "thinking..." });
    onEvent({ type: "text", text: "Hello " });
    onEvent({ type: "text", text: "world" });
    onEvent({ type: "usage", usage: { inputTokens: 10, outputTokens: 5 } });
  });
  const director = { hostFor: () => host };

  const run = await runOfficialLoop({
    provider: "codebuddy",
    model: "m1",
    sessionId: agent.id,
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }]
  }, { director, ctx, agent });

  assert.equal(run.steps.length, 1);
  assert.equal(run.reasoning, "thinking...");
  assert.equal(run.finalText, "Hello world");
  assert.equal(run.steps[0].finish.kind, "stop");
  assert.deepEqual(run.steps[0].usage, { inputTokens: 10, outputTokens: 5 });
  assert.equal(run.sessionEvents.length, 0);
});

test("a tool step carries a zero usage sample and the closing step keeps the provider usage", async () => {
  const agent = makeAgent({ cwd: "/repo" });
  const ctx = makeCtx(agent);
  let finishTool;
  const providerUsage = {
    inputTokens: 100,
    outputTokens: 40,
    totalTokens: 150,
    cacheReadTokens: 10,
    cacheWriteTokens: 0,
    reasoningTokens: 4
  };
  const host = fakeHost(async ({ onEvent }) => {
    onEvent({ type: "thought", text: "Look" });
    onEvent({
      type: "tool",
      toolCallId: "tc-1",
      name: "read_file",
      kind: "read",
      title: "Read /repo/a.js",
      status: "in_progress",
      rawInput: { file_path: "/repo/a.js" }
    });
    await new Promise((resolve) => { finishTool = resolve; });
    onEvent({
      type: "tool",
      toolCallId: "tc-1",
      status: "completed",
      rawOutput: "contents"
    });
    onEvent({ type: "text", text: "Done." });
    onEvent({ type: "usage", usage: providerUsage });
  });
  const director = { hostFor: () => host };
  const turnRegistry = new AcpTurnRegistry();
  const origAppend = agent.session.append.bind(agent.session);
  agent.session.append = (type, data, intent) => {
    const res = origAppend(type, data, intent);
    if (type === "tool/call" && finishTool) setImmediate(finishTool);
    return res;
  };

  const run = await runOfficialLoop({
    provider: "codebuddy",
    model: "m1",
    sessionId: agent.id,
    messages: [{ role: "user", content: [{ type: "text", text: "read a.js" }] }]
  }, { director, ctx, agent, turnRegistry });

  assert.equal(run.steps.length, 2);
  assert.equal(run.steps[0].finish.kind, "tool-calls");
  assert.deepEqual(run.steps[0].usage, placeholderStepUsage());
  assert.equal(run.steps[1].finish.kind, "stop");
  assert.deepEqual(run.steps[1].usage, providerUsage);
  assert.equal(run.finalText, "Done.");
});

test("provider usage stays on a settled tool step when the prompt has no trailing text", async () => {
  const agent = makeAgent({ cwd: "/repo" });
  const ctx = makeCtx(agent);
  const providerUsage = { inputTokens: 3, outputTokens: 9, totalTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const host = fakeHost(async ({ onEvent }) => {
    onEvent({
      type: "tool",
      toolCallId: "tc-1",
      name: "read_file",
      kind: "read",
      title: "Read /repo/a.js",
      status: "completed",
      rawInput: { file_path: "/repo/a.js" },
      rawOutput: "contents"
    });
    onEvent({ type: "usage", usage: providerUsage });
  });

  const run = await runOfficialLoop({
    provider: "codebuddy",
    model: "m1",
    sessionId: agent.id,
    messages: [{ role: "user", content: [{ type: "text", text: "read a.js" }] }]
  }, { director: { hostFor: () => host }, ctx, agent });

  assert.equal(run.steps[0].finish.kind, "tool-calls");
  assert.deepEqual(run.steps[0].usage, providerUsage);
  const later = run.steps.slice(1).filter((step) => step.usage !== undefined);
  assert.equal(later.length, 0);
});

test("multi-step official loop emits tool-call, tool/call, tool/result with meta.diffs, and clean final answer step", async () => {
  const agent = makeAgent({ cwd: "/repo" });
  const ctx = makeCtx(agent);
  let finishTool;
  const host = fakeHost(async ({ onEvent }) => {
    onEvent({ type: "thought", text: "Checking file" });
    onEvent({
      type: "tool",
      toolCallId: "tc-1",
      name: "edit_file",
      kind: "edit",
      title: "Edit /repo/a.js",
      status: "in_progress",
      rawInput: { file_path: "/repo/a.js", old_string: "a", new_string: "b" }
    });
    // Wait until the loop has logged `tool/call` while tool is still running!
    await new Promise((resolve) => { finishTool = resolve; });
    onEvent({
      type: "tool",
      toolCallId: "tc-1",
      status: "completed",
      content: [{ type: "diff", path: "/repo/a.js", oldText: "a", newText: "b" }],
      rawOutput: "Applied edit"
    });
    onEvent({ type: "text", text: "Done editing." });
  });
  const director = { hostFor: () => host };
  const turnRegistry = new AcpTurnRegistry();

  // Trigger tool completion once `tool/call` is logged in session!
  const origAppend = agent.session.append.bind(agent.session);
  agent.session.append = (type, data, intent) => {
    const res = origAppend(type, data, intent);
    if (type === "tool/call" && finishTool) {
      setImmediate(finishTool);
    }
    return res;
  };

  const run = await runOfficialLoop({
    provider: "codebuddy",
    model: "m1",
    sessionId: agent.id,
    messages: [{ role: "user", content: [{ type: "text", text: "edit a.js" }] }]
  }, { director, ctx, agent, turnRegistry });

  assert.equal(run.steps.length, 2);
  // Step 1: reasoning + official tool-call block
  assert.equal(run.steps[0].finish.kind, "tool-calls");
  assert.equal(run.steps[0].toolCalls.length, 1);
  assert.equal(run.steps[0].toolCalls[0].name, "edit");
  assert.equal(run.steps[0].toolCalls[0].id, "tc-1");
  // Official durable session events logged by AcpToolExecutor
  assert.equal(run.sessionEvents.length, 2);
  assert.equal(run.sessionEvents[0].type, "tool/call");
  assert.equal(run.sessionEvents[0].data.callId, "tc-1");
  assert.equal(run.sessionEvents[0].data.name, "edit");
  assert.equal(run.sessionEvents[1].type, "tool/result");
  assert.equal(run.sessionEvents[1].data.message.toolCallId, "tc-1");
  assert.equal(run.sessionEvents[1].data.message.isError, false);
  assert.equal(run.sessionEvents[1].data.message.content[0].text, "Applied edit");
  assert.deepEqual(run.sessionEvents[1].data.meta, {
    path: "/repo/a.js",
    diffs: [{ path: "/repo/a.js", oldText: "a", newText: "b" }]
  });
  assert.deepEqual(run.sessionEvents[1].intent, { surfaceOp: "append", sourceEventSeqs: [1] });
  // Step 2: clean final answer with zero tool-call blocks (so official TurnProcessNodeView folds Step 1!)
  assert.equal(run.steps[1].toolCalls.length, 0);
  assert.equal(run.steps[1].finish.kind, "stop");
  assert.equal(run.finalText, "Done editing.");
});

test("ACP plan events emit official todo_write tool calls and results", async () => {
  const agent = makeAgent({ cwd: "/repo" });
  const ctx = makeCtx(agent);
  const host = fakeHost(async ({ onEvent }) => {
    onEvent({
      type: "plan",
      planId: "p1",
      action: "update",
      plan: {
        entries: [
          { content: "Inspect code", status: "completed" },
          { content: "Refactor", status: "in_progress" }
        ]
      }
    });
    onEvent({ type: "text", text: "Plan ready" });
  });

  const run = await runOfficialLoop({
    provider: "codebuddy",
    model: "m1",
    sessionId: agent.id,
    messages: [{ role: "user", content: [{ type: "text", text: "plan it" }] }]
  }, { director: { hostFor: () => host }, ctx, agent });

  assert.equal(run.steps.length, 2);
  assert.equal(run.steps[0].toolCalls[0].name, "todo_write");
  assert.deepEqual(JSON.parse(run.steps[0].toolCalls[0].arguments), {
    todos: [
      { content: "Inspect code", status: "completed" },
      { content: "Refactor", status: "in_progress" }
    ]
  });
  assert.equal(run.sessionEvents[0].type, "tool/call");
  assert.equal(run.sessionEvents[1].type, "tool/result");
  assert.equal(run.finalText, "Plan ready");
});

test("subagent events emit official subagent tool call and settle on completion", async () => {
  const agent = makeAgent({ cwd: "/repo" });
  const ctx = makeCtx(agent);
  let finishSub;
  const host = fakeHost(async ({ onEvent }) => {
    onEvent({ type: "subagent", id: "child-1", title: "Explore repo", status: "running" });
    onEvent({ type: "session_message", recipientSessionId: "child-1", text: "find tests" });
    await new Promise((r) => { finishSub = r; });
    onEvent({ type: "session_message", senderSessionId: "child-1", text: "Found 10 tests" });
    onEvent({ type: "subagent", id: "child-1", status: "done" });
    onEvent({ type: "text", text: "All done" });
  });

  const origAppend = agent.session.append.bind(agent.session);
  agent.session.append = (type, data, intent) => {
    const res = origAppend(type, data, intent);
    if (type === "tool/call" && finishSub) setImmediate(finishSub);
    return res;
  };

  const run = await runOfficialLoop({
    provider: "codebuddy",
    model: "m1",
    sessionId: agent.id,
    messages: [{ role: "user", content: [{ type: "text", text: "delegate" }] }]
  }, { director: { hostFor: () => host }, ctx, agent });

  assert.equal(run.steps[0].toolCalls[0].name, "subagent");
  assert.equal(run.sessionEvents[1].data.message.content[0].text, "Found 10 tests");
  assert.equal(run.finalText, "All done");
});

test("official approval.request handles tool permissions, and danger-full-access auto-allows tools only", async () => {
  const agent = makeAgent({ cwd: "/repo" });
  const requests = [];
  const ctx = makeCtx(agent, {
    permissionPreset: "workspace-write",
    approval: {
      async request(req) {
        requests.push(req);
        if (req.callId === "c-allow") return "allowed-once";
        if (req.callId === "c-cancel") return "cancelled";
        return "rejected";
      }
    }
  });
  const options = [
    { optionId: "allow-once", kind: "allow_once" },
    { optionId: "reject-once", kind: "reject_once" }
  ];

  assert.equal(await decisionFromApproval(ctx, agent, { id: "1", toolCallId: "c-allow", title: "Run bash", options }, undefined, "bash"), "allow-once");
  assert.equal(await decisionFromApproval(ctx, agent, { id: "2", toolCallId: "c-deny", title: "Run bash", options }, undefined, "bash"), "reject");
  assert.equal(await decisionFromApproval(ctx, agent, { id: "3", toolCallId: "c-cancel", title: "Run bash", options }, undefined, "bash"), "cancelled");
  assert.equal(requests.length, 3);
  assert.equal(requests[0].toolName, "bash");

  // Full access auto-allows tool permissions without calling approval.request
  const fullCtx = makeCtx(agent, {
    permissionPreset: FULL_ACCESS_PRESET,
    approval: { async request() { throw new Error("should not be called"); } }
  });
  assert.equal(isFullAccessSession(fullCtx, agent), true);
  assert.equal(await decisionFromApproval(fullCtx, agent, { id: "4", title: "Run bash", options }), "allow-once");

  // Missing approval service fails closed
  const noApprovalCtx = makeCtx(agent, { permissionPreset: "workspace-write" });
  assert.equal(await decisionFromApproval(noApprovalCtx, agent, { id: "5", title: "Run bash", options }), "reject");
});

test("question prompts and elicitations use official ctx.userQuestions.ask (never auto-approved)", async () => {
  const agent = makeAgent({ cwd: "/repo", permissionPreset: FULL_ACCESS_PRESET });
  const asked = [];
  const ctx = makeCtx(agent, {
    permissionPreset: FULL_ACCESS_PRESET,
    userQuestions: {
      async ask(req) {
        asked.push(req);
        if (req.questions[0].id === "color") {
          return { answers: [{ id: "color", selected: ["Red"] }] };
        }
        return { answers: [{ id: req.questions[0].id, selected: ["a.ts"] }] };
      }
    }
  });

  const qResult = await decisionFromApproval(ctx, agent, {
    id: "q1",
    questions: [{ question: "Which file?", options: [{ label: "a.ts" }, { label: "b.ts" }] }],
    options: [{ optionId: "submit", kind: "allow_once" }]
  });
  assert.deepEqual(qResult, { optionId: JSON.stringify({ "Which file?": ["a.ts"] }) });

  // Elicitation inside a full turn routes through userQuestions.ask -> host.resolveElicitation
  const host = fakeHost(async ({ onEvent }) => {
    onEvent({
      type: "elicitation",
      id: "e1",
      title: "Pick color",
      form: {
        message: "Pick color",
        fields: [{ name: "color", title: "Color", kind: "choice", options: [{ value: "red", label: "Red" }] }]
      }
    });
    await new Promise((r) => setTimeout(r, 20));
    onEvent({ type: "text", text: "Color received" });
  });

  const run = await runOfficialLoop({
    provider: "codebuddy",
    model: "m1",
    sessionId: agent.id,
    messages: [{ role: "user", content: [{ type: "text", text: "ask color" }] }]
  }, { director: { hostFor: () => host }, ctx, agent });

  assert.equal(run.finalText, "Color received");
  assert.equal(host.resolvedElicitations.length, 1);
  assert.equal(host.resolvedElicitations[0].reply, JSON.stringify({ color: "red" }));
  assert.equal(asked.length, 2);
});

test("createAcpToolExecutor serves ACP presets and delegates to root or preset executor after switching away", async () => {
  let preset = "agy";
  const ptcScope = {};
  const agent = makeAgent({ id: "s-switch", cwd: "/repo", preset: "agy" });
  agent.ctx = {};
  const turnRegistry = new AcpTurnRegistry();
  const rootCalls = [];
  const ptcCalls = [];
  const rootExecutor = {
    describe: () => ({ schemas: [{ name: "bash" }], knownNames: ["bash"] }),
    execute: async (input) => { rootCalls.push(input); return { results: [], additionalContexts: [], concluded: false }; }
  };
  const ptcExecutor = {
    describe: () => ({ schemas: [{ name: "run_code" }], knownNames: ["run_code"] }),
    execute: async (input) => { ptcCalls.push(input); return { results: [], additionalContexts: [], concluded: false }; }
  };
  const executor = createAcpToolExecutor({
    agent,
    turnRegistry,
    rootTools: () => ({
      selectExecutor: (scope) => (scope === ptcScope ? ptcExecutor : rootExecutor)
    }),
    agentPresets: () => ({
      presetForSession: () => preset,
      generationFor: () => (preset === "ptc" ? { key: ptcScope } : undefined)
    })
  });

  // Under ACP preset: exposes zero DSH tool schemas
  assert.deepEqual(executor.describe([]), { schemas: [], knownNames: [] });

  // After switching blank session to standard: delegates cleanly to root executor
  preset = "standard";
  assert.deepEqual(executor.describe([]), { schemas: [{ name: "bash" }], knownNames: ["bash"] });
  await executor.execute({ calls: [], agent });
  assert.equal(rootCalls.length, 1);

  // After switching blank session to ptc: delegates cleanly to preset-scoped executor
  preset = "ptc";
  assert.deepEqual(executor.describe([]), { schemas: [{ name: "run_code" }], knownNames: ["run_code"] });
  await executor.execute({ calls: [], agent });
  assert.equal(ptcCalls.length, 1);
});

test("plugin session hooks resolve uninjected Cordis services via ctx.get() when switching ACP -> standard", async () => {
  // Reproduces real Cordis behavior: reading ctx[key] without declaring `key` in
  // `ctx.inject(...)` throws `cannot get property "<key>" without inject`, while
  // `ctx.get(key)` returns the live service.
  let livePreset = "agy";
  let installedExecutor;
  const listeners = new Map();
  const disposes = [];
  const rootCalls = [];
  const rootExecutor = {
    describe: () => ({ schemas: [{ name: "bash" }], knownNames: ["bash"] }),
    execute: async (input) => { rootCalls.push(input); return { results: [], additionalContexts: [], concluded: false }; }
  };
  const agent = makeAgent({ id: "s-cordis", cwd: "/repo", preset: "agy" });
  const selectedModels = [];
  agent.model = {
    current: () => ({ provider: "agy", model: "gemini-4-neon" }),
    select: (sel) => { selectedModels.push(sel); }
  };
  agent.ctx = {
    inject(deps, fn) {
      if (deps.includes("tools")) {
        fn({ tools: { setExecutor: (ex) => { installedExecutor = ex; } } });
      }
    }
  };
  const services = {
    agents: { get: (id) => (id === agent.id ? agent : undefined) },
    tools: { selectExecutor: () => rootExecutor },
    agentPresets: {
      composedPreset: () => livePreset,
      presetForSession: () => livePreset
    },
    llm: {
      listProviders: () => [{ id: "workbuddy", name: "WorkBuddy" }],
      listModels: async () => [{ id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" }],
      resolveModelInfo: async () => ({ reasoning: { defaultEffort: "high" } })
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: "workbuddy", model: "deepseek-v4.1-flash" })
    },
    userQuestions: { ask: async () => ({}) }
  };

  function makeStrictCordisCtx(injected = new Set()) {
    const obj = {
      logger: { info() {}, warn() {}, debug() {} },
      reflect: { provide() {} },
      effect(fn) {
        const stop = fn();
        if (typeof stop === "function") disposes.push(stop);
        return stop;
      },
      emit() {},
      get(key) { return services[key]; },
      on(event, handler) {
        listeners.set(event, handler);
        return () => listeners.delete(event);
      },
      inject(deps, fn) {
        const set = new Set(Array.isArray(deps) ? deps : Object.keys(deps || {}));
        if ([...set].every((k) => services[k] !== undefined)) {
          fn(makeStrictCordisCtx(set));
        }
      }
    };
    for (const key of Object.keys(services)) {
      Object.defineProperty(obj, key, {
        configurable: true,
        get() {
          if (!injected.has(key)) {
            throw new Error(`cannot get property "${key}" without inject`);
          }
          return services[key];
        }
      });
    }
    return obj;
  }

  const rootCtx = makeStrictCordisCtx();
  applyPlugin(rootCtx);
  try {
    // 1. Blank session starts on ACP preset ("agy") and installs AcpToolExecutor.
    listeners.get("agent/created")({ agent, source: "create" });
    assert.ok(installedExecutor, "AcpToolExecutor must be installed on ACP preset");
    assert.deepEqual(installedExecutor.describe([]), { schemas: [], knownNames: [] });

    // 2. User switches blank session from "agy" to "standard" (header stays "agy").
    livePreset = "standard";
    listeners.get("agent-preset/selected")(agent.id, "standard");

    // 3. Tools MUST delegate to rootExecutor instead of returning empty schemas.
    assert.deepEqual(installedExecutor.describe([]), { schemas: [{ name: "bash" }], knownNames: ["bash"] });
    await installedExecutor.execute({ calls: [], agent });
    assert.equal(rootCalls.length, 1);

    // 4. Ordinary default model selection and optional services resolve via ctx.get().
    const strictAgentsOnlyCtx = makeStrictCordisCtx(new Set(["agents"]));
    assert.deepEqual(await pickOrdinaryFromCtx(strictAgentsOnlyCtx), {
      provider: "workbuddy",
      model: "deepseek-v4.1-flash",
      reasoningEffort: "high"
    });
    assert.equal(serviceOf(strictAgentsOnlyCtx, "userQuestions"), services.userQuestions);

    // Give deferred model select macrotask a chance to run and verify it picked workbuddy.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(selectedModels, [{
      provider: "workbuddy",
      model: "deepseek-v4.1-flash",
      reasoningEffort: "high"
    }]);
  } finally {
    for (const stop of disposes) {
      try { stop(); } catch {}
    }
  }
});

test("aborting mid-tool marks tool/result as interrupted and cleans up turnRegistry", async () => {
  const agent = makeAgent({ cwd: "/repo" });
  const ctx = makeCtx(agent);
  const ac = new AbortController();
  const turnRegistry = new AcpTurnRegistry();
  const host = fakeHost(async ({ onEvent, signal }) => {
    onEvent({
      type: "tool",
      toolCallId: "tc-slow",
      name: "bash",
      kind: "execute",
      status: "in_progress",
      rawInput: { command: "sleep 60" }
    });
    await new Promise((resolve) => {
      signal.addEventListener("abort", resolve, { once: true });
    });
    throw Object.assign(new Error("cancelled"), { code: "cancelled" });
  });

  const origAppend = agent.session.append.bind(agent.session);
  agent.session.append = (type, data, intent) => {
    const res = origAppend(type, data, intent);
    if (type === "tool/call") setImmediate(() => ac.abort());
    return res;
  };

  const run = await runOfficialLoop({
    provider: "codebuddy",
    model: "m1",
    sessionId: agent.id,
    signal: ac.signal,
    messages: [{ role: "user", content: [{ type: "text", text: "run slow" }] }]
  }, { director: { hostFor: () => host }, ctx, agent, turnRegistry });

  assert.equal(run.sessionEvents[0].type, "tool/call");
  assert.equal(run.sessionEvents[1].type, "tool/result");
  assert.equal(run.sessionEvents[1].data.message.isError, true);
  assert.equal(run.sessionEvents[1].data.error.code, "interrupted");
  assert.equal(turnRegistry.get(agent.id), undefined);
});

test("end-to-end CodeBuddyAdapter + AcpDirector + fake-agent completes a real ACP turn", async () => {
  await withWorkspace(async (dir) => {
    const director = new AcpDirector(fakeConfig(), { idleTtlMs: 0 });
    const turnRegistry = new AcpTurnRegistry();
    const agent = makeAgent({ id: "real-1", cwd: dir, preset: "codebuddy" });
    const ctx = makeCtx(agent, { permissionPreset: FULL_ACCESS_PRESET });
    const adapter = new CodeBuddyAdapter({ director, ctx, turnRegistry });
    try {
      const steps = [];
      let stepNum = 0;
      while (stepNum < 5) {
        stepNum += 1;
        const blocks = [];
        let finish;
        for await (const chunk of adapter.stream({
          provider: "codebuddy",
          model: "default",
          sessionId: agent.id,
          messages: [{ role: "user", content: [{ type: "text", text: "hello from test" }] }]
        })) {
          if (chunk.type === "block-end") blocks.push(chunk.block);
          if (chunk.type === "finish") finish = chunk.reason;
        }
        const toolCalls = blocks.filter((b) => b.type === "tool-call");
        steps.push({ blocks, finish });
        if (!finish || toolCalls.length === 0) break;
        const res = await executeAcpToolBatch({ calls: toolCalls, agent, log: { turn: 1, step: stepNum } }, turnRegistry);
        if (res.concluded) break;
      }
      const text = steps.flatMap((s) => s.blocks).filter((b) => b.type === "text").map((b) => b.text).join("");
      assert.match(text, /hello world/);
      assert.equal(steps.at(-1).finish.kind, "stop");
    } finally {
      director.dispose();
    }
  });
});

test("auxiliary requests, missing workspace, SessionLoadError, and helpers behave cleanly", async () => {
  assert.equal(selectedModelId({ model: "m1" }), "m1");
  assert.equal(selectedModelId({ config: { model: "m2" }, model: "m1" }), "m2");
  assert.equal(selectedReasoningEffort({ reasoningEffort: "high" }), "high");
  assert.equal(
    titleFromTitleRequest({
      messages: [{ role: "user", content: [{ type: "text", text: 'Generate:\n[{"text":"修复登录页白屏问题"}]' }] }]
    }),
    "修复登录页白屏问题"
  );

  // session-title purpose does not touch director
  const titleChunks = [];
  for await (const chunk of streamTurn({
    purpose: "session-title",
    provider: "codebuddy",
    messages: [{ role: "user", content: [{ type: "text", text: "hello world" }] }]
  }, {})) {
    titleChunks.push(chunk);
  }
  assert.equal(titleChunks.find((c) => c.type === "text-delta").text, "hello world");

  // Unsupported purpose fails cleanly
  const unsupported = [];
  for await (const chunk of streamTurn({ purpose: "compaction", provider: "codebuddy", messages: [] }, {})) {
    unsupported.push(chunk);
  }
  assert.equal(unsupported.at(-1).reason.kind, "error");
  assert.equal(unsupported.at(-1).reason.failure.code, "UNSUPPORTED");

  // SessionLoadError surfaces clear Chinese message
  const agent = makeAgent({ cwd: "/repo" });
  const ctx = makeCtx(agent);
  const host = fakeHost(async () => {
    throw new SessionLoadError("session-not-found", "missing", { agentName: "CodeBuddy" });
  });
  const run = await runOfficialLoop({
    provider: "codebuddy",
    model: "m1",
    sessionId: agent.id,
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }]
  }, { director: { hostFor: () => host }, ctx, agent });
  assert.equal(run.steps[0].finish.kind, "error");
  assert.match(run.finalText, /无法恢复|会话/);
});

test("streamTurn reads image attachments and rejects missing workspace", async () => {
  await withWorkspace(async (dir) => {
    const imgPath = join(dir, "pic.png");
    await writeFile(imgPath, Buffer.from([137, 80, 78, 71]));
    let seenPrompt;
    const agent = makeAgent({ cwd: dir });
    const ctx = makeCtx(agent, {
      attachments: {
        async readImage() { return { ref: { mediaType: "image/png" }, data: Buffer.from([137, 80, 78, 71]) }; }
      }
    });
    const host = fakeHost(async ({ prompt, onEvent }) => {
      seenPrompt = prompt;
      onEvent({ type: "text", text: "saw image" });
    });

    const run = await runOfficialLoop({
      provider: "codebuddy",
      model: "m1",
      sessionId: agent.id,
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "describe" },
          { type: "image", attachment: { id: "att-1", mediaType: "image/png" } }
        ]
      }]
    }, { director: { hostFor: () => host }, ctx, agent });

    assert.equal(run.finalText, "saw image");
    assert.equal(seenPrompt.some((p) => p.type === "image"), true);

    // Missing workspace returns INVALID_ARGS
    const noWsAgent = makeAgent({ cwd: "" });
    const noWsRun = await runOfficialLoop({
      provider: "codebuddy",
      model: "m1",
      sessionId: noWsAgent.id,
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }]
    }, { director: { hostFor: () => host }, ctx: makeCtx(noWsAgent), agent: noWsAgent });
    assert.equal(noWsRun.steps[0].finish.kind, "error");
    assert.equal(noWsRun.steps[0].finish.failure.code, "INVALID_ARGS");
  });
});

test("releasing turnRegistry mid-tool aborts the continuation step instead of misreporting INVALID_ARGS", async () => {
  const agent = makeAgent({ id: "sess-rel", cwd: "/repo", preset: "agy" });
  const ctx = makeCtx(agent);
  const turnRegistry = new AcpTurnRegistry();
  const ac1 = new AbortController();
  let promptCount = 0;

  const host = fakeHost(async ({ onEvent }) => {
    promptCount += 1;
    if (promptCount === 1) {
      onEvent({
        type: "tool",
        toolCallId: "tc-rel",
        name: "bash",
        kind: "execute",
        status: "in_progress",
        rawInput: { command: "grok --fix" }
      });
      // Stay pending until released (simulating host/session disposal while DSH signal is still alive).
      await new Promise(() => {});
    }
    onEvent({ type: "text", text: "recovered on next turn" });
  });

  const origAppend = agent.session.append.bind(agent.session);
  agent.session.append = (type, data, intent) => {
    const res = origAppend(type, data, intent);
    if (type === "tool/call") setImmediate(() => turnRegistry.release(agent.id));
    return res;
  };

  // Step 1: emits tool-call and hands off to executeAcpToolBatch
  const messages = [{ role: "user", content: [{ type: "text", text: "review plugins" }] }];
  const step1Blocks = [];
  let step1Finish;
  for await (const chunk of streamTurn({
    provider: "agy",
    model: "gemini-4-neon",
    sessionId: agent.id,
    signal: ac1.signal,
    messages
  }, { director: { hostFor: () => host }, ctx, agent, turnRegistry })) {
    if (chunk.type === "block-end") step1Blocks.push(chunk.block);
    if (chunk.type === "finish") step1Finish = chunk.reason;
  }
  assert.equal(step1Finish.kind, "tool-calls");
  const toolCalls = step1Blocks.filter((b) => b.type === "tool-call");
  const batch = await executeAcpToolBatch({
    calls: toolCalls,
    signal: ac1.signal,
    agent,
    log: { turn: 1, step: 1 }
  }, turnRegistry);
  assert.equal(batch.results[0].result.error.info.code, "interrupted");

  // Step 2: DSH appends assistant tool-call + tool result + runtime-context and calls streamTurn again
  messages.push(
    { role: "assistant", content: toolCalls },
    { role: "tool", toolCallId: toolCalls[0].id, content: batch.results[0].result.content, isError: true },
    { role: "user", source: { kind: "runtime-context" }, content: [{ type: "text", text: "<system-reminder>cwd</system-reminder>" }] }
  );
  let step2Finish;
  for await (const chunk of streamTurn({
    provider: "agy",
    model: "gemini-4-neon",
    sessionId: agent.id,
    signal: ac1.signal,
    messages
  }, { director: { hostFor: () => host }, ctx, agent, turnRegistry })) {
    if (chunk.type === "finish") step2Finish = chunk.reason;
  }
  assert.equal(step2Finish.kind, "aborted");
  assert.equal(step2Finish.failure.code, "ABORTED");
  assert.match(step2Finish.failure.message, /中断/);
  assert.equal(promptCount, 1);

  // Even on a brand-new empty turnRegistry (e.g. plugin reload), a tool continuation must not report INVALID_ARGS
  let reloadFinish;
  for await (const chunk of streamTurn({
    provider: "agy",
    model: "gemini-4-neon",
    sessionId: agent.id,
    signal: new AbortController().signal,
    messages
  }, { director: { hostFor: () => host }, ctx, agent, turnRegistry: new AcpTurnRegistry() })) {
    if (chunk.type === "finish") reloadFinish = chunk.reason;
  }
  assert.equal(reloadFinish.kind, "aborted");
  assert.equal(reloadFinish.failure.code, "ABORTED");

  // A subsequent real user turn with a fresh signal starts cleanly
  const ac2 = new AbortController();
  const nextRun = await runOfficialLoop({
    provider: "agy",
    model: "gemini-4-neon",
    sessionId: agent.id,
    signal: ac2.signal,
    messages: [{ role: "user", content: [{ type: "text", text: "continue please" }] }]
  }, { director: { hostFor: () => host }, ctx, agent, turnRegistry });
  assert.equal(nextRun.finalText, "recovered on next turn");
  assert.equal(nextRun.steps[0].finish.kind, "stop");

  // A genuinely empty new user turn still returns INVALID_ARGS
  let emptyFinish;
  for await (const chunk of streamTurn({
    provider: "agy",
    model: "gemini-4-neon",
    sessionId: agent.id,
    signal: new AbortController().signal,
    messages: [{ role: "user", content: [{ type: "text", text: "   " }] }]
  }, { director: { hostFor: () => host }, ctx, agent, turnRegistry })) {
    if (chunk.type === "finish") emptyFinish = chunk.reason;
  }
  assert.equal(emptyFinish.kind, "error");
  assert.equal(emptyFinish.failure.code, "INVALID_ARGS");
});
