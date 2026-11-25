import { askedQuestions, sanitizeQuestions } from "./questions.js";

/**
 * ACP permission options, outcomes, and cancellation helpers.
 * The client maps a user decision onto an optionId the agent offered.
 * It does not persist allow_always / reject_always; the agent owns that memory.
 */

export const ALLOW_ONCE = "allow_once";
export const ALLOW_ALWAYS = "allow_always";
export const REJECT_ONCE = "reject_once";
export const REJECT_ALWAYS = "reject_always";

const ALLOW_KINDS = [ALLOW_ONCE, ALLOW_ALWAYS];
const REJECT_KINDS = [REJECT_ONCE, REJECT_ALWAYS];

export function selectedOutcome(optionId) {
  return { outcome: { outcome: "selected", optionId } };
}

export function cancelledOutcome() {
  return { outcome: { outcome: "cancelled" } };
}

export function isCancelledError(err, signal) {
  if (signal && signal.aborted) return true;
  if (err && typeof err === "object" && (err.code === "cancelled" || err.code === "ABORTED")) return true;
  const message = err && err.message ? String(err.message) : String(err ?? "");
  return message === "cancelled" || /aborted|cancelled/i.test(message);
}

export function permissionOption(item) {
  if (!item || typeof item !== "object") return null;
  const optionId = typeof item.optionId === "string" && item.optionId.trim() !== ""
    ? item.optionId
    : (typeof item.id === "string" && item.id.trim() !== "" ? item.id : undefined);
  const name = typeof item.name === "string" && item.name.trim() !== ""
    ? item.name
    : (typeof item.label === "string" ? item.label : "");
  const kind = typeof item.kind === "string" ? item.kind : undefined;
  return { ...item, optionId, name, kind };
}

function isToolSubject(subject) {
  if (!subject || typeof subject !== "object") return false;
  return subject.type === "tool_call" || subject.kind === "tool_call";
}

function firstNonEmptyString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
}

/**
 * Normalize v1 `toolCall` and v2 `subject` permission requests into one view.
 * A v2 command subject becomes an execute tool call. When the agent omits a
 * tool call id, `fallbackToolCallId` (the JSON-RPC request id) keeps the card
 * addressable, matching effect-acp `normalizePermissionRequest`.
 */
export function permissionView(params, fallbackToolCallId = "") {
  const raw = params && typeof params === "object" ? params : {};
  const subject = raw.subject && typeof raw.subject === "object" ? raw.subject : undefined;
  let toolCall = raw.toolCall && typeof raw.toolCall === "object" ? raw.toolCall : undefined;
  if (toolCall === undefined && subject !== undefined) {
    if (isToolSubject(subject) && subject.toolCall && typeof subject.toolCall === "object") {
      toolCall = subject.toolCall;
    } else if (isToolSubject(subject)) {
      toolCall = subject;
    } else if (subject.type === "command") {
      toolCall = {
        toolCallId: firstNonEmptyString(subject.toolCallId, fallbackToolCallId),
        title: firstNonEmptyString(raw.title, subject.title),
        kind: "execute"
      };
    } else {
      toolCall = {
        toolCallId: firstNonEmptyString(subject.toolCallId, fallbackToolCallId),
        title: firstNonEmptyString(raw.title, subject.title),
        kind: typeof subject.kind === "string" && subject.kind.trim() !== "" ? subject.kind : "other"
      };
    }
  }
  const toolCallId = firstNonEmptyString(
    toolCall && toolCall.toolCallId,
    raw.toolCallId,
    subject && subject.toolCallId,
    subject && subject.toolCall && subject.toolCall.toolCallId,
    fallbackToolCallId
  );
  if (toolCall && typeof toolCall === "object" && firstNonEmptyString(toolCall.toolCallId) === "" && toolCallId !== "") {
    toolCall = { ...toolCall, toolCallId };
  }
  const title = firstNonEmptyString(
    raw.title,
    toolCall && toolCall.title,
    "需要权限"
  );
  const description = firstNonEmptyString(raw.description, subject && subject.description);
  const options = Array.isArray(raw.options)
    ? raw.options.map(permissionOption).filter((item) => item !== null)
    : [];
  const asked = askedQuestions(raw);
  return {
    sessionId: typeof raw.sessionId === "string" ? raw.sessionId : "",
    title,
    description,
    toolCallId,
    toolCall: toolCall || null,
    subject: subject || null,
    options,
    questions: asked.questions,
    byIndex: asked.byIndex
  };
}

export function permissionEvent(id, view) {
  return {
    type: "permission",
    id,
    title: view.title,
    description: view.description,
    toolCallId: view.toolCallId,
    options: view.options.map((item) => ({
      optionId: item.optionId,
      name: item.name,
      kind: item.kind
    })),
    questions: sanitizeQuestions(view.questions),
    byIndex: view.byIndex === true
  };
}

/**
 * Map a client decision (or an explicit optionId) onto an offered optionId.
 * Never invents an option the agent did not offer, and never falls back to
 * the first or last option just because the kinds did not match.
 */
export function normalizeDecisionKind(decision) {
  if (typeof decision !== "string") return undefined;
  const trimmed = decision.trim();
  const key = trimmed.replace(/-/g, "_").toLowerCase();
  if (key === "allow_once" || key === "allow") return ALLOW_ONCE;
  if (key === "allow_always" || key === "always") return ALLOW_ALWAYS;
  if (key === "reject_once" || key === "reject") return REJECT_ONCE;
  if (key === "reject_always") return REJECT_ALWAYS;
  if (key === "cancel" || key === "cancelled") return "cancelled";
  return undefined;
}

function optionIdOfKind(options, kind) {
  if (kind === undefined) return undefined;
  const found = (Array.isArray(options) ? options : []).find((item) => item && item.kind === kind);
  return found && typeof found.optionId === "string" && found.optionId.trim() !== ""
    ? found.optionId
    : undefined;
}

export function optionForDecision(options, decision, optionId) {
  const list = Array.isArray(options) ? options : [];
  if (typeof optionId === "string" && optionId.trim() !== "") {
    const found = list.find((item) => item && item.optionId === optionId);
    if (found && typeof found.optionId === "string") return found.optionId;
    const trimmed = optionId.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        JSON.parse(trimmed);
        return trimmed;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
  const kind = normalizeDecisionKind(decision);
  if (kind === undefined || kind === "cancelled") return undefined;
  return optionIdOfKind(list, kind);
}

/** Full-access policy: prefer allow_once, otherwise the only allow class offered. */
export function pickAllowOptionId(options) {
  for (const kind of ALLOW_KINDS) {
    const optionId = optionIdOfKind(options, kind);
    if (optionId !== undefined) return optionId;
  }
  return undefined;
}

/** Fail closed: prefer reject_once, then reject_always. */
export function pickRejectOptionId(options) {
  for (const kind of REJECT_KINDS) {
    const optionId = optionIdOfKind(options, kind);
    if (optionId !== undefined) return optionId;
  }
  return undefined;
}

export function kindOfOptionId(options, optionId) {
  const found = (Array.isArray(options) ? options : []).find((item) => item && item.optionId === optionId);
  return found && typeof found.kind === "string" ? found.kind : undefined;
}

export function decisionNameForKind(kind) {
  if (kind === ALLOW_ALWAYS) return "allow-always";
  if (kind === ALLOW_ONCE) return "allow-once";
  if (kind === REJECT_ALWAYS) return "reject-always";
  if (kind === REJECT_ONCE) return "reject";
  return undefined;
}
