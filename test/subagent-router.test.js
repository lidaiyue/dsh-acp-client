import test from "node:test";
import assert from "node:assert/strict";

import { SubagentRouter } from "../src/state/subagent-router.js";
import { ToolCallStore } from "../src/state/tool-store.js";
import { startMirroredSubagent } from "../src/dsh/subagent-mirror.js";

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
