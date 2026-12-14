import test from "node:test";
import assert from "node:assert/strict";

import { recordQuestionReply } from "../src/dsh/question-reply.js";
import { userTurnContent, isToolContinuation } from "../src/dsh/prompt.js";
import { decisionFromApproval, resolveElicitationViaUserQuestions } from "../src/state/turn-machine.js";

function fakeAgent() {
  const events = [];
  return {
    events,
    session: {
      append(type, data, opts) {
        events.push({ type, data, opts });
        return { seq: events.length - 1, type, data };
      }
    }
  };
}

const QUESTIONS = [
  { id: "q1", question: "Which branch?", header: "Branch" },
  { id: "q2", question: "Add tests?" }
];

const ANSWERS = [
  { id: "q1", selected: ["main"] },
  { id: "q2", selected: [], custom: "yes" }
];

test("recordQuestionReply records the answered batch as an official user-question-reply", () => {
  const agent = fakeAgent();
  recordQuestionReply(agent, { callId: "call-1", questions: QUESTIONS, answers: ANSWERS });

  assert.equal(agent.events.length, 1);
  const [event] = agent.events;
  assert.equal(event.type, "user/message");
  assert.deepEqual(event.opts, { surfaceOp: "append" });
  assert.equal(event.data.source.kind, "user-question-reply");
  assert.equal(event.data.source.callId, "call-1");
  assert.equal(event.data.source.outcome, "answered");

  const payload = JSON.parse(event.data.content[0].text);
  assert.equal(payload.kind, "answer_to_pending_question");
  assert.equal(payload.tool, "ask_user_question");
  assert.equal(payload.callId, "call-1");
  assert.deepEqual(payload.questions, [
    { id: "q1", question: "Which branch?", header: "Branch" },
    { id: "q2", question: "Add tests?" }
  ]);
  assert.deepEqual(payload.answers, [
    { id: "q1", selected: ["main"] },
    { id: "q2", selected: [], custom: "yes" }
  ]);
});

test("recordQuestionReply skips cancellation and skipped batches", () => {
  const none = fakeAgent();
  recordQuestionReply(none, { callId: "c", questions: QUESTIONS, answers: [] });
  assert.equal(none.events.length, 0);

  const skipped = fakeAgent();
  recordQuestionReply(skipped, {
    callId: "c",
    questions: QUESTIONS,
    answers: [{ id: "q1", selected: [] }, { id: "q2", selected: [] }]
  });
  assert.equal(skipped.events.length, 0);
});

test("the reply record never leaks into the next ACP prompt", () => {
  const agent = fakeAgent();
  recordQuestionReply(agent, { callId: "call-1", questions: QUESTIONS, answers: ANSWERS });
  const reply = agent.events[0].data;
  const messages = [
    { role: "user", content: [{ type: "text", text: "do it" }], source: { kind: "user" } },
    reply,
    { role: "user", content: [{ type: "text", text: "continue" }], source: { kind: "user" } }
  ];
  const content = userTurnContent(messages);
  assert.deepEqual(content, [{ type: "text", text: "do it\n\ncontinue" }]);
  assert.equal(isToolContinuation(messages), false);
});

test("a reply record after tool results still counts as a tool continuation", () => {
  const agent = fakeAgent();
  recordQuestionReply(agent, { callId: "call-1", questions: QUESTIONS, answers: ANSWERS });
  const messages = [
    { role: "user", content: [{ type: "text", text: "do it" }], source: { kind: "user" } },
    { role: "tool", content: [{ type: "text", text: "ok" }] },
    agent.events[0].data
  ];
  assert.equal(isToolContinuation(messages), true);
});

function questionCtx(answer) {
  return {
    get(key) {
      if (key !== "userQuestions") return undefined;
      return { ask: async () => answer };
    }
  };
}

test("an answered ACP question permission echoes into the session", async () => {
  const agent = fakeAgent();
  const ctx = questionCtx({
    answers: [{ id: "q1", selected: ["main"] }, { id: "q2", selected: ["yes"] }]
  });
  const event = {
    id: "conn:perm:7",
    toolCallId: "tool-9",
    questions: QUESTIONS.map((q) => ({ answerKey: q.id, question: q.question, header: q.header })),
    options: []
  };
  const result = await decisionFromApproval(ctx, agent, event, undefined, "AskUserQuestion");
  assert.deepEqual(JSON.parse(result.optionId), { q1: ["main"], q2: ["yes"] });

  assert.equal(agent.events.length, 1);
  const payload = JSON.parse(agent.events[0].data.content[0].text);
  assert.equal(payload.callId, "tool-9");
  assert.deepEqual(payload.questions, [
    { id: "q1", question: "Which branch?", header: "Branch" },
    { id: "q2", question: "Add tests?" }
  ]);
});

test("an answered ACP elicitation echoes into the session", async () => {
  const agent = fakeAgent();
  const ctx = questionCtx({ answers: [{ id: "branch", selected: ["main"] }] });
  const form = {
    message: "",
    fields: [
      { name: "branch", title: "Branch", description: "", required: true, kind: "choice", options: [{ value: "main", label: "main" }], default: [] }
    ]
  };
  await resolveElicitationViaUserQuestions(ctx, agent, { id: "conn:elic:3", form }, undefined);
  assert.equal(agent.events.length, 1);
  const payload = JSON.parse(agent.events[0].data.content[0].text);
  assert.equal(payload.callId, "conn:elic:3");
  assert.deepEqual(payload.answers, [{ id: "branch", selected: ["main"] }]);
});
