import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { eventFromUpdate } from "../lib/acp.js";
import { AcpDirector } from "../lib/director.js";
import { CodeBuddyAdapter } from "../lib/adapter.js";
import { IMAGE_READ_ERROR, NO_PROMPT_MESSAGE, NO_WORKSPACE_MESSAGE, noPromptMessage } from "../lib/prompt.js";
import {
  agentOf,
  chunksFromEvent,
  closeAll,
  decisionFromApproval,
  isFullAccessSession,
  finishError,
  selectedModelId,
  selectedReasoningEffort,
  streamTurn,
  titleFromTitleRequest,
  titleMessagesOf
} from "../lib/stream.js";
import {
  answerPermission,
  pendingPermissionIds
} from "../lib/permission-bridge.js";
import { latestToolsFromText, parseToolFences, toolTitles } from "../lib/tool-presentation.js";
import { createSessionStore } from "../lib/session-store.js";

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
  const dir = await mkdtemp(join(tmpdir(), "dsh-acp-stream-"));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

function collect(chunks) {
  const text = [];
  const thoughts = [];
  const finishes = [];
  const usages = [];
  for (const chunk of chunks) {
    if (chunk.type === "text-delta") text.push(chunk.text);
    if (chunk.type === "reasoning-delta") thoughts.push(chunk.text);
    if (chunk.type === "finish") finishes.push(chunk);
    if (chunk.type === "usage") usages.push(chunk.usage);
    if (chunk.type === "tool-call" || chunk.type === "tool-call-delta" || chunk.blockType === "tool-call") {
      throw new Error("tool-call chunks must not be emitted");
    }
  }
  return { text: text.join(""), thoughts: thoughts.join(""), finish: finishes.at(-1), usages, chunks };
}

function userOptions(text, extras = {}) {
  return {
    provider: "codebuddy",
    model: "codebuddy",
    messages: [
      { role: "system", content: [{ type: "text", text: "DSH persona and tools stay here" }] },
      { role: "user", content: [{ type: "text", text }] }
    ],
    ...extras
  };
}

function mockAgent(cwd, id = "session-1") {
  return {
    id,
    session: { header: { cwd, agentPreset: "codebuddy" } },
    model: { current() { return { provider: "codebuddy", model: "codebuddy" }; }, select() {} }
  };
}

function mockCtx(agent, approval, extras = {}) {
  return {
    agents: {
      currentInitiator: () => agent,
      get: (id) => (agent && agent.id === id ? agent : undefined)
    },
    approval,
    attachments: extras.attachments,
    permissionPresets: extras.permissionPresets
  };
}

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PNG_BYTES = Buffer.from(PNG_BASE64, "base64");
const IMAGE_REF = {
  attachmentId: "sha256:abcdef0123456789deadbeef",
  mediaType: "image/png",
  bytes: PNG_BYTES.length,
  width: 1,
  height: 1
};

function readableAttachments() {
  return {
    async readImage(ref) {
      return { ref, data: PNG_BYTES };
    }
  };
}

function promptRequests(trace) {
  return String(trace).trim().split("\n").filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((row) => row.type === "request" && row.method === "session/prompt");
}

async function collectedStream(options, deps) {
  const chunks = [];
  for await (const chunk of streamTurn(options, deps)) chunks.push(chunk);
  return collect(chunks);
}

function toolLines(text) {
  return [...String(text).matchAll(/\[工具\][^\n]*/g)].map((match) => match[0]);
}

function cardsOf(text) {
  return latestToolsFromText(text);
}

function cardTitles(text) {
  return toolTitles(cardsOf(text));
}

function toolBlockIndexes(chunks) {
  const indexes = new Set();
  for (const chunk of chunks) {
    if (chunk.type === "text-delta" && typeof chunk.text === "string" && chunk.text.includes("```dsh-acp-tool")) {
      indexes.add(chunk.index);
    }
  }
  return [...indexes];
}

async function answerSoon(payload, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ids = pendingPermissionIds();
    if (ids.length > 0) return answerPermission(ids[0], payload);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("no pending permission");
}

function playToolEvents(events) {
  const state = { nextIndex: 0 };
  const chunks = [];
  for (const event of events) {
    chunks.push(...chunksFromEvent(event, state));
  }
  chunks.push(...closeAll(state));
  return { ...collect(chunks), chunks };
}

function playUpdates(updates, trailingEvents = []) {
  const events = [];
  for (const update of updates) {
    const event = eventFromUpdate(update);
    if (event !== null) events.push(event);
  }
  return playToolEvents([...events, ...trailingEvents]);
}

test("chunksFromEvent writes thoughts and tools as visible text, never tool-call blocks", () => {
  const seen = playToolEvents([
    { type: "thought", text: "planning" },
    { type: "tool", title: "Edit a.ts", status: "pending" },
    { type: "text", text: "done" }
  ]);
  assert.equal(seen.thoughts, "planning");
  assert.deepEqual(cardTitles(seen.text), ["Edit a.ts（等待中）"]);
  assert.equal(toolLines(seen.text).length, 0);
  assert.match(seen.text, /done/);
  assert.equal(seen.chunks.some((chunk) => chunk.blockType === "tool-call" || chunk.type === "tool-call-delta"), false);
  assert.ok(seen.chunks.some((chunk) => chunk.type === "block-end" && chunk.block.type === "reasoning"));
  assert.ok(seen.chunks.some((chunk) => chunk.type === "block-end" && chunk.block.type === "text"));
});

test("title-less tool_call_updates merge by toolCallId into one Chinese completed line", () => {
  const seen = playUpdates([
    { sessionUpdate: "tool_call", toolCallId: "s1", name: "WebSearch", kind: "search", status: "in_progress" },
    { sessionUpdate: "tool_call_update", toolCallId: "s1" },
    { sessionUpdate: "tool_call_update", toolCallId: "s1", status: "in_progress" },
    { sessionUpdate: "tool_call_update", toolCallId: "s1", title: "" },
    { sessionUpdate: "tool_call_update", toolCallId: "s1", title: '"2026年11月18日 A股收盘 情况"', status: "pending" },
    { sessionUpdate: "tool_call_update", toolCallId: "s1", status: "completed" },
    { sessionUpdate: "tool_call", toolCallId: "s2", name: "WebSearch", kind: "search", status: "in_progress" },
    { sessionUpdate: "tool_call_update", toolCallId: "s2" },
    { sessionUpdate: "tool_call_update", toolCallId: "s2", toolCall: { title: '"今日A股 行情"', status: "pending" } },
    { sessionUpdate: "tool_call_update", toolCall: { toolCallId: "s2", status: "completed" } }
  ]);
  const cards = cardsOf(seen.text);
  assert.equal(cards.length, 2);
  assert.deepEqual(toolTitles(cards), [
    "WebSearch：「2026年11月18日 A股收盘 情况」（已完成）",
    "WebSearch：「今日A股 行情」（已完成）"
  ]);
  assert.equal(cards.every((card) => card.status === "completed"), true);
  assert.equal(seen.chunks.some((chunk) => chunk.type === "tool-call" || chunk.blockType === "tool-call"), false);
  assert.equal(toolBlockIndexes(seen.chunks).length, 2);
});

test("two toolCallIds stay separate, and a later empty title keeps the previous one", () => {
  const seen = playUpdates([
    {
      sessionUpdate: "tool_call",
      toolCallId: "edit1",
      title: "Edit a.ts",
      name: "Edit",
      kind: "edit",
      status: "in_progress",
      locations: [{ path: "src/a.ts" }]
    },
    {
      sessionUpdate: "tool_call",
      toolCallId: "search1",
      name: "WebSearch",
      kind: "search",
      status: "in_progress",
      rawInput: { query: "今日A股 行情" }
    },
    { sessionUpdate: "tool_call_update", toolCallId: "edit1", title: "", status: "completed" },
    { sessionUpdate: "tool_call_update", toolCallId: "search1", status: "failed" }
  ]);
  const cards = cardsOf(seen.text);
  assert.equal(cards.length, 2);
  assert.deepEqual(toolTitles(cards), [
    "Edit a.ts（已完成）",
    "WebSearch：「今日A股 行情」（失败）"
  ]);
});

test("an unfinished tool is flushed once when assistant text starts and not again at end of turn", () => {
  const seen = playUpdates(
    [
      { sessionUpdate: "tool_call", toolCallId: "held", name: "WebSearch", kind: "search", status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "held" },
      { sessionUpdate: "tool_call_update", toolCallId: "held" }
    ],
    [{ type: "text", text: "answer" }]
  );
  assert.deepEqual(cardTitles(seen.text), ["WebSearch（进行中）"]);
  assert.equal(cardsOf(seen.text)[0].toolCallId, "held");
  assert.match(seen.text, /answer/);
});

test("a title-only WebSearch announcement keeps the name when the query title arrives", () => {
  const seen = playUpdates([
    { sessionUpdate: "tool_call", toolCallId: "s1", title: "WebSearch", status: "in_progress" },
    { sessionUpdate: "tool_call", toolCallId: "s2", title: "WebSearch", status: "in_progress" },
    { sessionUpdate: "tool_call_update", toolCallId: "s1", title: '"2026年11月18日 A股 收盘 上证指数 深证成指 创业板指 涨跌"', status: "completed" },
    { sessionUpdate: "tool_call_update", toolCallId: "s2", title: '"今日A股收评 2026-11-18 板块 资金"', status: "completed" },
    { sessionUpdate: "tool_call", toolCallId: "s3", title: "WebSearch", status: "in_progress" },
    { sessionUpdate: "tool_call", toolCallId: "s4", title: "WebSearch", status: "in_progress" },
    { sessionUpdate: "tool_call_update", toolCallId: "s3", title: '"11月18日 稀土板块 大跌 中国稀土 跌停 原因 有色金属"', status: "completed" },
    { sessionUpdate: "tool_call_update", toolCallId: "s4", title: '"11月18日 A股 涨停 跌停 家数 涨跌比 情绪"', status: "completed" }
  ]);
  assert.deepEqual(cardTitles(seen.text), [
    "WebSearch：「2026年11月18日 A股 收盘 上证指数 深证成指 创业板指 涨跌」（已完成）",
    "WebSearch：「今日A股收评 2026-11-18 板块 资金」（已完成）",
    "WebSearch：「11月18日 稀土板块 大跌 中国稀土 跌停 原因 有色金属」（已完成）",
    "WebSearch：「11月18日 A股 涨停 跌停 家数 涨跌比 情绪」（已完成）"
  ]);
  assert.equal(cardsOf(seen.text).every((card) => card.status === "completed"), true);
});

test("a flushed in-progress tool is not repeated when it later completes", () => {
  const events = [];
  for (const update of [
    { sessionUpdate: "tool_call", toolCallId: "held", title: "WebSearch", status: "in_progress" }
  ]) {
    const event = eventFromUpdate(update);
    if (event !== null) events.push(event);
  }
  events.push({ type: "text", text: "partial " });
  events.push(eventFromUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "held",
    title: '"今日A股 行情"',
    status: "completed"
  }));
  events.push({ type: "text", text: "answer" });
  const seen = playToolEvents(events);
  const cards = cardsOf(seen.text);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].toolCallId, "held");
  assert.equal(cards[0].status, "completed");
  assert.deepEqual(toolTitles(cards), ["WebSearch：「今日A股 行情」（已完成）"]);
  assert.equal(parseToolFences(seen.text).length >= 2, true);
  assert.equal(toolBlockIndexes(seen.chunks).length, 1);
  assert.match(seen.text, /partial /);
  assert.match(seen.text, /answer/);
});

test("output-only tool updates stay out of the durable text and block-end keeps one fence", () => {
  const big = "x".repeat(50000);
  const seen = playUpdates([
    { sessionUpdate: "tool_call", toolCallId: "shell1", name: "Bash", kind: "execute", status: "in_progress", rawOutput: "start" },
    { sessionUpdate: "tool_call_update", toolCallId: "shell1", status: "in_progress", rawOutput: big },
    { sessionUpdate: "tool_call_update", toolCallId: "shell1", status: "in_progress", rawOutput: big + "more" },
    { sessionUpdate: "tool_call_update", toolCallId: "shell1", status: "completed", rawOutput: "done-out" }
  ]);
  const deltas = seen.chunks.filter((chunk) => chunk.type === "text-delta" && String(chunk.text).includes("```dsh-acp-tool"));
  assert.equal(deltas.length, 2);
  assert.equal(deltas.some((chunk) => chunk.text.includes(big)), false);
  assert.equal(deltas[0].text.includes("start"), false);
  assert.match(deltas[1].text, /done-out/);
  const ends = seen.chunks.filter((chunk) => chunk.type === "block-end" && chunk.block && String(chunk.block.text).includes("```dsh-acp-tool"));
  assert.equal(ends.length, 1);
  assert.equal(parseToolFences(ends[0].block.text).length, 1);
  assert.equal(parseToolFences(ends[0].block.text)[0].status, "completed");
  assert.match(ends[0].block.text, /done-out/);
  assert.equal(ends[0].block.text.includes(big), false);
  const cards = cardsOf(seen.text);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].status, "completed");
  assert.equal(cards[0].output, "done-out");
});

test("an in-progress tool is recorded as cancelled, not left stuck in progress", () => {
  const state = { nextIndex: 0 };
  const chunks = [...chunksFromEvent({
    type: "tool",
    toolCallId: "held",
    title: "WebSearch",
    status: "in_progress"
  }, state)];
  assert.equal(cardsOf(collect(chunks).text)[0].status, "in_progress");
  const entry = state.tools.get("held");
  entry.status = "cancelled";
  chunks.push(...closeAll(state));
  const seen = collect(chunks);
  const cards = cardsOf(seen.text);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].status, "cancelled");
  assert.deepEqual(toolTitles(cards), ["WebSearch（已取消）"]);
  assert.equal(toolBlockIndexes(seen.chunks).length, 1);
});

test("streamTurn talks ACP with the fake agent and ignores the DSH system prompt", async () => {
  await withWorkspace(async (dir) => {
    const director = new AcpDirector(fakeConfig());
    const agent = mockAgent(dir);
    try {
      const seen = await collectedStream(userOptions("hello there"), {
        director,
        ctx: mockCtx(agent)
      });
      assert.equal(seen.thoughts, "thinking");
      assert.equal(seen.text, "hello world (1)");
      assert.equal(seen.finish.reason.kind, "stop");
    } finally {
      director.dispose();
    }
  });
});

test("streamTurn forwards only typed user text and passes cwd via session/new, not runtime-context", async () => {
  await withWorkspace(async (dir) => {
    const trace = join(dir, "trace.jsonl");
    const director = new AcpDirector(fakeConfig({ FAKE_ACP_TRACE: trace }));
    const agent = mockAgent(dir);
    const reminder = [
      "<system-reminder>",
      "The following information describes your current session:",
      "",
      `Workspace: ${dir}`,
      "File policy: danger-full-access.",
      "Current DeepSeek Harness Web GUI: http://127.0.0.1:3080",
      "</system-reminder>"
    ].join("\n");
    try {
      const seen = await collectedStream({
        provider: "codebuddy",
        model: "codebuddy",
        messages: [
          { role: "system", content: [{ type: "text", text: "powered by DeepSeek Harness" }] },
          { role: "user", content: [{ type: "text", text: "请介绍下你自己" }] },
          {
            role: "user",
            source: { kind: "runtime-context", form: "snapshot", sections: [] },
            content: [{ type: "text", text: reminder }]
          }
        ]
      }, { director, ctx: mockCtx(agent) });
      assert.equal(seen.finish.reason.kind, "stop");
      const rows = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      const created = rows.find((row) => row.type === "request" && row.method === "session/new");
      assert.ok(created);
      assert.equal(created.params.cwd, dir);
      const prompt = promptRequests(await readFile(trace, "utf8"))[0].params.prompt;
      assert.deepEqual(prompt, [{ type: "text", text: "请介绍下你自己" }]);
    } finally {
      director.dispose();
    }
  });
});

test("a second turn in the same DSH session reuses the ACP process", async () => {
  await withWorkspace(async (dir) => {
    const trace = join(dir, "trace.jsonl");
    const director = new AcpDirector(fakeConfig({ FAKE_ACP_TRACE: trace }));
    const agent = mockAgent(dir, "same");
    const deps = { director, ctx: mockCtx(agent) };
    try {
      const first = await collectedStream(userOptions("one"), deps);
      const second = await collectedStream(userOptions("two"), deps);
      assert.equal(first.text, "hello world (1)");
      assert.equal(second.text, "hello world (2)");
      const methods = (await readFile(trace, "utf8")).trim().split("\n")
        .map((line) => JSON.parse(line))
        .filter((row) => row.type === "request")
        .map((row) => row.method);
      assert.deepEqual(methods, ["initialize", "session/new", "session/prompt", "session/prompt"]);
    } finally {
      director.dispose();
    }
  });
});

test("two DSH sessions get isolated ACP hosts", async () => {
  await withWorkspace(async (dir) => {
    const director = new AcpDirector(fakeConfig());
    const a = mockAgent(dir, "a");
    const b = mockAgent(dir, "b");
    try {
      const first = await collectedStream(userOptions("one"), { director, ctx: mockCtx(a) });
      const other = await collectedStream(userOptions("one"), { director, ctx: mockCtx(b) });
      assert.equal(first.text, "hello world (1)");
      assert.equal(other.text, "hello world (1)");
      assert.notEqual(director.hostFor("a"), director.hostFor("b"));
    } finally {
      director.dispose();
    }
  });
});

test("a missing workspace or empty user prompt ends the stream with a clear error", async () => {
  const director = new AcpDirector(fakeConfig());
  try {
    const missing = await collectedStream(userOptions("hi"), {
      director,
      ctx: mockCtx(mockAgent(""))
    });
    assert.equal(missing.finish.reason.kind, "error");
    assert.equal(missing.finish.reason.failure.message, NO_WORKSPACE_MESSAGE);
    const empty = await collectedStream(userOptions(""), {
      director,
      ctx: mockCtx(mockAgent("/tmp"))
    });
    assert.equal(empty.finish.reason.kind, "error");
    assert.equal(empty.finish.reason.failure.message, noPromptMessage("CodeBuddy"));
    const agyEmpty = await collectedStream({ provider: "agy", model: "gemini-4-neon", messages: [] }, {
      director,
      ctx: mockCtx({ id: "s-agy", session: { header: { cwd: "/tmp", agentPreset: "agy" } } })
    });
    assert.equal(agyEmpty.finish.reason.failure.message, noPromptMessage("Antigravity"));
  } finally {
    director.dispose();
  }
});

test("permission requests go through the option overlay and never auto-approve", async () => {
  await withWorkspace(async (dir) => {
    const trace = join(dir, "trace.jsonl");
    const director = new AcpDirector(fakeConfig({ FAKE_ACP_TRACE: trace }));
    const agent = mockAgent(dir);
    try {
      const pending = collectedStream(userOptions("need permission"), {
        director,
        ctx: mockCtx(agent)
      });
      const answered = answerSoon({ optionId: "allow-once", decision: "allow-once" });
      const seen = await pending;
      assert.equal((await answered).ok, true);
      assert.match(seen.text, /chose allow-once/);
      const cards = cardsOf(seen.text);
      assert.ok(cards.some((card) => card.permission && card.permission.resolved === true));
      const outcome = (await readFile(trace, "utf8")).trim().split("\n")
        .map((line) => JSON.parse(line))
        .find((row) => row.type === "permission-outcome");
      assert.equal(outcome.outcome.outcome.outcome, "selected");
      assert.equal(outcome.outcome.outcome.optionId, "allow-once");
    } finally {
      director.dispose();
    }
  });
});

test("a missing agent or overlay decision rejects, and abort cancels", async () => {
  assert.equal(await decisionFromApproval({}, undefined, { title: "edit" }), "reject");
  assert.equal(await decisionFromApproval({}, { id: "a" }, { title: "edit" }), "reject");
  const allowed = decisionFromApproval({}, { id: "a" }, {
    id: "r-allow",
    title: "edit",
    options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }]
  });
  assert.equal(answerPermission("r-allow", { optionId: "allow-once" }).ok, true);
  assert.deepEqual(await allowed, { optionId: "allow-once" });
  const rejected = decisionFromApproval({}, { id: "a" }, { id: "r-reject", title: "edit" });
  assert.equal(answerPermission("r-reject", { decision: "reject" }).ok, true);
  assert.equal(await rejected, "reject");
  const cancelled = decisionFromApproval({}, { id: "a" }, { id: "r-cancel", title: "edit" });
  assert.equal(answerPermission("r-cancel", { decision: "cancelled" }).ok, true);
  assert.equal(await cancelled, "cancelled");
  const abort = new AbortController();
  abort.abort();
  assert.equal(await decisionFromApproval({}, { id: "a" }, { id: "r-abort", title: "edit" }, abort.signal), "cancelled");
});

test("danger-full-access sessions allow ACP permissions without official approval.request", async () => {
  let called = 0;
  const agent = mockAgent("/tmp");
  const ctx = mockCtx(agent, {
    async request() {
      called += 1;
      return "rejected";
    },
    effectivePolicy() { return "never"; }
  }, {
    permissionPresets: { current() { return "danger-full-access"; } }
  });
  assert.equal(isFullAccessSession(ctx, agent), true);
  assert.equal(await decisionFromApproval(ctx, agent, { title: "Bash：ls" }), "allow-once");
  assert.equal(await decisionFromApproval(ctx, agent, {
    title: "Bash：ls",
    options: [{ optionId: "allow-always", name: "Always", kind: "allow_always" }]
  }), "allow-always");
  assert.equal(called, 0);
});

test("workspace-write sessions still go through the option overlay", async () => {
  const agent = mockAgent("/tmp");
  const ctx = mockCtx(agent, undefined, {
    permissionPresets: { current() { return "workspace-write"; } }
  });
  assert.equal(isFullAccessSession(ctx, agent), false);
  const pending = decisionFromApproval(ctx, agent, { id: "r-ws", title: "Bash：ls" });
  assert.deepEqual(pendingPermissionIds(), ["r-ws"]);
  assert.equal(answerPermission("r-ws", { decision: "allow-once" }).ok, true);
  assert.equal(await pending, "allow-once");
});

test("aborting a mid-turn permission cancels it to the agent", async () => {
  await withWorkspace(async (dir) => {
    const trace = join(dir, "trace.jsonl");
    const director = new AcpDirector(fakeConfig({ FAKE_ACP_TRACE: trace }));
    const agent = mockAgent(dir);
    const abort = new AbortController();
    try {
      const pending = collectedStream(userOptions("need permission then drop", { signal: abort.signal }), {
        director,
        ctx: mockCtx(agent)
      });
      const abortWhenAsked = (async () => {
        const start = Date.now();
        while (Date.now() - start < 3000) {
          if (pendingPermissionIds().length > 0) {
            abort.abort();
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error("permission never appeared");
      })();
      const seen = await pending;
      await abortWhenAsked;
      assert.equal(seen.finish.reason.kind, "aborted");
      const deadline = Date.now() + 3000;
      let outcome;
      while (Date.now() < deadline) {
        try {
          const lines = (await readFile(trace, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
          outcome = lines.find((row) => row.type === "permission-outcome");
          if (outcome !== undefined) break;
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.ok(outcome, "agent should receive a cancelled permission outcome");
      const result = outcome.outcome.outcome;
      assert.equal(result.outcome, "cancelled");
      assert.equal(result.optionId, undefined);
    } finally {
      director.dispose();
    }
  });
});


test("aborting a hanging ACP turn ends the stream as aborted", async () => {
  await withWorkspace(async (dir) => {
    const director = new AcpDirector(fakeConfig({ FAKE_ACP_PROTOCOL: "2" }));
    const abort = new AbortController();
    try {
      const pending = collectedStream(userOptions("hang-prompt please", { signal: abort.signal }), {
        director,
        ctx: mockCtx(mockAgent(dir))
      });
      setTimeout(() => abort.abort(), 40);
      const seen = await pending;
      assert.equal(seen.finish.reason.kind, "aborted");
    } finally {
      director.dispose();
    }
  });
});

test("auxiliary purpose requests never start an ACP process", async () => {
  const director = new AcpDirector(fakeConfig());
  try {
    const seen = await collectedStream(userOptions("Write a README for the parser", { purpose: "session-title" }), {
      director,
      ctx: mockCtx(mockAgent("/tmp/unused"))
    });
    assert.equal(seen.text, "Write a README for the");
    assert.equal(seen.finish.reason.kind, "stop");
    assert.equal(director.hosts.size, 0);
  } finally {
    director.dispose();
  }
});

test("a compaction purpose is refused instead of answered with a title", async () => {
  const director = new AcpDirector(fakeConfig());
  try {
    const seen = await collectedStream(userOptions("Summarise this long conversation", { purpose: "compaction" }), {
      director,
      ctx: mockCtx(mockAgent("/tmp/unused"))
    });
    assert.equal(seen.finish.reason.kind, "error");
    assert.equal(seen.finish.reason.failure.code, "UNSUPPORTED");
    // Nothing was streamed as正文: a title here would silently replace the summary.
    assert.equal(seen.text, "");
    assert.equal(director.hosts.size, 0);
  } finally {
    director.dispose();
  }
});

function titleRequest(messages, seq = 10) {
  return {
    provider: "codebuddy",
    model: "codebuddy",
    purpose: "session-title",
    messages: [
      { role: "system", content: [{ type: "text", text: "Create a concise title for an AI coding-assistant session." }] },
      {
        role: "user",
        content: [{
          type: "text",
          text: `Generate the session title from this JSON array of human messages:\n${JSON.stringify(messages.map((text) => ({ seq, text })))}`
        }]
      }
    ]
  };
}

test("session-title requests decode the framed human messages", () => {
  assert.deepEqual(titleMessagesOf(titleRequest(["请介绍下你自己"]).messages), [{ seq: 10, text: "请介绍下你自己" }]);
  assert.equal(titleMessagesOf([{ role: "user", content: [{ type: "text", text: "plain prompt" }] }]), null);
  assert.equal(
    titleFromTitleRequest({ messages: [{ role: "user", content: [{ type: "text", text: "plain prompt" }] }] }),
    "plain prompt"
  );
  assert.equal(titleFromTitleRequest(titleRequest([""])), "");
  assert.equal(
    titleFromTitleRequest(titleRequest(['@"sql/茂名工程/4. 已上线/20261127/script.sql" @mmcp/ 检查脚本中的提示词是否与测试环境一致'])),
    "检查脚本中的提示词是"
  );
  assert.equal(
    titleFromTitleRequest(titleRequest(["@dsh-acp-client/"])),
    "@dsh-acp-client/"
  );
});

test("session-title uses the user's words, never the instruction text", async () => {
  const director = new AcpDirector(fakeConfig());
  try {
    const seen = await collectedStream(titleRequest(["请介绍下你自己"]), {
      director,
      ctx: mockCtx(mockAgent("/tmp/unused"))
    });
    assert.equal(seen.text, "请介绍下你自己");
    assert.doesNotMatch(seen.text, /Generate the session title/);
    assert.equal(seen.finish.reason.kind, "stop");
    assert.equal(director.hosts.size, 0);

    const ascii = await collectedStream(
      titleRequest(["Can you fix the failing **unit** tests in `lib/stream.js`?"]),
      { director, ctx: mockCtx(mockAgent("/tmp/unused")) }
    );
    assert.equal(ascii.text, "Can you fix the failing");
    assert.equal(director.hosts.size, 0);
  } finally {
    director.dispose();
  }
});

test("agentOf prefers the loop initiator and falls back to session id lookup", () => {
  const agent = mockAgent("/tmp/p", "s1");
  assert.equal(agentOf(mockCtx(agent), { sessionId: "s1" }), agent);
  const ctx = {
    agents: {
      currentInitiator: () => undefined,
      get: (id) => id === "s1" ? agent : undefined
    }
  };
  assert.equal(agentOf(ctx, { sessionId: "s1" }), agent);
  assert.equal(agentOf({}, {}), undefined);
});

test("finishError carries a machine code", () => {
  const chunk = finishError("nope", "INVALID_ARGS");
  assert.equal(chunk.reason.kind, "error");
  assert.equal(chunk.reason.failure.code, "INVALID_ARGS");
});

test("selectedModelId prefers config.model over options.model", () => {
  assert.equal(selectedModelId({ model: "hy4std" }), "hy4std");
  assert.equal(selectedModelId({ model: "hy4std", config: { model: "glm-5.3" } }), "glm-5.3");
  assert.equal(selectedModelId({}), "");
});

test("selectedReasoningEffort reads official options or config", () => {
  assert.equal(selectedReasoningEffort({ reasoningEffort: "high" }), "high");
  assert.equal(selectedReasoningEffort({ reasoningEffort: "high", config: { reasoningEffort: "low" } }), "high");
  assert.equal(selectedReasoningEffort({ config: { reasoningEffort: "xhigh" } }), "xhigh");
  assert.equal(selectedReasoningEffort({}), "");
});

test("choosing a CodeBuddy model calls official session/set_config_option before prompt", async () => {
  await withWorkspace(async (dir) => {
    const trace = join(dir, "trace.jsonl");
    const director = new AcpDirector(fakeConfig({ FAKE_ACP_TRACE: trace }));
    const agent = mockAgent(dir);
    try {
      const seen = await collectedStream(userOptions("hello there", { model: "hy4std" }), {
        director,
        ctx: mockCtx(agent)
      });
      assert.equal(seen.finish.reason.kind, "stop");
      const rows = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      const requests = rows.filter((row) => row.type === "request");
      assert.deepEqual(requests.map((row) => row.method), [
        "initialize",
        "session/new",
        "session/set_config_option",
        "session/prompt"
      ]);
      const switchReq = requests.find((row) => row.method === "session/set_config_option");
      assert.equal(switchReq.params.configId, "model");
      assert.equal(switchReq.params.value, "hy4std");
      assert.equal(typeof switchReq.params.sessionId, "string");
      assert.notEqual(switchReq.params.sessionId, "");
    } finally {
      director.dispose();
    }
  });
});

test("falls back to session/set_model when set_config_option is missing", async () => {
  await withWorkspace(async (dir) => {
    const trace = join(dir, "trace.jsonl");
    const director = new AcpDirector(fakeConfig({
      FAKE_ACP_TRACE: trace,
      FAKE_ACP_NO_SET_CONFIG: "1"
    }));
    const agent = mockAgent(dir);
    try {
      const seen = await collectedStream(userOptions("hello there", { config: { model: "kimi-k3.1-pro" } }), {
        director,
        ctx: mockCtx(agent)
      });
      assert.equal(seen.finish.reason.kind, "stop");
      const requests = (await readFile(trace, "utf8")).trim().split("\n")
        .map((line) => JSON.parse(line))
        .filter((row) => row.type === "request");
      assert.deepEqual(requests.map((row) => row.method), [
        "initialize",
        "session/new",
        "session/set_config_option",
        "session/set_model",
        "session/prompt"
      ]);
      const fallback = requests.find((row) => row.method === "session/set_model");
      assert.equal(fallback.params.model, "kimi-k3.1-pro");
      assert.equal(typeof fallback.params.sessionId, "string");
    } finally {
      director.dispose();
    }
  });
});

test("the dummy codebuddy model does not send a model switch", async () => {
  await withWorkspace(async (dir) => {
    const trace = join(dir, "trace.jsonl");
    const director = new AcpDirector(fakeConfig({ FAKE_ACP_TRACE: trace }));
    const agent = mockAgent(dir);
    try {
      await collectedStream(userOptions("one", { model: "codebuddy" }), {
        director,
        ctx: mockCtx(agent)
      });
      const methods = (await readFile(trace, "utf8")).trim().split("\n")
        .map((line) => JSON.parse(line))
        .filter((row) => row.type === "request")
        .map((row) => row.method);
      assert.deepEqual(methods, ["initialize", "session/new", "session/prompt"]);
    } finally {
      director.dispose();
    }
  });
});

function injectError(name) {
  return new Error(`cannot get property "${name}" without inject`);
}

function throwingCtx() {
  return {
    get agents() { throw injectError("agents"); },
    get approval() { throw injectError("approval"); }
  };
}

test("agentOf and decisionFromApproval swallow Cordis inject getter throws", async () => {
  const ctx = throwingCtx();
  assert.equal(agentOf(ctx, { sessionId: "s1" }), undefined);
  assert.equal(await decisionFromApproval(ctx, { id: "a" }, { title: "edit" }), "reject");
});

test("streamTurn does not crash when agents and approval getters throw inject errors", async () => {
  const director = new AcpDirector(fakeConfig());
  try {
    const seen = await collectedStream(userOptions("hi"), { director, ctx: throwingCtx() });
    assert.equal(seen.finish.reason.kind, "error");
    assert.equal(seen.finish.reason.failure.message, NO_WORKSPACE_MESSAGE);
    assert.notEqual(seen.finish.reason.failure.message, injectError("agents").message);
  } finally {
    director.dispose();
  }
});

test("choosing a reasoning effort calls official session/set_config_option for thought_level", async () => {
  await withWorkspace(async (dir) => {
    const trace = join(dir, "trace.jsonl");
    const director = new AcpDirector(fakeConfig({ FAKE_ACP_TRACE: trace }));
    const agent = mockAgent(dir);
    try {
      const seen = await collectedStream(userOptions("hello there", { model: "hy4std", reasoningEffort: "high" }), {
        director,
        ctx: mockCtx(agent)
      });
      assert.equal(seen.finish.reason.kind, "stop");
      const requests = (await readFile(trace, "utf8")).trim().split("\n")
        .map((line) => JSON.parse(line))
        .filter((row) => row.type === "request");
      assert.deepEqual(requests.map((row) => row.method), [
        "initialize",
        "session/new",
        "session/set_config_option",
        "session/set_config_option",
        "session/prompt"
      ]);
      const configReqs = requests.filter((row) => row.method === "session/set_config_option");
      assert.equal(configReqs[0].params.configId, "model");
      assert.equal(configReqs[0].params.value, "hy4std");
      assert.equal(configReqs[1].params.configId, "thought_level");
      assert.equal(configReqs[1].params.value, "high");
      assert.equal(typeof configReqs[1].params.sessionId, "string");
      assert.notEqual(configReqs[1].params.sessionId, "");
    } finally {
      director.dispose();
    }
  });
});

test("the current thought_level value is not sent again, and config.reasoningEffort is accepted", async () => {
  await withWorkspace(async (dir) => {
    const trace = join(dir, "trace.jsonl");
    const director = new AcpDirector(fakeConfig({ FAKE_ACP_TRACE: trace }));
    const agent = mockAgent(dir);
    try {
      await collectedStream(userOptions("hello there", { config: { reasoningEffort: "enabled" } }), {
        director,
        ctx: mockCtx(agent)
      });
      const methods = (await readFile(trace, "utf8")).trim().split("\n")
        .map((line) => JSON.parse(line))
        .filter((row) => row.type === "request")
        .map((row) => row.method);
      assert.deepEqual(methods, ["initialize", "session/new", "session/prompt"]);
    } finally {
      director.dispose();
    }
  });
});

test("ACP v2 model and effort switches send the tagged config value", async () => {
  await withWorkspace(async (dir) => {
    const trace = join(dir, "trace.jsonl");
    const director = new AcpDirector(fakeConfig({ FAKE_ACP_TRACE: trace, FAKE_ACP_PROTOCOL: "2" }));
    const agent = mockAgent(dir);
    try {
      const seen = await collectedStream(userOptions("hello there", { model: "glm-5.3", reasoningEffort: "high" }), {
        director,
        ctx: mockCtx(agent)
      });
      assert.equal(seen.finish.reason.kind, "stop");
      const requests = (await readFile(trace, "utf8")).trim().split("\n")
        .map((line) => JSON.parse(line))
        .filter((row) => row.type === "request");
      const configReqs = requests.filter((row) => row.method === "session/set_config_option");
      assert.equal(configReqs.length, 2);
      for (const req of configReqs) {
        // The v2 SDK validates this shape; the flat v1 shape is -32602.
        assert.equal(req.params.type, "id");
        assert.equal(typeof req.params.value, "string");
      }
      assert.equal(configReqs[0].params.configId, "model");
      assert.equal(configReqs[0].params.value, "glm-5.3");
      assert.equal(configReqs[1].params.configId, "thought_level");
      assert.equal(configReqs[1].params.value, "high");
    } finally {
      director.dispose();
    }
  });
});

test("ACP v2 never guesses thought_level when the agent advertises no effort option", async () => {
  await withWorkspace(async (dir) => {
    const trace = join(dir, "trace.jsonl");
    const director = new AcpDirector(fakeConfig({
      FAKE_ACP_TRACE: trace,
      FAKE_ACP_PROTOCOL: "2",
      FAKE_ACP_NO_CATALOG: "1"
    }));
    const agent = mockAgent(dir);
    try {
      const seen = await collectedStream(userOptions("hello there", { reasoningEffort: "high" }), {
        director,
        ctx: mockCtx(agent)
      });
      assert.equal(seen.finish.reason.kind, "stop");
      const methods = (await readFile(trace, "utf8")).trim().split("\n")
        .map((line) => JSON.parse(line))
        .filter((row) => row.type === "request")
        .map((row) => row.method);
      assert.deepEqual(methods, ["initialize", "session/new", "session/prompt"]);
    } finally {
      director.dispose();
    }
  });
});

test("streamTurn forwards mixed text and image ACP blocks in official order", async () => {

  await withWorkspace(async (dir) => {
    const trace = join(dir, "trace.jsonl");
    const director = new AcpDirector(fakeConfig({ FAKE_ACP_TRACE: trace }));
    const agent = mockAgent(dir);
    try {
      const seen = await collectedStream({
        provider: "codebuddy",
        model: "codebuddy",
        messages: [
          { role: "system", content: [{ type: "text", text: "DSH persona stays here" }] },
          { role: "user", content: [
            { type: "text", text: "look at " },
            { type: "image", attachment: IMAGE_REF },
            { type: "text", text: " please" }
          ] }
        ]
      }, { director, ctx: mockCtx(agent, undefined, { attachments: readableAttachments() }) });
      assert.equal(seen.finish.reason.kind, "stop");
      const prompt = promptRequests(await readFile(trace, "utf8"))[0].params.prompt;
      assert.deepEqual(prompt, [
        { type: "text", text: "look at " },
        { type: "image", data: PNG_BASE64, mimeType: "image/png" },
        { type: "text", text: " please" }
      ]);
    } finally {
      director.dispose();
    }
  });
});

test("streamTurn allows an image-only user turn", async () => {
  await withWorkspace(async (dir) => {
    const trace = join(dir, "trace.jsonl");
    const director = new AcpDirector(fakeConfig({ FAKE_ACP_TRACE: trace }));
    const agent = mockAgent(dir);
    try {
      const seen = await collectedStream({
        provider: "codebuddy",
        model: "codebuddy",
        messages: [{ role: "user", content: [{ type: "image", attachment: IMAGE_REF }] }]
      }, { director, ctx: mockCtx(agent, undefined, { attachments: readableAttachments() }) });
      assert.equal(seen.finish.reason.kind, "stop");
      const prompt = promptRequests(await readFile(trace, "utf8"))[0].params.prompt;
      assert.equal(prompt.length, 1);
      assert.equal(prompt[0].type, "image");
      assert.equal(prompt[0].mimeType, "image/png");
      assert.equal(prompt[0].data, PNG_BASE64);
    } finally {
      director.dispose();
    }
  });
});

test("streamTurn fails closed when an image cannot be read", async () => {
  const director = new AcpDirector(fakeConfig());
  try {
    const seen = await collectedStream({
      provider: "codebuddy",
      model: "codebuddy",
      messages: [{ role: "user", content: [{ type: "image", attachment: IMAGE_REF }] }]
    }, {
      director,
      ctx: mockCtx(mockAgent("/tmp"), undefined, {
        attachments: { async readImage() { throw new Error("corrupt"); } }
      })
    });
    assert.equal(seen.finish.reason.kind, "error");
    assert.equal(seen.finish.reason.failure.message, IMAGE_READ_ERROR);
  } finally {
    director.dispose();
  }
});

test("streamTurn emits a usage chunk from official PromptResponse.usage and diffs later totals", async () => {
  await withWorkspace(async (dir) => {
    const director = new AcpDirector(fakeConfig({
      FAKE_ACP_USAGE_TURNS: JSON.stringify([
        { inputTokens: 100, outputTokens: 40, totalTokens: 140, cachedReadTokens: 8 },
        { inputTokens: 250, outputTokens: 90, totalTokens: 340, cachedReadTokens: 20 }
      ])
    }));
    const agent = mockAgent(dir, "usage-session");
    const deps = { director, ctx: mockCtx(agent) };
    try {
      const first = await collectedStream(userOptions("one"), deps);
      const second = await collectedStream(userOptions("two"), deps);
      assert.deepEqual(first.usages, [{
        inputTokens: 100,
        outputTokens: 40,
        totalTokens: 140,
        cacheReadTokens: 8
      }]);
      assert.deepEqual(second.usages, [{
        inputTokens: 150,
        outputTokens: 50,
        totalTokens: 200,
        cacheReadTokens: 12
      }]);
      const finish = second.chunks.filter((chunk) => chunk.type === "finish").at(-1);
      const usageIndex = second.chunks.findIndex((chunk) => chunk.type === "usage");
      const finishIndex = second.chunks.lastIndexOf(finish);
      assert.ok(usageIndex >= 0 && usageIndex < finishIndex);
    } finally {
      director.dispose();
    }
  });
});

test("streamTurn does not invent usage when the agent reports none, and skips a non-monotonic later total", async () => {
  await withWorkspace(async (dir) => {
    const silent = new AcpDirector(fakeConfig());
    const agent = mockAgent(dir, "silent");
    try {
      const seen = await collectedStream(userOptions("hello there"), { director: silent, ctx: mockCtx(agent) });
      assert.deepEqual(seen.usages, []);
    } finally {
      silent.dispose();
    }

    const shrinking = new AcpDirector(fakeConfig({
      FAKE_ACP_USAGE_TURNS: JSON.stringify([
        { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
        { inputTokens: 80, outputTokens: 30, totalTokens: 110 }
      ])
    }));
    const other = mockAgent(dir, "shrink");
    const deps = { director: shrinking, ctx: mockCtx(other) };
    try {
      const first = await collectedStream(userOptions("one"), deps);
      const second = await collectedStream(userOptions("two"), deps);
      assert.equal(first.usages.length, 1);
      assert.deepEqual(second.usages, []);
    } finally {
      shrinking.dispose();
    }
  });
});

test("usage_update size is preferred over the hardcoded context window", async () => {
  await withWorkspace(async (dir) => {
    const director = new AcpDirector(fakeConfig({
      FAKE_ACP_USAGE_UPDATE: JSON.stringify({ used: 48000, size: 200000 })
    }));
    const adapter = new CodeBuddyAdapter({ director });
    const before = await adapter.resolveModel("codebuddy", "glm-5.3");
    assert.equal(before.context.contextWindow, 1_000_000);
    try {
      const seen = await collectedStream(userOptions("hello there"), {
        director,
        ctx: mockCtx(mockAgent(dir))
      });
      assert.equal(seen.finish.reason.kind, "stop");
      assert.deepEqual(seen.usages, []);
      assert.equal(director.reportedContextWindow, 200000);
      const after = await adapter.resolveModel("codebuddy", "glm-5.3");
      assert.equal(after.context.contextWindow, 200000);
    } finally {
      director.dispose();
    }
  });
});

test("later session text is not blocked while a permission is waiting", async () => {
  await withWorkspace(async (dir) => {
    const director = new AcpDirector(fakeConfig());
    const agent = mockAgent(dir);
    let sawLiveText = false;
    try {
      const chunks = [];
      const pending = (async () => {
        for await (const chunk of streamTurn(userOptions("need live-permission"), {
          director,
          ctx: mockCtx(agent)
        })) {
          chunks.push(chunk);
          const text = chunks.filter((item) => item.type === "text-delta").map((item) => item.text).join("");
          if (text.includes("working while we wait") && !sawLiveText) {
            sawLiveText = true;
            const ids = pendingPermissionIds();
            if (ids.length > 0) answerPermission(ids[0], { decision: "allow-once" });
          }
        }
        return collect(chunks);
      })();
      const seen = await Promise.race([
        pending,
        new Promise((_, reject) => setTimeout(() => reject(new Error("permission blocked later session updates")), 3000))
      ]);
      assert.equal(sawLiveText, true);
      assert.match(seen.text, /working while we wait/);
      assert.match(seen.text, /chose allow-once/);
    } finally {
      director.dispose();
    }
  });
});

test("allow_always is selected by optionId and is not remembered by the client", async () => {
  await withWorkspace(async (dir) => {
    const trace = join(dir, "trace.jsonl");
    const director = new AcpDirector(fakeConfig({ FAKE_ACP_TRACE: trace }));
    const agent = mockAgent(dir);
    try {
      const seen = await collectedStream(userOptions("need always permission"), {
        director,
        ctx: mockCtx(agent, {
          async request() {
            return "allowed-once";
          }
        }, {
          permissionPresets: { current() { return "danger-full-access"; } }
        })
      });
      assert.match(seen.text, /chose allow-always/);
      const outcome = (await readFile(trace, "utf8")).trim().split("\n")
        .map((line) => JSON.parse(line))
        .find((row) => row.type === "permission-outcome");
      assert.equal(outcome.outcome.outcome.outcome, "selected");
      assert.equal(outcome.outcome.outcome.optionId, "allow-always");
    } finally {
      director.dispose();
    }
  });
});


test("danger-full-access does not auto-approve question prompts", async () => {
  const ctx = {
    permissionPresets: { current() { return "danger-full-access"; } }
  };
  const agent = { id: "a", session: {} };
  assert.equal(isFullAccessSession(ctx, agent), true);
  const pending = decisionFromApproval(ctx, agent, {
    id: "r-questions",
    title: "Ask",
    questions: [{ question: "Which file?", options: [{ label: "a.ts" }] }],
    options: [{ optionId: "allow-once", name: "Submit", kind: "allow_once" }]
  });
  assert.equal(answerPermission("r-questions", { answers: { "Which file?": "a.ts" } }).ok, true);
  const result = await pending;
  assert.equal(typeof result, "object");
  assert.equal(result.answers["Which file?"], "a.ts");
});

test("streamTurn emits a plan fence in process-summary language", async () => {
  await withWorkspace(async (dir) => {
    const director = new AcpDirector(fakeConfig());
    try {
      const seen = await collectedStream(userOptions("show-plan please"), {
        director,
        ctx: mockCtx(mockAgent(dir))
      });
      assert.match(seen.text, /```dsh-acp-plan/);
      assert.match(seen.text, /正在执行 2 步计划/);
      assert.match(seen.text, /plan ready/);
      assert.equal(seen.chunks.some((chunk) => chunk.type === "tool-call"), false);
    } finally {
      director.dispose();
    }
  });
});

test("streamTurn renders notice and compaction as one-line notice fences", async () => {
  await withWorkspace(async (dir) => {
    const director = new AcpDirector(fakeConfig());
    try {
      const notice = await collectedStream(userOptions("notice-me"), {
        director,
        ctx: mockCtx(mockAgent(dir))
      });
      assert.match(notice.text, /```dsh-acp-notice/);
      assert.match(notice.text, /agent notice/);
      const compact = await collectedStream(userOptions("compact-me"), {
        director,
        ctx: mockCtx(mockAgent(dir, "session-2"))
      });
      assert.match(compact.text, /```dsh-acp-notice/);
      assert.match(compact.text, /已压缩上下文|compacted/);
    } finally {
      director.dispose();
    }
  });
});

test("subagent tools stay on the parent card instead of becoming top-level tool fences", async () => {
  await withWorkspace(async (dir) => {
    const director = new AcpDirector(fakeConfig());
    try {
      const seen = await collectedStream(userOptions("subagent-me"), {
        director,
        ctx: mockCtx(mockAgent(dir))
      });
      assert.match(seen.text, /```dsh-acp-subagent/);
      assert.match(seen.text, /Explore/);
      const tools = latestToolsFromText(seen.text);
      const childTool = tools.find((item) => item.toolCallId === "child-read");
      assert.equal(childTool, undefined);
      const card = tools.find((item) => item.type === "subagent");
      assert.ok(card);
      assert.equal(card.entries[0].toolCallId, "child-read");
      assert.match(seen.text, /parent after child/);
    } finally {
      director.dispose();
    }
  });
});

test("elicitation/create is answered through the form overlay", async () => {
  await withWorkspace(async (dir) => {
    const director = new AcpDirector(fakeConfig());
    try {
      const pending = collectedStream(userOptions("elicit-me"), {
        director,
        ctx: mockCtx(mockAgent(dir))
      });
      const started = Date.now();
      let ids = [];
      while (Date.now() - started < 3000) {
        ids = pendingPermissionIds();
        if (ids.length > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(ids.length > 0, "expected a pending elicitation");
      assert.equal(answerPermission(ids[0], { reply: JSON.stringify({ color: "red" }) }).ok, true);
      const seen = await pending;
      assert.match(seen.text, /```dsh-acp-elicit/);
      assert.match(seen.text, /form accept/);
    } finally {
      director.dispose();
    }
  });
});

test("session/load resumes a saved ACP session and drops replayed history", async () => {
  await withWorkspace(async (dir) => {
    const store = createSessionStore({ path: join(dir, "sessions.json") });
    const trace = join(dir, "trace.jsonl");
    const agent = mockAgent(dir, "same");
    const env = { FAKE_ACP_LOAD_SESSION: "1", FAKE_ACP_TRACE: trace };
    const director = new AcpDirector(fakeConfig(env), { sessionStore: store });
    try {
      const first = await collectedStream(userOptions("hello there"), { director, ctx: mockCtx(agent) });
      assert.equal(first.text, "hello world (1)");
      assert.equal(store.get("same", "codebuddy").acpSessionId, "sess-fake-1");
    } finally {
      director.dispose();
    }
    const director2 = new AcpDirector(fakeConfig(env), { sessionStore: store });
    try {
      const second = await collectedStream(userOptions("again"), { director: director2, ctx: mockCtx(agent) });
      assert.equal(second.text.includes("replayed-history"), false);
      assert.equal(second.text.includes("echo replay"), false);
      assert.match(second.text, /hello world \(1\)/);
      const methods = (await readFile(trace, "utf8")).trim().split("\n")
        .map((line) => JSON.parse(line))
        .filter((row) => row.type === "request")
        .map((row) => row.method);
      assert.deepEqual(methods, ["initialize", "session/new", "session/prompt", "initialize", "session/load", "session/prompt"]);
    } finally {
      director2.dispose();
    }
  });
});

test("a failed session/load tells the user to send another message, then the next turn starts fresh", async () => {
  await withWorkspace(async (dir) => {
    const store = createSessionStore({ path: join(dir, "sessions.json") });
    const trace = join(dir, "trace.jsonl");
    const agent = mockAgent(dir, "same");
    const director = new AcpDirector(fakeConfig({ FAKE_ACP_LOAD_SESSION: "1", FAKE_ACP_TRACE: trace }), { sessionStore: store });
    try {
      await collectedStream(userOptions("hello there"), { director, ctx: mockCtx(agent) });
    } finally {
      director.dispose();
    }
    const fail = new AcpDirector(fakeConfig({
      FAKE_ACP_LOAD_SESSION: "1",
      FAKE_ACP_LOAD_FAIL: "1",
      FAKE_ACP_TRACE: trace
    }), { sessionStore: store });
    try {
      const seen = await collectedStream(userOptions("try again"), { director: fail, ctx: mockCtx(agent) });
      assert.equal(seen.finish.reason.kind, "error");
      assert.match(seen.text, /请再发送一条消息/);
      assert.match(seen.finish.reason.failure.message, /请再发送一条消息/);
      assert.equal(store.get("same", "codebuddy").startFresh, true);
    } finally {
      fail.dispose();
    }
    const fresh = new AcpDirector(fakeConfig({ FAKE_ACP_LOAD_SESSION: "1", FAKE_ACP_TRACE: trace }), { sessionStore: store });
    try {
      const third = await collectedStream(userOptions("new session"), { director: fresh, ctx: mockCtx(agent) });
      assert.equal(third.finish.reason.kind, "stop");
      assert.match(third.text, /hello world \(1\)/);
      const methods = (await readFile(trace, "utf8")).trim().split("\n")
        .map((line) => JSON.parse(line))
        .filter((row) => row.type === "request")
        .map((row) => row.method);
      assert.ok(methods.includes("session/load"));
      assert.equal(methods.at(-2), "session/new");
      assert.equal(methods.at(-1), "session/prompt");
    } finally {
      fresh.dispose();
    }
  });
});

test("catalog refresh does not call session/load even when a session id is stored", async () => {
  await withWorkspace(async (dir) => {
    const store = createSessionStore({ path: join(dir, "sessions.json") });
    store.save("session-1", "codebuddy", { acpSessionId: "sess-fake-1", cwd: dir });
    const trace = join(dir, "trace.jsonl");
    const director = new AcpDirector(fakeConfig({ FAKE_ACP_LOAD_SESSION: "1", FAKE_ACP_TRACE: trace }), { sessionStore: store });
    try {
      await director.fetchCatalog(dir, "codebuddy");
      const methods = (await readFile(trace, "utf8")).trim().split("\n")
        .map((line) => JSON.parse(line))
        .filter((row) => row.type === "request")
        .map((row) => row.method);
      assert.deepEqual(methods, ["initialize", "session/new"]);
      assert.equal(store.get("session-1", "codebuddy").acpSessionId, "sess-fake-1");
      assert.equal(store.get("session-1", "codebuddy").startFresh, false);
    } finally {
      director.dispose();
    }
  });
});

test("a never-ask approval policy is not full access", () => {
  // `never` means the host auto-rejects every approval question. Reading it as
  // "nothing is asked, so allow everything" inverted the user's setting.
  const ctx = { approval: { effectivePolicy() { return "never"; } } };
  const agent = { id: "a", session: {} };
  assert.equal(isFullAccessSession(ctx, agent), false);
});
