/**
 * Stream chunk builders, approval/elicitation bridges, and usage-signature helpers for TurnMachine.
 */

import { redact, serviceOf, trimmed } from "../util.js";
import {
  isCancelledError,
  kindOfOptionId,
  pickAllowOptionId,
  pickRejectOptionId,
  decisionNameForKind,
  answerFromQuestions,
  questionKey,
  elicitationToUserQuestions,
  elicitationValuesFromAnswers
} from "../protocol/permission.js";
import { WorkspaceError, explainAgentError } from "../protocol/runtime-helpers.js";
import { recordQuestionReply } from "../dsh/question-reply.js";
import { MAX_NOTICE_CHARS, NO_WORKSPACE_MESSAGE, isHarnessSnapshot } from "../dsh/prompt.js";

export const TAIL_TEXT_CAP = MAX_NOTICE_CHARS * 2;
export const MAX_PROMPT_ATTEMPTS = 1;
export const DEFAULT_RETRY_BACKOFF_MS = 800;
export const MAX_LEADING_WHITESPACE_HOLD = 64;
export const SIBLING_TOOL_COALESCE_MS = 15;
export const WEAK_SUBAGENT_GUARD_MS = 150;
export const STREAMING_ARGS_GUARD_MS = 2_500;
export const PREFILL_TTFT_ESTIMATE_MS = 1_500;
export const MAX_TERMINAL_OUTPUTS = 64;
export const CODEBUDDY_STEP1_USAGE_GRACE_MS = 300;
const FULL_ACCESS_PRESET = "danger-full-access";

export function usageSignature(usage, event) {
  if (!usage || typeof usage !== "object") return "";
  const parts = [];
  if (event && typeof event === "object") {
    if (event.step !== undefined && event.step !== null) parts.push(`step:${event.step}`);
    else if (event.stepIndex !== undefined && event.stepIndex !== null) parts.push(`step:${event.stepIndex}`);
    if (event.seq !== undefined && event.seq !== null) parts.push(`seq:${event.seq}`);
    else if (event.sequence !== undefined && event.sequence !== null) parts.push(`seq:${event.sequence}`);
    if (event.requestId !== undefined && event.requestId !== null) parts.push(`req:${event.requestId}`);
  }
  if (usage.id !== undefined && usage.id !== null) parts.push(`id:${usage.id}`);
  const keys = ["inputTokens", "outputTokens", "totalTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"];
  for (const k of keys) {
    const v = usage[k];
    if (typeof v === "number" && Number.isFinite(v)) parts.push(`${k}:${v}`);
  }
  return parts.length > 0 ? parts.join(",") : "";
}

function failureOf(message, code = "PROVIDER") {
  return { message: String(message), code: String(code) };
}

export function finishStop() {
  return { type: "finish", reason: { kind: "stop" } };
}

export function finishToolCalls() {
  return { type: "finish", reason: { kind: "tool-calls" } };
}

export function finishError(message, code = "PROVIDER") {
  return { type: "finish", reason: { kind: "error", failure: failureOf(message, code) } };
}

export function finishAborted(message = "cancelled", code = "ABORTED") {
  return { type: "finish", reason: { kind: "aborted", failure: failureOf(message, code) } };
}

export function hasPendingHumanSteer(agent) {
  const list = agent && agent.inbox && Array.isArray(agent.inbox.nextStep) ? agent.inbox.nextStep : [];
  return list.some((m) => m && typeof m === "object" && m.role === "user" && !isHarnessSnapshot(m));
}

function isFullAccessSession(ctx, agent) {
  const session = agent && typeof agent === "object" ? agent.session : undefined;
  if (!session) return false;
  const presets = serviceOf(ctx, "permissionPresets") || serviceOf(agent && agent.ctx, "permissionPresets");
  if (presets && typeof presets.current === "function") {
    try { return presets.current(session) === FULL_ACCESS_PRESET; } catch { return false; }
  }
  return false;
}

function allowDecision(options, fallback = "allow-once", { allowAlways = true } = {}) {
  const id = pickAllowOptionId(options, { allowAlways });
  if (id === undefined) return allowAlways ? fallback : undefined;
  return decisionNameForKind(kindOfOptionId(options, id)) || fallback;
}

function rejectDecision(options, fallback = "reject") {
  const id = pickRejectOptionId(options);
  return id === undefined ? fallback : (decisionNameForKind(kindOfOptionId(options, id)) || fallback);
}

function toUserQuestionItems(questions) {
  return questions.map((q, index) => {
    const item = { id: questionKey(q, index), question: q.question };
    if (trimmed(q.header) !== "") item.header = trimmed(q.header);
    if (q.multiSelect === true) item.multiSelect = true;
    if (Array.isArray(q.options) && q.options.length > 0) {
      item.options = q.options.map((opt) => ({
        label: opt.label,
        ...(trimmed(opt.description) !== "" ? { description: trimmed(opt.description) } : {})
      }));
    }
    return item;
  });
}

function answersMapFromUserQuestions(result) {
  const map = Object.create(null);
  const list = result && Array.isArray(result.answers) ? result.answers : [];
  for (const item of list) {
    if (!item || typeof item !== "object" || typeof item.id !== "string") continue;
    const vals = Array.isArray(item.selected)
      ? item.selected.filter((v) => typeof v === "string").map((v) => v.trim()).filter(Boolean)
      : [];
    if (trimmed(item.custom) !== "") vals.push(trimmed(item.custom));
    if (vals.length > 0) map[item.id] = vals;
  }
  return map;
}

export async function decisionFromApproval(ctx, agent, event, signal, toolName, subagentLabel = "") {
  const options = event && Array.isArray(event.options) ? event.options : [];
  if (signal && signal.aborted) return "cancelled";
  if (!agent) return rejectDecision(options);

  if (event && Array.isArray(event.questions) && event.questions.length > 0) {
    const userQuestions = serviceOf(ctx, "userQuestions") || serviceOf(agent && agent.ctx, "userQuestions");
    if (!userQuestions || typeof userQuestions.ask !== "function") return "cancelled";
    try {
      const answer = await userQuestions.ask({
        agent,
        questions: toUserQuestionItems(event.questions),
        signal
      });
      recordQuestionReply(agent, {
        callId: event.toolCallId || event.id,
        questions: event.questions.map((q, index) => ({
          id: questionKey(q, index),
          question: q.question,
          header: q.header
        })),
        answers: answer && answer.answers
      });
      return answerFromQuestions(event, answersMapFromUserQuestions(answer));
    } catch {
      return "cancelled";
    }
  }

  if (isFullAccessSession(ctx, agent)) return allowDecision(options);

  const approval = serviceOf(ctx, "approval") || serviceOf(agent && agent.ctx, "approval");
  if (!approval || typeof approval.request !== "function") return rejectDecision(options);

  const reasonParts = [];
  if (trimmed(subagentLabel) !== "") reasonParts.push(`[Subagent: ${trimmed(subagentLabel)}]`);
  if (trimmed(event && event.title) !== "") reasonParts.push(trimmed(event.title));
  if (trimmed(event && event.description) !== "") reasonParts.push(trimmed(event.description));

  const req = {
    agent,
    toolName: trimmed(toolName) || trimmed(event && event.title) || "tool",
    ...(event && event.toolCallId ? { callId: String(event.toolCallId) } : {}),
    ...(reasonParts.length > 0 ? { reason: reasonParts.join(" — ") } : {}),
    ...(signal !== undefined ? { signal } : {})
  };
  try {
    const outcome = await approval.request(req);
    if (outcome === "allowed-once") {
      return allowDecision(options, "allow-once", { allowAlways: false }) ?? rejectDecision(options, "reject");
    }
    if (outcome === "cancelled") return "cancelled";
    return rejectDecision(options, "reject");
  } catch (err) {
    if (isCancelledError(err, signal)) return "cancelled";
    return rejectDecision(options, "reject");
  }
}

export async function resolveElicitationViaUserQuestions(ctx, agent, event, signal) {
  if (signal && signal.aborted) return { decision: "cancelled" };
  const userQuestions = serviceOf(ctx, "userQuestions") || serviceOf(agent && agent.ctx, "userQuestions");
  const form = event && event.form;
  const questions = elicitationToUserQuestions(form);
  if (!agent || !userQuestions || typeof userQuestions.ask !== "function" || questions.length === 0) {
    return { decision: "cancelled" };
  }
  try {
    const answer = await userQuestions.ask({ agent, questions, signal });
    recordQuestionReply(agent, {
      callId: event.id,
      questions,
      answers: answer && answer.answers
    });
    const values = elicitationValuesFromAnswers(form, answer);
    return { reply: JSON.stringify(values) };
  } catch {
    return { decision: "cancelled" };
  }
}

export function errorMessageOf(err, command, loginName) {
  if (err instanceof WorkspaceError) {
    if (err.code === "cwd-required" || err.code === "cwd-missing" || err.code === "cwd-not-absolute" || err.code === "cwd-not-directory") {
      return NO_WORKSPACE_MESSAGE;
    }
    return redact(err.message);
  }
  return explainAgentError(err, command, loginName);
}

export function errorCodeOf(err) {
  if (err instanceof WorkspaceError) return "INVALID_ARGS";
  const text = err && err.message ? String(err.message) : String(err ?? "");
  if (/auth|login|unauthoriz|未登录/i.test(text)) return "AUTH";
  if (err && err.code === "ENOENT") return "AUTH";
  return "PROVIDER";
}
