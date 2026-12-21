import test from "node:test";
import assert from "node:assert/strict";

import { SubagentRouter } from "../src/state/subagent-router.js";
import { ToolCallStore } from "../src/state/tool-store.js";
import { TurnMachine } from "../src/state/turn-machine.js";
import { decisionFromApproval, resolveElicitationViaUserQuestions } from "../src/state/turn-helpers.js";
import { startMirroredSubagent } from "../src/dsh/subagent-mirror.js";
import { mapToolCall, mapToolResult } from "../src/dsh/tool-mapper.js";

function createFakeSessions() {
  const created = [];
  const service = {
    create(id, opts) {
      const events = [];
      const session = {
        id: id || `child-${created.length + 1}`,
        header: { version: 4, id: id || `child-${created.length + 1}`, createdAt: Date.now(), isSeeded: false, ...(opts && opts.meta ? opts.meta : {}) },
        events,
        snapshotEvents: () => events,
        append(type, data) {
          const ev = { seq: events.length + 1, type, data };
          events.push(ev);
          return ev;
        }
      };
      created.push(session);
      return session;
    }
  };
  return { created, service };
}

test("SubagentRouter links parent toolCallId <-> childSessionId 1:1 with zero heuristic stealing", () => {
  const mirrors = [];
  const router = new SubagentRouter({
    createMirror: (info) => {
      const m = { childId: `dsh-${mirrors.length + 1}`, ...info, close: async () => {} };
      mirrors.push(m);
      return m;
    }
  });

  // 1. Parent invokes two concurrent Agent tools
  const n1 = router.ensureForToolCall("tc-1", { label: "Audit A" });
  const n2 = router.ensureForToolCall("tc-2", { label: "Audit B" });
  assert.notEqual(n1, n2);

  // 2. ACP v2 tool_call_update arrives with `{ type: "session", sessionId }` linking them 1:1
  const linked1 = router.linkToolToSession("tc-1", "acp-child-1");
  const linked2 = router.linkToolToSession("tc-2", "acp-child-2");
  assert.equal(linked1, n1);
  assert.equal(linked2, n2);

  // 3. Child events route strictly by sessionId (v2) OR parentToolCallId (v1)
  assert.equal(router.resolveOwner({ sessionId: "acp-child-1" }, "acp-root").node, n1);
  assert.equal(router.resolveOwner({ sessionId: "acp-child-2" }, "acp-root").node, n2);
  assert.equal(router.resolveOwner({ sessionId: "acp-root", parentToolCallId: "tc-1" }, "acp-root").node, n1);

  // 4. Unattributed event on root NEVER gets stolen even if only 1 subagent exists!
  const routerSingle = new SubagentRouter({ createMirror: () => ({ childId: "c1", close: async () => {} }) });
  routerSingle.ensureForToolCall("only-sub", { label: "Solo" });
  const owner = routerSingle.resolveOwner({ sessionId: "acp-root", type: "tool", toolCallId: "parent-read" }, "acp-root");
  assert.equal(owner.kind, "root");
});

test("SubagentRouter merges out-of-order nodes when child events arrive before SessionReference link", () => {
  let closedCount = 0;
  const router = new SubagentRouter({
    createMirror: (info) => ({ childId: `m-${info.name}`, close: async () => { closedCount += 1; } })
  });

  // Child event arrives BEFORE parent tool_call links it
  const early = router.resolveOwner({ sessionId: "acp-child-early" }, "acp-root").node;
  assert.ok(early);
  const parentNode = router.ensureForToolCall("tc-late", { label: "Late Parent" });
  assert.notEqual(early, parentNode);

  // Explicit link merges both into one node
  const merged = router.linkToolToSession("tc-late", "acp-child-early");
  assert.equal(router.getBySessionId("acp-child-early"), merged);
  assert.equal(router.getByToolCallId("tc-late"), merged);
  assert.equal(router.allNodes().length, 1);
  assert.equal(closedCount, 1);
});

test("ToolCallStore is idempotent across incremental updates and extracts linkedSessionIds", () => {
  const store = new ToolCallStore();
  const r1 = store.upsert({ toolCallId: "t1", name: "Agent", title: "Agent", status: "in_progress" });
  assert.equal(r1.created, true);
  assert.equal(r1.becameTerminal, false);

  const r2 = store.upsert({
    toolCallId: "t1",
    status: "in_progress",
    content: [{ type: "session", sessionId: "child-9" }]
  });
  assert.equal(r2.created, false);
  assert.deepEqual(r2.newlyLinkedSessionIds, ["child-9"]);

  const r3 = store.upsert({ toolCallId: "t1", status: "completed", rawOutput: "All green" });
  assert.equal(r3.becameTerminal, true);
  assert.equal(r3.track.settled, true);
  assert.equal(r3.track.entry.rawOutput, "All green");
});

test("SubagentMirror writes official v3 descriptor + v1 catalog, streams tools, and supports multi-turn reuse", async () => {
  const { created, service } = createFakeSessions();
  const parentEvents = [];
  const parentSession = {
    id: "root-dsh",
    header: { cwd: "/tmp" },
    append(type, data) { parentEvents.push({ type, data }); return { seq: parentEvents.length }; }
  };

  let flushes = 0;
  let closed = false;
  const fakeFile = {
    async append() {},
    async flush() { flushes += 1; },
    async close() { closed = true; }
  };

  const handle = startMirroredSubagent({
    sessions: service,
    parentSession,
    sessionPersistence: { create: async () => fakeFile },
    name: "auditor",
    label: "Audit codebase",
    prompt: "Check security"
  });
  assert.ok(handle);

  // Verify official schemas
  const child = created[0];
  const desc = child.events.find((e) => e.type === "subagent/descriptor");
  assert.deepEqual(desc.data, { version: 3, mode: "one-shot", provider: "acp", label: "Audit codebase" });
  const cat = parentEvents.find((e) => e.type === "subagent/catalog");
  assert.equal(cat.data.version, 1);
  assert.equal(cat.data.mode, "one-shot");
  assert.equal(cat.data.childId, handle.childId);

  // Turn 1: thought + tool + endTurn
  handle.appendThought("Checking auth...");
  handle.recordTool({ id: "c1", name: "read", arguments: '{"file_path":"/tmp/a.js"}' }, { content: [{ type: "text", text: "ok" }], isError: false }, true);
  handle.appendAssistantChunk("Found 1 issue");
  handle.endTurn({ text: "Found 1 issue" });

  // Turn 2 (multi-turn reuse on the SAME child session!)
  handle.appendUserMessage("Fix that issue too");
  handle.appendAssistantChunk("Fixed!");
  handle.endTurn({ text: "Fixed!" });

  await handle.close();
  assert.equal(closed, true);
  assert.ok(flushes >= 1);

  const turnStarts = child.events.filter((e) => e.type === "turn/start");
  const turnEnds = child.events.filter((e) => e.type === "turn/end");
  assert.equal(turnStarts.length, 2);
  assert.equal(turnEnds.length, 2);
  assert.equal(turnStarts[0].data.turn, 1);
  assert.equal(turnStarts[1].data.turn, 2);
});

test("SubagentRouter applies Zed JSON Patch semantics, prevents cycles, and terminalizes on crash", async () => {
  let endedTurns = 0;
  const router = new SubagentRouter({
    rootSessionId: "root-1",
    createMirror: (info) => ({
      childId: `m-${info.name}`,
      endTurn: () => { endedTurns += 1; },
      flush: async () => {},
      close: async () => {}
    })
  });

  // Initial patch sets title, description, cwd, cancellable
  const n1 = router.patchAssociation("child-1", {
    parentSessionId: "root-1",
    hasTitle: true, title: "Reviewer",
    hasDescription: true, description: "Audit code",
    hasCwd: true, cwd: "/repo",
    hasCapabilities: true, cancellable: true,
    hasState: true, status: "running"
  });
  assert.equal(n1.label, "Reviewer");
  assert.equal(n1.cwd, "/repo");
  assert.equal(n1.cancellable, true);

  // Undefined fields remain unchanged; null clears title (falls back to description)
  router.patchAssociation("child-1", {
    hasTitle: true, title: null,
    hasCapabilities: true, cancellable: false
  });
  assert.equal(n1.title, "");
  assert.equal(n1.label, "Audit code");
  assert.equal(n1.cwd, "/repo");
  assert.equal(n1.cancellable, false);

  // Nested grandchild succeeds; cycles (self, root, grandchild->child) are rejected
  const grand = router.patchAssociation("grand-1", { parentSessionId: "child-1", hasTitle: true, title: "Leaf" });
  assert.equal(grand.parentSessionId, "child-1");
  assert.equal(router.patchAssociation("root-1", { parentSessionId: "child-1" }), null);
  assert.equal(router.patchAssociation("child-1", { parentSessionId: "child-1" }), null);
  assert.equal(router.patchAssociation("child-1", { parentSessionId: "grand-1" }), null);

  // Process crash terminalizes running subagents & tools
  n1.tools.upsert({ toolCallId: "t-open", name: "bash", status: "in_progress" });
  router.terminalizeRunning({ failed: true, error: "process crashed" });
  assert.equal(n1.status, "failed");
  assert.equal(n1.error, "process crashed");
  assert.equal(n1.tools.get("t-open").entry.status, "failed");
  assert.ok(endedTurns >= 2);
});

test("SubagentMirror flush() persists without closing file and flushPending() avoids duplicate text", async () => {
  const { created, service } = createFakeSessions();
  let flushes = 0;
  let closed = false;
  const fakeFile = {
    async append() {},
    async flush() { flushes += 1; },
    async close() { closed = true; }
  };

  const handle = startMirroredSubagent({
    sessions: service,
    sessionPersistence: { create: async () => fakeFile },
    name: "streamer",
    label: "Stream Test",
    prompt: "Go"
  });
  handle.appendAssistantChunk("First paragraph.\n");
  handle.flushPending();
  await handle.flush();
  assert.equal(closed, false, "flush() must keep file open for multi-turn carryover");
  assert.ok(flushes >= 1);

  handle.endTurn({ text: "First paragraph.\n" });
  const assistantMsgs = created[0].events.filter((e) => e.type === "assistant/message");
  assert.equal(assistantMsgs.length, 1, "endTurn must not duplicate already-flushed text");

  await handle.close();
  assert.equal(closed, true);
});

test("SubagentMirror writes explanatory fallback note when upstream emits zero child activity or output", async () => {
  const { created, service } = createFakeSessions();
  const handle = startMirroredSubagent({
    sessions: service,
    name: "agent-1",
    label: "Package Reviewer",
    agentLabel: "Antigravity",
    prompt: "Review package.json"
  });
  handle.endTurn({ text: "" });
  const assistantMsgs = created[0].events.filter((e) => e.type === "assistant/message");
  assert.equal(assistantMsgs.length, 1);
  assert.match(assistantMsgs[0].data.message.content[0].text, /Antigravity/);
  assert.match(assistantMsgs[0].data.message.content[0].text, /主对话/);
  await handle.close();
});

test("SubagentMirror supports DSH 0.3 sessionData.create + sessions.prepare/enter/announce/flush and V4 tool lifecycle", async () => {
  const order = [];
  const parentEvents = [];
  const parentSession = {
    id: "root-dsh-03",
    header: { cwd: "/tmp/ws", delegationDepth: 0 },
    append(type, data) {
      order.push(`parent:${type}`);
      parentEvents.push({ type, data });
      return { seq: parentEvents.length - 1 };
    }
  };

  let dataFlushes = 0;
  let dataClosed = false;
  let detached = false;
  let storeFlushes = 0;
  let announced = false;
  const liveMap = new Map();
  const childEvents = [];

  const sessionData = {
    async create(id, meta) {
      order.push(`sessionData.create:${id}`);
      await new Promise((r) => setTimeout(r, 15));
      return {
        header: { version: 4, id, createdAt: 1700000000000, isSeeded: false, ...meta },
        async flush() {
          dataFlushes += 1;
          order.push("data.flush");
        },
        async close() {
          dataClosed = true;
          order.push("data.close");
        }
      };
    }
  };

  const sessions = {
    prepare(data, opts) {
      assert.equal(opts.mode, "create");
      order.push("sessions.prepare");
      return {
        id: data.header.id,
        header: data.header,
        append(type, payload, surfaceOpts) {
          assert.equal(announced, true, "cannot append before sessions.announce completes");
          const ev = { seq: childEvents.length, type, data: payload, ...(surfaceOpts ? { surfaceOpts } : {}) };
          childEvents.push(ev);
          order.push(`child:${type}`);
          return ev;
        }
      };
    },
    enter(session) {
      order.push("sessions.enter");
      liveMap.set(session.id, session);
      return () => {
        detached = true;
        liveMap.delete(session.id);
        order.push("detach");
      };
    },
    announce(session) {
      order.push("sessions.announce");
      announced = true;
      assert.equal(liveMap.get(session.id), session);
    },
    async flush(session) {
      assert.equal(liveMap.get(session.id), session);
      storeFlushes += 1;
      order.push("sessions.flush");
      return true;
    },
    get(id) {
      return liveMap.get(id);
    }
  };

  const warnings = [];
  const handle = startMirroredSubagent({
    sessions,
    sessionData,
    logger: { warn: (m) => warnings.push(m) },
    parentSession,
    cwd: "/tmp/ws",
    name: "agent-1",
    label: "Inspect repo",
    prompt: "Check package.json"
  });

  assert.ok(handle);
  assert.ok(handle.childId, "childId must be available synchronously before async init finishes");

  // Buffer activity while sessionData.create is still pending
  handle.appendThought("Reading file");
  handle.recordTool(
    { id: "tc-1", name: "read", arguments: '{"file_path":"/tmp/ws/package.json"}' },
    { content: [{ type: "text", text: '{"name":"demo"}' }], isError: false },
    true
  );
  // Also start a tool call that never settles before endTurn (must be auto-closed for V4 validity)
  handle.recordTool({ id: "tc-open", name: "bash", arguments: '{"command":"sleep 10"}' }, undefined, false);
  handle.appendAssistantChunk("Done inspecting");
  handle.endTurn({ text: "Done inspecting" });

  await handle.flush();

  assert.equal(warnings.length, 0);
  assert.equal(dataFlushes, 1, "data.flush() must run once before enter() and never again after");
  assert.equal(storeFlushes, 1, "handle.flush() must call sessions.flush()");
  assert.equal(detached, false, "handle.flush() must keep child live in store");
  assert.equal(dataClosed, false, "handle.flush() must keep write handle open");
  assert.equal(liveMap.get(handle.childId), handle.session);

  // Verify exact DSH 0.3 initialization ordering
  const idxCreate = order.indexOf(`sessionData.create:${handle.childId}`);
  const idxPrepare = order.indexOf("sessions.prepare");
  const idxDataFlush = order.indexOf("data.flush");
  const idxEnter = order.indexOf("sessions.enter");
  const idxAnnounce = order.indexOf("sessions.announce");
  const idxDesc = order.indexOf("child:subagent/descriptor");
  const idxCat = order.indexOf("parent:subagent/catalog");
  const idxTurnStart = order.indexOf("child:turn/start");
  assert.ok(idxCreate < idxPrepare && idxPrepare < idxDataFlush && idxDataFlush < idxEnter && idxEnter < idxAnnounce);
  assert.ok(idxAnnounce < idxDesc && idxDesc < idxCat && idxCat < idxTurnStart);

  // Verify V4 tool lifecycle: every tool/call is preceded by assistant/message tool-call block and resolved before step/end
  const toolCalls = childEvents.filter((e) => e.type === "tool/call");
  const toolResults = childEvents.filter((e) => e.type === "tool/result");
  const advertisedIds = childEvents
    .filter((e) => e.type === "assistant/message")
    .flatMap((e) => (e.data.message.content || []).filter((b) => b.type === "tool-call").map((b) => b.id));
  assert.deepEqual(advertisedIds, ["tc-1", "tc-open"]);
  assert.equal(toolCalls.length, 2);
  assert.equal(toolResults.length, 2);
  assert.deepEqual(toolResults[0].surfaceOpts.sourceEventSeqs, [toolCalls[0].seq]);
  assert.deepEqual(toolResults[1].surfaceOpts.sourceEventSeqs, [toolCalls[1].seq]);
  assert.equal(toolResults[1].data.message.isError, true);

  // Verify parent catalog fact
  assert.equal(parentEvents.length, 1);
  assert.equal(parentEvents[0].type, "subagent/catalog");
  assert.equal(parentEvents[0].data.childId, handle.childId);
  assert.equal(parentEvents[0].data.version, 1);
  assert.equal(parentEvents[0].data.mode, "one-shot");

  // Close must flush, detach from store, and close data handle
  await handle.close();
  assert.equal(detached, true);
  assert.equal(dataClosed, true);
  assert.ok(storeFlushes >= 2);
});

test("SubagentMirror cleans up data handle and logs warning if DSH 0.3 prepare throws", async () => {
  let closed = false;
  const warnings = [];
  const handle = startMirroredSubagent({
    sessions: {
      prepare() { throw new Error("boom prepare"); },
      enter() { return () => {}; },
      announce() {}
    },
    sessionData: {
      async create(id, meta) {
        return { header: { id, ...meta }, async flush() {}, async close() { closed = true; } };
      }
    },
    logger: { warn: (m) => warnings.push(m) },
    name: "agent-1",
    label: "Fail test",
    prompt: "Run"
  });
  assert.ok(handle);
  await handle.flush();
  assert.equal(closed, true, "must release data handle on prepare error");
  assert.ok(warnings.some((w) => /boom prepare/.test(w)));
  await handle.close();
});

test("SubagentMirror emits api-session/status running transitions across multi-turn lifecycle", async () => {
  const { service } = createFakeSessions();
  const statusEvents = [];
  const ctx = {
    emit(event, id, running) {
      if (event === "api-session/status") statusEvents.push({ id, running });
    }
  };
  const handle = startMirroredSubagent({
    ctx,
    sessions: service,
    name: "agent-1",
    label: "Status check",
    prompt: "Check status"
  });
  assert.ok(handle);
  assert.deepEqual(statusEvents, [{ id: handle.childId, running: true }]);
  assert.equal(handle.isTurnOpen(), true);

  handle.endTurn({ text: "Done turn 1" });
  assert.deepEqual(statusEvents, [
    { id: handle.childId, running: true },
    { id: handle.childId, running: false }
  ]);
  assert.equal(handle.isTurnOpen(), false);

  // Multi-turn reuse re-emits running=true then false on close.
  handle.appendUserMessage("Follow-up");
  assert.deepEqual(statusEvents.at(-1), { id: handle.childId, running: true });
  await handle.close({ text: "Done turn 2" });
  assert.deepEqual(statusEvents.at(-1), { id: handle.childId, running: false });
});

test("mapToolResult includes kind=activation in subagent meta for DSH 0.3 subagentDetails", () => {
  const mapped = mapToolCall({
    toolCallId: "tc-sub-1",
    name: "invoke_subagent",
    rawInput: { role: "Protocol Reviewer", prompt: "Audit protocol layer" }
  });
  assert.equal(mapped.name, "subagent");

  const withId = mapToolResult({
    status: "completed",
    subagentId: "child-uuid-1",
    activationName: "agent-1"
  }, mapped);
  assert.deepEqual(withId.meta, {
    kind: "activation",
    subagentId: "child-uuid-1",
    name: "agent-1"
  });

  const nameOnly = mapToolResult({
    status: "completed",
    activationName: "agent-2"
  }, mapped);
  assert.deepEqual(nameOnly.meta, {
    kind: "activation",
    name: "agent-2"
  });
});

test("TurnMachine keeps async Antigravity invoke_subagent mirrors running until parent turn settles", async () => {
  const { created, service } = createFakeSessions();
  const statusEvents = [];
  const ctx = {
    sessions: service,
    emit(event, id, running) {
      if (event === "api-session/status") statusEvents.push({ id, running });
    }
  };
  let emitEvent;
  let resolvePrompt;
  const host = {
    agentId: "agy",
    sessionId: "acp-root-1",
    prompt(_input, _cwd, hooks) {
      emitEvent = hooks.onEvent;
      return new Promise((resolve) => { resolvePrompt = resolve; });
    }
  };
  const parentEvents = [];
  const agent = {
    id: "dsh-root",
    session: {
      id: "dsh-root",
      header: { cwd: "/tmp/ws", delegationDepth: 0 },
      append(type, data) { parentEvents.push({ type, data }); return { seq: parentEvents.length }; }
    }
  };

  const turn = new TurnMachine({
    host,
    sessionId: "dsh-root",
    agent,
    ctx,
    label: "Antigravity",
    prompt: [{ type: "text", text: "review codebase" }],
    cwd: "/tmp/ws",
    weakSubagentGuardMs: 0
  });

  emitEvent({
    type: "tool",
    sessionId: "acp-root-1",
    toolCallId: "call-sub-1",
    name: "invoke_subagent",
    title: "invoke_subagent",
    status: "in_progress",
    rawInput: { Role: "Protocol Reviewer", Prompt: "Review src/protocol" }
  });
  assert.equal(created.length, 1);
  const childId = created[0].id;
  assert.deepEqual(statusEvents, [{ id: childId, running: true }]);

  // Antigravity immediately completes invoke_subagent with empty output while subagent runs in background.
  emitEvent({
    type: "tool",
    sessionId: "acp-root-1",
    toolCallId: "call-sub-1",
    status: "completed"
  });
  const node = turn.subagentRouter.getByToolCallId("call-sub-1");
  assert.equal(node.status, "running", "async invoke_subagent must stay running while parent turn is active");
  assert.equal(node.mirror.isTurnOpen(), true);
  assert.deepEqual(statusEvents, [{ id: childId, running: true }]);

  // Once the parent turn finishes, the async subagent mirror cleanly ends and emits running=false.
  resolvePrompt({ stopReason: "end_turn" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(node.status, "done");
  assert.equal(node.mirror.isTurnOpen(), false);
  assert.deepEqual(statusEvents, [
    { id: childId, running: true },
    { id: childId, running: false }
  ]);
  await turn.cleanup();
});

test("decisionFromApproval and resolveElicitationViaUserQuestions fall back to agent.ctx services", async () => {
  const approvalCalls = [];
  const questionCalls = [];
  const agent = {
    id: "dsh-fallback",
    session: { id: "dsh-fallback", append() {} },
    ctx: {
      approval: {
        async request(req) {
          approvalCalls.push(req);
          return "allowed-once";
        }
      },
      userQuestions: {
        async ask(req) {
          questionCalls.push(req);
          return { answers: [{ id: "choice", selected: ["Yes"] }] };
        }
      }
    }
  };

  const approved = await decisionFromApproval(
    {},
    agent,
    { title: "Run shell", options: [{ optionId: "allow", kind: "allow_once" }] },
    undefined,
    "bash"
  );
  assert.equal(approved, "allow-once");
  assert.equal(approvalCalls.length, 1);

  const elic = await resolveElicitationViaUserQuestions(
    {},
    agent,
    {
      id: "elic-1",
      form: {
        mode: "form",
        message: "Pick",
        fields: [{ name: "choice", kind: "select", title: "Confirm", required: true, options: [{ value: "Yes", label: "Yes" }] }]
      }
    }
  );
  assert.equal(questionCalls.length, 1);
  assert.deepEqual(JSON.parse(elic.reply), { choice: "Yes" });
});
