import assert from "node:assert/strict";
import test from "node:test";
import { askedQuestions, answerFromQuestions, questionKey } from "../lib/questions.js";

test("askedQuestions prefers qwenQuestions and falls back to questions", () => {
  const qwen = askedQuestions({
    _meta: {
      qwenQuestions: [{ question: "Pick one", options: [{ label: "A" }, { label: "B" }] }]
    }
  });
  assert.equal(qwen.byIndex, true);
  assert.equal(qwen.questions[0].question, "Pick one");

  const claude = askedQuestions({
    toolCall: { _meta: { questions: [{ header: "File", question: "Which file?", options: [{ label: "a.ts" }] }] } }
  });
  assert.equal(claude.byIndex, false);
  assert.equal(claude.questions[0].question, "Which file?");
});

test("answerFromQuestions builds a Claude JSON optionId or a Qwen index map", () => {
  const claude = answerFromQuestions({
    byIndex: false,
    questions: [{ question: "Which file?", options: [{ label: "a.ts" }] }]
  }, { "Which file?": "a.ts" });
  assert.deepEqual(JSON.parse(claude.optionId), { "Which file?": ["a.ts"] });

  const qwen = answerFromQuestions({
    byIndex: true,
    options: [{ optionId: "allow-once", kind: "allow_once" }],
    questions: [{ question: "Pick one" }]
  }, { "Pick one": "A" });
  assert.equal(qwen.optionId, "allow-once");
  assert.deepEqual(qwen.answers, { "0": "A" });
  assert.equal(questionKey({ question: "Pick one" }, 0), "Pick one");
});
