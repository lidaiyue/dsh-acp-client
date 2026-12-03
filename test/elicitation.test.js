import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  answerForm,
  elicitationToUserQuestions,
  elicitationValuesFromAnswers,
  formOf
} from "../src/protocol/permission.js";
import { AcpSessionRuntime, DEFAULT_PERMISSION_TIMEOUT_MS } from "../src/protocol/runtime.js";
import { TurnMachine, drainTurnStep } from "../src/state/turn-machine.js";

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-acp-elic-"));
  return Promise.resolve().then(() => fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function writeFakeAgent(dir, body) {
  const script = join(dir, "agent.mjs");
  writeFileSync(script, body, "utf8");
  return { command: process.execPath, args: [script] };
}

test("formOf + elicitationToUserQuestions collapses paired q1/q1_other into one DSH question and routes option vs custom answers", () => {
  const form = formOf({
    mode: "form",
    message: "The agent has a question.",
    requestedSchema: {
      type: "object",
      properties: {
        q1: {
          type: "string",
          title: "第 2 点冲突确认：请问怎么处理？",
          oneOf: [
            { const: "opt_0", title: "(Recommended) 临时一并注释掉" },
            { const: "opt_1", title: "改为校验机构数 >= 3" },
            { const: "opt_2", title: "保持原逻辑" }
          ]
        },
        q1_other: {
          type: "string",
          title: "Other",
          description: "Optional free-form answer to: 第 2 点冲突确认：请问怎么处理？"
        }
      }
    }
  });

  const questions = elicitationToUserQuestions(form);
  assert.equal(questions.length, 1);
  assert.equal(questions[0].id, "q1");
  assert.equal(questions[0].question, "第 2 点冲突确认：请问怎么处理？");
  assert.equal(questions[0].options.length, 3);
  assert.equal(questions[0].options[0].label, "(Recommended) 临时一并注释掉");

  // Case 1: User selects an option
  const optValues = elicitationValuesFromAnswers(form, {
    answers: [{ id: "q1", selected: ["(Recommended) 临时一并注释掉"] }]
  });
  assert.deepEqual(optValues, { q1: "opt_0" });
  assert.deepEqual(answerForm(form, JSON.stringify(optValues)).response, {
    action: "accept",
    content: { q1: "opt_0" }
  });

  // Case 2: User types free-text in DSH's inline "Other" box
  const customValues = elicitationValuesFromAnswers(form, {
    answers: [{ id: "q1", selected: [], custom: "先按方案一处理，下周再恢复" }]
  });
  assert.deepEqual(customValues, { q1_other: "先按方案一处理，下周再恢复" });
  assert.deepEqual(answerForm(form, JSON.stringify(customValues)).response, {
    action: "accept",
    content: { q1_other: "先按方案一处理，下周再恢复" }
  });

  // Case 3: User skips
  const skipValues = elicitationValuesFromAnswers(form, {
    answers: [{ id: "q1", selected: [] }]
  });
  assert.deepEqual(skipValues, {});
  assert.deepEqual(answerForm(form, JSON.stringify(skipValues)).response, {
    action: "accept",
    content: {}
  });
});

test("formOf parses items.anyOf for multi-select arrays and routes both selected options and custom text", () => {
  const form = formOf({
    mode: "form",
    message: "The agent has a question.",
    requestedSchema: {
      type: "object",
      properties: {
        q1: {
          type: "array",
          title: "Select target environments",
          items: {
            anyOf: [
              { const: "dev", title: "Development" },
              { const: "prod", title: "Production" }
            ]
          }
        },
        q1_other: {
          type: "string",
          title: "Other",
          description: "Optional free-form answer to: Select target environments"
        }
      }
    }
  });

  const questions = elicitationToUserQuestions(form);
  assert.equal(questions.length, 1);
  assert.equal(questions[0].multiSelect, true);
  assert.deepEqual(questions[0].options, [{ label: "Development" }, { label: "Production" }]);

  const values = elicitationValuesFromAnswers(form, {
    answers: [{ id: "q1", selected: ["Development", "Production"], custom: "staging" }]
  });
  assert.deepEqual(values, { q1: ["dev", "prod"], q1_other: "staging" });
  assert.deepEqual(answerForm(form, JSON.stringify(values)).response, {
    action: "accept",
    content: { q1: ["dev", "prod"], q1_other: "staging" }
  });
});

test("standalone q1_other, required _other, and natural numeric q1..q10 ordering behave accurately", () => {
  // Standalone free-form question (no q1)
  const freeForm = formOf({
    mode: "form",
    requestedSchema: {
      type: "object",
      properties: {
        q1_other: { type: "string", title: "请输入备注" }
      }
    }
  });
  const freeQuestions = elicitationToUserQuestions(freeForm);
  assert.equal(freeQuestions.length, 1);
  assert.equal(freeQuestions[0].id, "q1_other");
  assert.equal(freeQuestions[0].options, undefined);
  assert.deepEqual(
    elicitationValuesFromAnswers(freeForm, { answers: [{ id: "q1_other", selected: [], custom: "hello" }] }),
    { q1_other: "hello" }
  );

  // Required _other is NOT collapsed
  const requiredOther = formOf({
    mode: "form",
    requestedSchema: {
      type: "object",
      required: ["choice_other"],
      properties: {
        choice: { type: "string", title: "Pick", enum: ["a", "b"] },
        choice_other: { type: "string", title: "Explain why" }
      }
    }
  });
  assert.equal(elicitationToUserQuestions(requiredOther).length, 2);

  // Go map alphabetical order q1, q10, q10_other, q1_other, q2, q2_other -> sorted q1, q2, q10
  const multi = formOf({
    mode: "form",
    requestedSchema: {
      type: "object",
      properties: {
        q1: { type: "string", title: "First", enum: ["1"] },
        q10: { type: "string", title: "Tenth", enum: ["10"] },
        q10_other: { type: "string", title: "Other" },
        q1_other: { type: "string", title: "Other" },
        q2: { type: "string", title: "Second", enum: ["2"] },
        q2_other: { type: "string", title: "Other" }
      }
    }
  });
  assert.deepEqual(
    elicitationToUserQuestions(multi).map((q) => q.id),
    ["q1", "q2", "q10"]
  );
});

test("End-to-end: ACP v2 elicitation/create delivers single collapsed question and submits answer back to agent", async () => {
  assert.equal(DEFAULT_PERMISSION_TIMEOUT_MS, 0);

  await withTempDir(async (dir) => {
    const launch = writeFakeAgent(dir, `
      import readline from "node:readline";
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: { info: { name: "agy-mock" }, capabilities: { session: {} } } });
        } else if (msg.method === "session/new") {
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-1" } });
        } else if (msg.method === "session/prompt") {
          send({ jsonrpc: "2.0", id: msg.id, result: { messageId: "m-1" } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-1", update: { sessionUpdate: "state_update", state: "running" } } });
          send({
            jsonrpc: "2.0",
            id: "elic-1",
            method: "elicitation/create",
            params: {
              sessionId: "s-1",
              mode: "form",
              message: "The agent has a question.",
              requestedSchema: {
                type: "object",
                properties: {
                  q1: {
                    type: "string",
                    title: "Choose approach",
                    oneOf: [
                      { const: "opt_a", title: "Approach A" },
                      { const: "opt_b", title: "Approach B" }
                    ]
                  },
                  q1_other: {
                    type: "string",
                    title: "Other",
                    description: "Optional free-form answer to: Choose approach"
                  }
                }
              }
            }
          });
        } else if (msg.id === "elic-1" && msg.result) {
          const picked = JSON.stringify(msg.result);
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-1", update: { sessionUpdate: "agent_message_chunk", messageId: "a-1", content: { type: "text", text: "GOT:" + picked } } } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-1", update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } } });
        }
      });
    `);

    const runtime = new AcpSessionRuntime({ ...launch, idleQuietMs: 0 }, { agentId: "agy" });
    const askedBatches = [];
    const ctx = {
      userQuestions: {
        async ask({ questions }) {
          askedBatches.push(questions);
          return { answers: [{ id: questions[0].id, selected: ["Approach A"] }] };
        }
      }
    };
    const agent = { id: "dsh-s1", session: { id: "dsh-s1", header: { cwd: dir } } };

    try {
      const turn = new TurnMachine({
        host: runtime,
        sessionId: "dsh-s1",
        agent,
        ctx,
        label: "Antigravity",
        prompt: [{ type: "text", text: "go" }],
        cwd: dir
      });

      let text = "";
      for await (const chunk of drainTurnStep(turn, undefined, "Antigravity")) {
        if (chunk.type === "text-delta") text += chunk.text;
      }

      assert.equal(askedBatches.length, 1);
      assert.equal(askedBatches[0].length, 1, "must NOT emit a duplicate q1_other question");
      assert.equal(askedBatches[0][0].id, "q1");
      assert.equal(text, 'GOT:{"action":"accept","content":{"q1":"opt_a"}}');
    } finally {
      runtime.dispose();
    }
  });
});

test("End-to-end: elicitation timeout or $/cancel_request aborts pending userQuestions.ask immediately (no zombie modal)", async () => {
  await withTempDir(async (dir) => {
    const launch = writeFakeAgent(dir, `
      import readline from "node:readline";
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: { info: { name: "agy-mock" }, capabilities: { session: {} } } });
        } else if (msg.method === "session/new") {
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-2" } });
        } else if (msg.method === "session/prompt") {
          send({ jsonrpc: "2.0", id: msg.id, result: { messageId: "m-2" } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-2", update: { sessionUpdate: "state_update", state: "running" } } });
          send({
            jsonrpc: "2.0",
            id: "elic-timeout",
            method: "elicitation/create",
            params: {
              sessionId: "s-2",
              mode: "form",
              requestedSchema: {
                type: "object",
                properties: {
                  q1: { type: "string", title: "Wait?", oneOf: [{ const: "y", title: "Yes" }] },
                  q1_other: { type: "string", title: "Other" }
                }
              }
            }
          });
        } else if (msg.id === "elic-timeout" && msg.result) {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-2", update: { sessionUpdate: "agent_message_chunk", messageId: "a-2", content: { type: "text", text: "ACTION:" + msg.result.action } } } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-2", update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } } });
        }
      });
    `);

    const runtime = new AcpSessionRuntime({ ...launch, idleQuietMs: 0, permissionTimeoutMs: 60 }, { agentId: "agy" });
    let askAborted = false;
    const ctx = {
      userQuestions: {
        ask({ signal }) {
          return new Promise((_resolve, reject) => {
            const onAbort = () => {
              askAborted = true;
              reject(Object.assign(new Error("aborted"), { code: "ASK_ABORTED" }));
            };
            if (signal && signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
          });
        }
      }
    };
    const agent = { id: "dsh-s2", session: { id: "dsh-s2", header: { cwd: dir } } };

    try {
      const turn = new TurnMachine({
        host: runtime,
        sessionId: "dsh-s2",
        agent,
        ctx,
        label: "Antigravity",
        prompt: [{ type: "text", text: "go" }],
        cwd: dir
      });

      let text = "";
      for await (const chunk of drainTurnStep(turn, undefined, "Antigravity")) {
        if (chunk.type === "text-delta") text += chunk.text;
      }

      assert.equal(askAborted, true, "expired elicitation MUST abort the UI userQuestions.ask signal");
      assert.equal(text, "ACTION:cancel");
    } finally {
      runtime.dispose();
    }
  });
});

test("End-to-end: CodeBuddy AskUserQuestion advertises question capability, extracts toolCall.rawInput.questions, and replies via _codebuddy.ai/resolveInterruption", async () => {
  await withTempDir(async (dir) => {
    const launch = writeFakeAgent(dir, `
      import readline from "node:readline";
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      const rl = readline.createInterface({ input: process.stdin });
      let sawQuestionCap = false;
      let resolvedViaExt = null;
      let promptId = null;
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          sawQuestionCap = Boolean(msg.params?.clientCapabilities?._meta?.["codebuddy.ai"]?.question);
          send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (msg.method === "session/new") {
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "cb-s1" } });
        } else if (msg.method === "session/prompt") {
          promptId = msg.id;
          send({
            jsonrpc: "2.0",
            id: "perm-ask-1",
            method: "session/request_permission",
            params: {
              sessionId: "cb-s1",
              options: [
                { kind: "allow_always", name: "Always Allow", optionId: "allow_always" },
                { kind: "allow_once", name: "Allow", optionId: "allow" },
                { kind: "reject_once", name: "Reject", optionId: "reject" }
              ],
              toolCall: {
                toolCallId: "call_ask_1",
                rawInput: {
                  questions: [
                    {
                      question: "今天午饭吃什么？",
                      header: "午饭",
                      options: [
                        { label: "牛肉面", description: "热汤面" },
                        { label: "盖浇饭", description: "快餐" }
                      ],
                      multiSelect: false
                    }
                  ]
                },
                _meta: { "codebuddy.ai/toolName": "AskUserQuestion" }
              }
            }
          });
        } else if (msg.method === "_codebuddy.ai/resolveInterruption") {
          resolvedViaExt = msg.params;
          send({ jsonrpc: "2.0", id: msg.id, result: { resolved: true, queued: false } });
        } else if (msg.id === "perm-ask-1" && msg.result) {
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "cb-s1",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: JSON.stringify({ sawQuestionCap, resolvedViaExt }) }
              }
            }
          });
          send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
        }
      });
    `);

    const runtime = new AcpSessionRuntime({ ...launch, idleQuietMs: 0 }, { agentId: "codebuddy" });
    const asked = [];
    const ctx = {
      userQuestions: {
        async ask({ questions }) {
          asked.push(questions);
          return { answers: [{ id: questions[0].id, selected: ["牛肉面"] }] };
        }
      }
    };
    const agent = { id: "dsh-cb-1", session: { id: "dsh-cb-1", header: { cwd: dir } } };

    try {
      const turn = new TurnMachine({
        host: runtime,
        sessionId: "dsh-cb-1",
        agent,
        ctx,
        label: "CodeBuddy",
        prompt: [{ type: "text", text: "ask me" }],
        cwd: dir
      });

      let text = "";
      for await (const chunk of drainTurnStep(turn, undefined, "CodeBuddy")) {
        if (chunk.type === "text-delta") text += chunk.text;
      }

      assert.equal(asked.length, 1);
      assert.equal(asked[0].length, 1);
      assert.equal(asked[0][0].question, "今天午饭吃什么？");
      assert.deepEqual(asked[0][0].options, [
        { label: "牛肉面", description: "热汤面" },
        { label: "盖浇饭", description: "快餐" }
      ]);
      const parsed = JSON.parse(text);
      assert.equal(parsed.sawQuestionCap, true);
      assert.deepEqual(parsed.resolvedViaExt, {
        sessionId: "cb-s1",
        toolCallId: "call_ask_1",
        decision: "allow",
        answers: { "今天午饭吃什么？": "牛肉面" }
      });
    } finally {
      runtime.dispose();
    }
  });
});

