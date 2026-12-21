/**
 * Echo an answered question batch into the DSH Session log.
 *
 * Official DSH renders an answered `ask_user_question` call from a recorded
 * `user/message` whose source is `{ kind: "user-question-reply" }`; the chat
 * fold turns it into the right-aligned "question → answer" bubble. ACP asks
 * through `userQuestions.ask` directly, so without this record the popup
 * closes and leaves no trace in the transcript.
 */

import { randomUUID } from "node:crypto";
import { createUserMessage as dshCreateUserMessage } from "@deepseek-ai/dsh-llm";
import { trimmed } from "../util.js";

function userMessageOf(input) {
  if (typeof dshCreateUserMessage === "function") return dshCreateUserMessage(input);
  return { id: randomUUID(), role: "user", ...input };
}

function replyQuestions(questions) {
  const list = [];
  const seen = new Set();
  for (const question of Array.isArray(questions) ? questions : []) {
    const id = trimmed(question && question.id);
    const text = trimmed(question && question.question);
    if (id === "" || text === "" || seen.has(id)) continue;
    seen.add(id);
    const header = trimmed(question.header);
    list.push({ id, question: text, ...(header !== "" ? { header } : {}) });
  }
  return list;
}

function replyAnswers(answers) {
  const list = [];
  let answered = false;
  for (const item of Array.isArray(answers) ? answers : []) {
    const id = trimmed(item && item.id);
    if (id === "") continue;
    const selected = Array.isArray(item.selected)
      ? item.selected.filter((value) => typeof value === "string").map((value) => value.trim()).filter(Boolean)
      : [];
    const custom = trimmed(item.custom);
    if (selected.length > 0 || custom !== "") answered = true;
    list.push({ id, selected, ...(custom !== "" ? { custom } : {}) });
  }
  return answered ? list : [];
}

/**
 * Append the answered batch so the chat shows what the user chose.
 * Failures stay silent: this record is presentation only.
 */
export function recordQuestionReply(agent, { callId, questions, answers } = {}) {
  const session = agent && typeof agent === "object" ? agent.session : undefined;
  if (!session || typeof session.append !== "function") return;
  const asked = replyQuestions(questions);
  const given = replyAnswers(answers);
  if (asked.length === 0 || given.length === 0) return;
  const id = trimmed(callId) || `question-reply:${randomUUID()}`;
  const text = JSON.stringify({
    kind: "answer_to_pending_question",
    tool: "ask_user_question",
    callId: id,
    questions: asked,
    answers: given
  });
  try {
    session.append("user/message", userMessageOf({
      source: { kind: "user-question-reply", callId: id, outcome: "answered" },
      content: [{ type: "text", text }]
    }), { surfaceOp: "append" });
  } catch {}
}
