/**
 * ACP permission requests, vendor AskUserQuestion metadata, and v2 form elicitation.
 */

import { isObject, str, trimmed } from "../util.js";

export const ALLOW_ONCE = "allow_once";
export const ALLOW_ALWAYS = "allow_always";
export const REJECT_ONCE = "reject_once";
export const REJECT_ALWAYS = "reject_always";
export const DECLINE = "decline";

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
  const msg = err && err.message ? String(err.message) : String(err ?? "");
  return msg === "cancelled" || /aborted|cancelled/i.test(msg);
}

// ── AskUserQuestion helpers ──────────────────────────────────────────────

export function questionOption(item) {
  if (!isObject(item)) return null;
  const label = trimmed(item.label) || trimmed(item.name) || trimmed(item.value);
  if (label === "") return null;
  const opt = { label };
  if (trimmed(item.description) !== "") opt.description = trimmed(item.description);
  if (trimmed(item.preview) !== "") opt.preview = trimmed(item.preview);
  if (trimmed(item.value) !== "") opt.value = trimmed(item.value);
  return opt;
}

export function normalizeQuestion(item) {
  if (!isObject(item)) return null;
  const question = trimmed(item.question) || trimmed(item.header) || trimmed(item.title);
  if (question === "") return null;
  const options = Array.isArray(item.options)
    ? item.options.map(questionOption).filter(Boolean)
    : [];
  const view = {
    question,
    header: trimmed(item.header),
    multiSelect: item.multiSelect === true || item.multi_select === true,
    options
  };
  const answerKey = trimmed(item.answerKey) || trimmed(item.answer_key) || trimmed(item.id);
  if (answerKey !== "") view.answerKey = answerKey;
  return view;
}

function questionsFrom(value) {
  if (!Array.isArray(value)) return [];
  return value.map(normalizeQuestion).filter(Boolean);
}

function metaOfPermission(params) {
  if (!isObject(params)) return {};
  const toolCall = isObject(params.toolCall) ? params.toolCall : {};
  const subject = isObject(params.subject) ? params.subject : {};
  const nested = isObject(subject.toolCall) ? subject.toolCall : {};
  return {
    ...(isObject(params._meta) ? params._meta : {}),
    ...(isObject(toolCall._meta) ? toolCall._meta : {}),
    ...(isObject(subject._meta) ? subject._meta : {}),
    ...(isObject(nested._meta) ? nested._meta : {})
  };
}

export function askedQuestions(params) {
  const meta = metaOfPermission(params);
  const qwen = questionsFrom(meta.qwenQuestions);
  if (qwen.length > 0) return { questions: qwen, byIndex: true };
  const claude = questionsFrom(meta.questions);
  if (claude.length > 0) return { questions: claude, byIndex: false };
  if (Array.isArray(params && params.questions)) {
    const direct = questionsFrom(params.questions);
    if (direct.length > 0) return { questions: direct, byIndex: false };
  }
  return { questions: [], byIndex: false };
}

export function questionKey(question, index) {
  if (question && trimmed(question.answerKey) !== "") return trimmed(question.answerKey);
  if (question && trimmed(question.question) !== "") return trimmed(question.question);
  return String(index);
}

export function answerFromQuestions(view, answers) {
  const questions = Array.isArray(view && view.questions) ? view.questions : [];
  if (questions.length === 0) return { decision: "cancelled" };
  const record = {};
  for (let i = 0; i < questions.length; i += 1) {
    const key = questionKey(questions[i], i);
    const val = answers && answers[key] !== undefined ? answers[key] : (answers && answers[String(i)]);
    if (Array.isArray(val)) {
      const items = val.map((x) => String(x).trim()).filter(Boolean);
      if (items.length > 0) record[key] = items;
    } else if (typeof val === "string" && val.trim() !== "") {
      record[key] = [val.trim()];
    }
  }
  if (Object.keys(record).length === 0) return { decision: "cancelled" };
  if (view && view.byIndex) {
    const options = Array.isArray(view.options) ? view.options : [];
    const submit = options.find((o) => o && o.kind === ALLOW_ONCE)
      || options.find((o) => o && o.kind === ALLOW_ALWAYS)
      || options.find((o) => o && o.kind !== REJECT_ONCE && o.kind !== REJECT_ALWAYS && o.kind !== "cancelled");
    const optionId = submit && typeof submit.optionId === "string" ? submit.optionId : "";
    if (optionId === "") return { decision: "cancelled" };
    const indexed = {};
    questions.forEach((q, idx) => {
      const k = questionKey(q, idx);
      const items = record[k];
      if (!items) return;
      indexed[String(idx)] = Array.isArray(items) ? items.join(", ") : String(items);
    });
    return { optionId, answers: indexed };
  }
  return { optionId: JSON.stringify(record) };
}

// ── Permission views & options ───────────────────────────────────────────

export function permissionOption(item) {
  if (!isObject(item)) return null;
  const optionId = trimmed(item.optionId) || trimmed(item.id) || undefined;
  const name = trimmed(item.name) || str(item.label);
  const kind = typeof item.kind === "string" ? item.kind : undefined;
  return { ...item, optionId, name, kind };
}

function firstNonEmpty(...values) {
  for (const v of values) {
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return "";
}

export function permissionView(params, fallbackToolCallId = "") {
  const raw = isObject(params) ? params : {};
  const subject = isObject(raw.subject) ? raw.subject : undefined;
  let toolCall = isObject(raw.toolCall) ? raw.toolCall : undefined;
  if (!toolCall && subject) {
    const isTool = subject.type === "tool_call" || subject.kind === "tool_call";
    if (isTool && isObject(subject.toolCall)) {
      toolCall = subject.toolCall;
    } else if (isTool) {
      toolCall = subject;
    } else if (subject.type === "command") {
      toolCall = {
        toolCallId: firstNonEmpty(subject.toolCallId, fallbackToolCallId),
        title: firstNonEmpty(raw.title, subject.title),
        kind: "execute"
      };
    } else {
      toolCall = {
        toolCallId: firstNonEmpty(subject.toolCallId, fallbackToolCallId),
        title: firstNonEmpty(raw.title, subject.title),
        kind: trimmed(subject.kind) || "other"
      };
    }
  }
  const toolCallId = firstNonEmpty(
    toolCall && toolCall.toolCallId,
    raw.toolCallId,
    subject && subject.toolCallId,
    subject && subject.toolCall && subject.toolCall.toolCallId,
    fallbackToolCallId
  );
  if (toolCall && firstNonEmpty(toolCall.toolCallId) === "" && toolCallId !== "") {
    toolCall = { ...toolCall, toolCallId };
  }
  const title = firstNonEmpty(raw.title, toolCall && toolCall.title, "需要权限");
  const description = firstNonEmpty(raw.description, subject && subject.description);
  const options = Array.isArray(raw.options) ? raw.options.map(permissionOption).filter(Boolean) : [];
  const asked = askedQuestions(raw);
  return {
    sessionId: trimmed(raw.sessionId),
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
    sessionId: view.sessionId,
    title: view.title,
    description: view.description,
    toolCallId: view.toolCallId,
    options: view.options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })),
    questions: view.questions.map(normalizeQuestion).filter(Boolean),
    byIndex: view.byIndex === true
  };
}

export function normalizeDecisionKind(decision) {
  if (typeof decision !== "string") return undefined;
  const key = decision.trim().replace(/-/g, "_").toLowerCase();
  if (key === "allow_once" || key === "allow") return ALLOW_ONCE;
  if (key === "allow_always" || key === "always") return ALLOW_ALWAYS;
  if (key === "reject_once" || key === "reject") return REJECT_ONCE;
  if (key === "reject_always") return REJECT_ALWAYS;
  if (key === "cancel" || key === "cancelled") return "cancelled";
  return undefined;
}

function optionIdOfKind(options, kind) {
  if (!kind) return undefined;
  const found = (Array.isArray(options) ? options : []).find((o) => o && o.kind === kind);
  return found && trimmed(found.optionId) !== "" ? found.optionId : undefined;
}

export function optionForDecision(options, decision, optionId) {
  const list = Array.isArray(options) ? options : [];
  if (typeof optionId === "string" && optionId.trim() !== "") {
    const found = list.find((o) => o && o.optionId === optionId);
    if (found && typeof found.optionId === "string") return found.optionId;
    const t = optionId.trim();
    if (t.startsWith("{") || t.startsWith("[")) {
      try { JSON.parse(t); return t; } catch { return undefined; }
    }
    return undefined;
  }
  const kind = normalizeDecisionKind(decision);
  if (!kind || kind === "cancelled") return undefined;
  return optionIdOfKind(list, kind);
}

export function pickAllowOptionId(options) {
  for (const kind of ALLOW_KINDS) {
    const id = optionIdOfKind(options, kind);
    if (id !== undefined) return id;
  }
  return undefined;
}

export function pickRejectOptionId(options) {
  for (const kind of REJECT_KINDS) {
    const id = optionIdOfKind(options, kind);
    if (id !== undefined) return id;
  }
  return undefined;
}

export function kindOfOptionId(options, optionId) {
  const found = (Array.isArray(options) ? options : []).find((o) => o && o.optionId === optionId);
  return found && typeof found.kind === "string" ? found.kind : undefined;
}

export function decisionNameForKind(kind) {
  if (kind === ALLOW_ALWAYS) return "allow-always";
  if (kind === ALLOW_ONCE) return "allow-once";
  if (kind === REJECT_ALWAYS) return "reject-always";
  if (kind === REJECT_ONCE) return "reject";
  return undefined;
}

// ── ACP v2 Elicitation (form mode) ───────────────────────────────────────

function numberOf(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function choicesOf(prop) {
  const raw = Array.isArray(prop.oneOf)
    ? prop.oneOf
    : (Array.isArray(prop.enum) ? prop.enum.map((value) => ({ const: value })) : null);
  if (!raw) return undefined;
  const options = [];
  for (const item of raw) {
    if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
      options.push({ value: String(item), label: String(item) });
      continue;
    }
    if (!isObject(item)) continue;
    const value = item.const !== undefined ? String(item.const) : trimmed(item.value);
    if (value === "") continue;
    const opt = { value, label: trimmed(item.title) || trimmed(item.label) || value };
    if (trimmed(item.description) !== "") opt.description = trimmed(item.description);
    options.push(opt);
  }
  return options.length > 0 ? options : undefined;
}

function defaultOf(prop, kind) {
  if (!isObject(prop) || !Object.hasOwn(prop, "default")) return [];
  const val = prop.default;
  if (kind === "boolean") return [val === true || val === "true" ? "true" : "false"];
  if (Array.isArray(val)) return val.map(String);
  if (val === undefined || val === null) return [];
  return [String(val)];
}

function fieldOf(name, property, required) {
  const spec = isObject(property) ? property : {};
  const type = trimmed(spec.type) || "string";
  const enumChoices = choicesOf(spec);
  let kind;
  let options = [];
  let min;
  let max;
  if (type === "boolean") kind = "boolean";
  else if (type === "integer") { kind = "integer"; min = numberOf(spec.minimum); max = numberOf(spec.maximum); }
  else if (type === "number") { kind = "number"; min = numberOf(spec.minimum); max = numberOf(spec.maximum); }
  else if (type === "array") {
    kind = "choices";
    options = (isObject(spec.items) ? choicesOf(spec.items) : enumChoices) || [];
    min = numberOf(spec.minItems);
    max = numberOf(spec.maxItems);
  } else if (enumChoices) {
    kind = "choice";
    options = enumChoices;
  } else {
    kind = "text";
    min = numberOf(spec.minLength);
    max = numberOf(spec.maxLength);
  }
  const field = {
    name,
    title: trimmed(spec.title) || name,
    description: trimmed(spec.description),
    required: required === true,
    kind,
    options,
    default: defaultOf(spec, kind)
  };
  if (min !== undefined) field.min = min;
  if (max !== undefined) field.max = max;
  return field;
}

export function formOf(params) {
  if (!isObject(params)) throw new Error("elicitation params are missing");
  const mode = trimmed(params.mode);
  if (mode !== "" && mode !== "form") throw new Error("only form elicitation is supported");
  const schema = isObject(params.requestedSchema) ? params.requestedSchema : null;
  if (!schema) throw new Error("requestedSchema is missing");
  const required = Array.isArray(schema.required) ? schema.required.filter((n) => typeof n === "string") : [];
  const props = isObject(schema.properties) ? schema.properties : null;
  if (!props) throw new Error("requestedSchema has no properties");
  return {
    message: trimmed(params.message),
    fields: Object.keys(props).map((name) => fieldOf(name, props[name], required.includes(name)))
  };
}

export function answerForm(form, reply) {
  if (reply === DECLINE) return { response: { action: "decline" }, chosen: "Decline" };
  let values;
  if (typeof reply === "string" && reply.trim() !== "") {
    try { values = JSON.parse(reply); } catch { values = undefined; }
  } else if (isObject(reply)) {
    values = reply;
  }
  if (!isObject(values)) return { response: { action: "cancel" }, chosen: "Cancelled" };
  const content = {};
  const shown = [];
  const fields = Array.isArray(form && form.fields) ? form.fields : [];
  for (const field of fields) {
    const raw = values[field.name];
    const given = Array.isArray(raw)
      ? raw.map((x) => String(x).trim()).filter(Boolean)
      : (raw === undefined || raw === null ? [] : [String(raw).trim()].filter(Boolean));
    if (given.length === 0) continue;
    const first = given[0];
    let val;
    if (field.kind === "number") {
      const n = Number(first);
      if (!Number.isFinite(n)) continue;
      val = n;
    } else if (field.kind === "integer") {
      const n = Number(first);
      if (!Number.isInteger(n)) continue;
      val = n;
    } else if (field.kind === "boolean") {
      val = first === "true";
    } else if (field.kind === "choices") {
      val = given;
    } else {
      val = first;
    }
    const labelOf = (v) => {
      const opt = (field.options || []).find((e) => e.value === v);
      return opt && opt.label ? opt.label : v;
    };
    const text = field.kind === "boolean"
      ? (first === "true" ? "yes" : "no")
      : (field.kind === "choices" ? given.map(labelOf).join(", ") : labelOf(first));
    shown.push(`${field.title}: ${text}`);
    content[field.name] = val;
  }
  return {
    response: { action: "accept", content },
    chosen: shown.length === 0 ? "Submitted" : shown.join("; ")
  };
}
