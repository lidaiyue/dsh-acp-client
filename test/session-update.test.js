import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  applySessionUpdate,
  createSessionModel,
  eventFromUpdate,
  parseSessionUpdate,
  upsertToolRecord
} from "../lib/session-update.js";
import { eventFromUpdate as eventFromAcp } from "../lib/acp.js";
import { chunksFromEvent, closeAll } from "../lib/stream.js";
import { latestToolsFromText, toolTitles } from "../lib/tool-presentation.js";

test("acp.js still re-exports eventFromUpdate from the new module", () => {
  assert.equal(eventFromAcp, eventFromUpdate);
});

test("eventFromUpdate still maps message, thought, tool, and usage the same way", () => {
  assert.deepEqual(eventFromUpdate({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "hello" }
  }), { type: "text", text: "hello" });
  assert.deepEqual(eventFromUpdate({
    sessionUpdate: "agent_thought",
    content: { type: "text", text: "hmm" }
  }), { type: "thought", text: "hmm" });
  assert.deepEqual(eventFromUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "c1",
    title: "Read file",
    name: "read",
    kind: "read",
    status: "in_progress"
  }), {
    type: "tool",
    title: "Read file",
    status: "in_progress",
    name: "read",
    kind: "read",
    toolCallId: "c1"
  });
  assert.deepEqual(eventFromUpdate({ sessionUpdate: "usage_update", used: 10, size: 100 }), {
    type: "context",
    used: 10,
    size: 100
  });
  assert.equal(eventFromUpdate({ sessionUpdate: "usage_update" }), null);
});

test("unknown sessionUpdate variants are ignored and do not throw", () => {
  assert.equal(eventFromUpdate({ sessionUpdate: "not_a_real_variant", foo: 1 }), null);
  assert.equal(eventFromUpdate({ sessionUpdate: "_custom_vendor_thing", foo: 1 }), null);
  assert.equal(eventFromUpdate({}), null);
  assert.equal(eventFromUpdate(null), null);
  const viewed = parseSessionUpdate({ sessionUpdate: "not_a_real_variant", foo: 1 });
  assert.equal(viewed.ignored, true);
  assert.equal(viewed.kind, "not_a_real_variant");
  const model = createSessionModel();
  const applied = applySessionUpdate(model, { sessionUpdate: "not_a_real_variant", foo: 1 });
  assert.equal(applied.event, null);
  assert.equal(model.tools.size, 0);
  assert.equal(model.plans.size, 0);
});

test("v1 diffs and tool content are kept instead of being stripped by the v2 schema", () => {
  const event = eventFromUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "c1",
    status: "completed",
    rawOutput: { ok: true },
    content: [
      { type: "content", content: { type: "text", text: "done" } },
      { type: "diff", path: "/tmp/a.ts", oldText: "a", newText: "b" }
    ]
  });
  assert.equal(event.type, "tool");
  assert.equal(event.toolCallId, "c1");
  assert.deepEqual(event.rawOutput, { ok: true });
  assert.equal(event.content.length, 2);
  assert.equal(event.content[0].type, "content");
  assert.match(JSON.stringify(event.content[0]), /done/);
  assert.equal(event.content[1].type, "diff");
  assert.equal(event.content[1].path, "/tmp/a.ts");
  assert.equal(event.content[1].oldText, "a");
  assert.equal(event.content[1].newText, "b");
});

test("v2 diffs with changes and patch text are kept", () => {
  const event = eventFromUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "c2",
    content: [{
      type: "diff",
      changes: [{ path: "/tmp/a.ts", operation: "modify", oldText: "a", newText: "b" }],
      patch: { format: "unified", text: "--- a\n+++ b\n" }
    }]
  });
  assert.equal(event.content[0].type, "diff");
  assert.equal(event.content[0].changes[0].path, "/tmp/a.ts");
  assert.equal(event.content[0].changes[0].operation, "modify");
  assert.equal(event.content[0].changes[0].oldText, "a");
  assert.equal(event.content[0].changes[0].newText, "b");
  assert.equal(event.content[0].patch.format, "unified");
});

test("toolCallId upsert keeps omitted fields, null resets, and replaces content/locations whole", () => {
  const model = createSessionModel();
  applySessionUpdate(model, {
    sessionUpdate: "tool_call",
    toolCallId: "c1",
    title: "Search",
    name: "WebSearch",
    kind: "search",
    status: "in_progress",
    rawInput: { query: "news" },
    locations: [{ path: "/tmp/a.ts" }],
    content: [{ type: "content", content: { type: "text", text: "old" } }]
  });
  applySessionUpdate(model, {
    sessionUpdate: "tool_call_update",
    toolCallId: "c1"
  });
  const kept = model.tools.get("c1");
  assert.equal(kept.title, "Search");
  assert.equal(kept.name, "WebSearch");
  assert.equal(kept.kind, "search");
  assert.equal(kept.status, "in_progress");
  assert.deepEqual(kept.rawInput, { query: "news" });
  assert.equal(kept.locations[0].path, "/tmp/a.ts");
  assert.equal(kept.content.length, 1);

  applySessionUpdate(model, {
    sessionUpdate: "tool_call_update",
    toolCallId: "c1",
    status: "completed",
    title: null,
    content: [{ type: "content", content: { type: "text", text: "new" } }],
    locations: [{ path: "/tmp/b.ts" }],
    rawOutput: "out"
  });
  const done = model.tools.get("c1");
  assert.equal(done.title, undefined);
  assert.equal(done.name, "WebSearch");
  assert.equal(done.status, "completed");
  assert.equal(done.content.length, 1);
  assert.match(JSON.stringify(done.content[0]), /new/);
  assert.equal(done.locations[0].path, "/tmp/b.ts");
  assert.equal(done.rawOutput, "out");

  applySessionUpdate(model, {
    sessionUpdate: "tool_call_update",
    toolCallId: "c1",
    content: null,
    locations: null,
    rawOutput: null
  });
  const cleared = model.tools.get("c1");
  assert.deepEqual(cleared.content, []);
  assert.deepEqual(cleared.locations, []);
  assert.equal(cleared.rawOutput, undefined);
  assert.equal(cleared.status, "completed");
});

test("tool_call_content_chunk appends instead of replacing content", () => {
  const model = createSessionModel();
  applySessionUpdate(model, {
    sessionUpdate: "tool_call_update",
    toolCallId: "c1",
    title: "Shell",
    content: [{ type: "content", content: { type: "text", text: "one" } }]
  });
  applySessionUpdate(model, {
    sessionUpdate: "tool_call_content_chunk",
    toolCallId: "c1",
    content: { type: "content", content: { type: "text", text: "two" } }
  });
  const record = model.tools.get("c1");
  assert.equal(record.title, "Shell");
  assert.equal(record.content.length, 2);
  assert.match(JSON.stringify(record.content[0]), /one/);
  assert.match(JSON.stringify(record.content[1]), /two/);
});

test("tool_call_content_chunk caps accumulated content instead of growing unbounded", () => {
  const model = createSessionModel();
  for (let i = 0; i < 400; i++) {
    applySessionUpdate(model, {
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: "stream-big",
      content: { type: "content", content: { type: "text", text: `line-${i}-` + "z".repeat(400) } }
    });
  }
  const record = model.tools.get("stream-big");
  assert.ok(record.content.length < 260);
  assert.match(JSON.stringify(record.content.at(-1)), /line-399/);
});

test("cancelled is a valid tool status in the official 2.9.1 model", () => {
  const model = createSessionModel();
  applySessionUpdate(model, {
    sessionUpdate: "tool_call_update",
    toolCallId: "c1",
    status: "cancelled"
  });
  assert.equal(model.tools.get("c1").status, "cancelled");
  assert.equal(eventFromUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "c1",
    status: "cancelled"
  }).status, "cancelled");
});

test("plan, plan_update, and plan_removed are stored and not dropped", () => {
  const model = createSessionModel();
  applySessionUpdate(model, {
    sessionUpdate: "plan",
    entries: [
      { content: "step 1", priority: "medium", status: "pending" }
    ]
  });
  assert.equal(model.plans.size, 1);
  const first = model.plans.get("default");
  assert.equal(first.entries[0].content, "step 1");

  applySessionUpdate(model, {
    sessionUpdate: "plan_update",
    plan: {
      type: "items",
      planId: "p1",
      entries: [
        { content: "write tests", priority: "high", status: "in_progress" }
      ]
    }
  });
  assert.equal(model.plans.get("p1").entries[0].content, "write tests");
  applySessionUpdate(model, {
    sessionUpdate: "plan_update",
    plan: {
      type: "markdown",
      planId: "p1",
      content: "# New plan"
    }
  });
  assert.equal(model.plans.get("p1").type, "markdown");
  assert.equal(model.plans.get("p1").content, "# New plan");

  applySessionUpdate(model, { sessionUpdate: "plan_removed", planId: "p1" });
  assert.equal(model.plans.has("p1"), false);
  applySessionUpdate(model, { sessionUpdate: "plan_removed", planId: "missing" });
  assert.equal(model.plans.has("default"), true);

  const ev = eventFromUpdate({
    sessionUpdate: "plan_update",
    plan: { type: "items", planId: "p2", entries: [{ content: "x", priority: "low", status: "pending" }] }
  });
  assert.equal(ev.type, "plan");
  assert.equal(ev.action, "update");
  assert.equal(ev.planId, "p2");
});

test("upsertToolRecord is the shared omit/null/replace helper", () => {
  const first = upsertToolRecord(undefined, { toolCallId: "c1", title: "A", status: "pending" });
  const kept = upsertToolRecord(first, { toolCallId: "c1" });
  assert.equal(kept.title, "A");
  assert.equal(kept.status, "pending");
  const reset = upsertToolRecord(kept, { toolCallId: "c1", status: null, title: "B" });
  assert.equal(reset.status, "pending");
  assert.equal(reset.title, "B");
});

test("stream text records one rebuildable card per toolCallId and the map keeps later content", () => {
  const state = { nextIndex: 0 };
  const updates = [
    { sessionUpdate: "tool_call", toolCallId: "held", title: "WebSearch", status: "in_progress" }
  ];
  const events = updates.map(eventFromUpdate);
  events.push({ type: "text", text: "partial " });
  events.push(eventFromUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "held",
    status: "completed",
    content: [{ type: "diff", path: "/tmp/a.ts", oldText: "a", newText: "b" }],
    rawOutput: "ok"
  }));
  events.push({ type: "text", text: "answer" });
  const chunks = [];
  for (const event of events) chunks.push(...chunksFromEvent(event, state));
  chunks.push(...closeAll(state));
  const text = chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.text).join("");
  const cards = latestToolsFromText(text);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].status, "completed");
  assert.deepEqual(toolTitles(cards), ["WebSearch（已完成）"]);
  assert.equal(cards[0].summary, "含差异：/tmp/a.ts  +1 −1");
  assert.equal(cards[0].diffs[0].preview.includes("- a"), true);
  assert.equal(cards[0].diffs[0].preview.includes("+ b"), true);
  assert.match(text, /partial /);
  assert.match(text, /answer/);
  assert.equal(chunks.some((chunk) => chunk.type === "tool-call" || chunk.blockType === "tool-call"), false);
  const entry = state.tools.get("held");
  assert.equal(entry.status, "completed");
  assert.equal(entry.rawOutput, "ok");
  assert.equal(entry.content[0].type, "diff");
  assert.equal(entry.content[0].path, "/tmp/a.ts");
});

test("plan events are held on the stream state and do not become tool-call blocks", () => {
  const state = { nextIndex: 0 };
  const event = eventFromUpdate({
    sessionUpdate: "plan_update",
    plan: { type: "items", planId: "p1", entries: [{ content: "step", priority: "medium", status: "pending" }] }
  });
  const chunks = [...chunksFromEvent(event, state), ...closeAll(state)];
  assert.equal(state.plans.get("p1").plan.entries[0].content, "step");
  assert.equal(chunks.some((chunk) => chunk.blockType === "tool-call" || chunk.type === "tool-call-delta"), false);
  const text = chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.text).join("");
  assert.match(text, /```dsh-acp-plan/);
  assert.match(text, /计划了 1 项|正在执行 1 步计划/);
});

describe("parseSessionUpdate uses official schema output when it accepts the payload", () => {
  test("v2 tool_call_update and message chunks with messageId", () => {
    const tool = parseSessionUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "c1",
      title: "Reading",
      status: "pending"
    });
    assert.equal(tool.ignored, false);
    assert.equal(tool.source, "v2-schema");
    assert.equal(tool.parsed.toolCallId, "c1");
    const message = parseSessionUpdate({
      sessionUpdate: "agent_message_chunk",
      messageId: "m1",
      content: { type: "text", text: "hi" }
    });
    assert.equal(message.source, "v2-schema");
    assert.equal(message.ignored, false);
  });

  test("legacy message chunks without messageId still parse via the v1 schema", () => {
    const viewed = parseSessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "hi" }
    });
    assert.equal(viewed.ignored, false);
    assert.ok(viewed.source === "v1-schema" || viewed.source === "lenient");
    assert.equal(eventFromUpdate(viewed.raw).text, "hi");
  });
});
