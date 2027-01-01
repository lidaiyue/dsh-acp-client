/**
 * ACP permission requests, vendor AskUserQuestion metadata, and v2 form elicitation.
 */

import { isObject, str, trimmed } from "../util.js";

const ALLOW_ONCE = "allow_once";
const ALLOW_ALWAYS = "allow_always";
export const REJECT_ONCE = "reject_once";
export const REJECT_ALWAYS = "reject_always";
const DECLINE = "decline";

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

function questionOption(item) {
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

const NON_QUESTION_TOOL_KINDS = new Set(["execute", "edit", "delete", "move", "fetch"]);

function isAskUserQuestionTool(params, meta) {
  const tc = isObject(params && params.toolCall) ? params.toolCall : {};
  const kind = trimmed(tc.kind).toLowerCase();
  if (NON_QUESTION_TOOL_KINDS.has(kind)) return false;
  const candidates = [meta && meta["codebuddy.ai/toolName"], tc.name, tc.title];
  for (const raw of candidates) {
    const norm = trimmed(raw).toLowerCase().replace(/[\s_-]+/g, "");
    if (norm === "askuserquestion" || norm === "askuserquestions") return true;
  }
  return false;
}

function askedQuestions(params) {
  const meta = metaOfPermission(params);
  const qwen = questionsFrom(meta.qwenQuestions);
  if (qwen.length > 0) return { questions: qwen, byIndex: true, protocol: "qwen" };
  const claude = questionsFrom(meta.questions);
  if (claude.length > 0) return { questions: claude, byIndex: false, protocol: "claude" };
  if (Array.isArray(params && params.questions)) {
    const direct = questionsFrom(params.questions);
    if (direct.length > 0) return { questions: direct, byIndex: false, protocol: "claude" };
  }
  const rawInput = isObject(params && params.toolCall && params.toolCall.rawInput)
    ? params.toolCall.rawInput
    : null;
  if (rawInput && Array.isArray(rawInput.questions) && isAskUserQuestionTool(params, meta)) {
    const cb = questionsFrom(rawInput.questions);
    if (cb.length > 0) {
      const isCodeBuddy = trimmed(meta["codebuddy.ai/toolName"]) === "AskUserQuestion"
        || Object.keys(meta).some((k) => k.startsWith("codebuddy.ai"));
      return { questions: cb, byIndex: false, protocol: isCodeBuddy ? "codebuddy" : "claude" };
    }
  }
  return { questions: [], byIndex: false, protocol: "" };
}

export function questionKey(question, index) {
  if (question && trimmed(question.answerKey) !== "") return trimmed(question.answerKey);
  if (question && trimmed(question.question) !== "") return trimmed(question.question);
  return String(index);
}

function setOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true
  });
}

export function answerFromQuestions(view, answers) {
  const questions = Array.isArray(view && view.questions) ? view.questions : [];
  if (questions.length === 0) return { decision: "cancelled" };
  const record = Object.create(null);
  const hasAnswers = isObject(answers);
  for (let i = 0; i < questions.length; i += 1) {
    const key = questionKey(questions[i], i);
    const val = hasAnswers && Object.hasOwn(answers, key)
      ? answers[key]
      : (hasAnswers && Object.hasOwn(answers, String(i)) ? answers[String(i)] : undefined);
    if (Array.isArray(val)) {
      const items = val.map((x) => String(x).trim()).filter(Boolean);
      if (items.length > 0) record[key] = items;
    } else if (typeof val === "string" && val.trim() !== "") {
      record[key] = [val.trim()];
    }
  }
  if (Object.keys(record).length === 0) return { decision: "cancelled" };
  if (view && (view.byIndex || view.questionProtocol === "codebuddy" || view.questionProtocol === "codebuddy-ext")) {
    const options = Array.isArray(view.options) ? view.options : [];
    const submit = options.find((o) => o && o.kind === ALLOW_ONCE)
      || options.find((o) => {
        if (!o || typeof o.optionId !== "string" || o.optionId.trim() === "") return false;
        const k = normalizeDecisionKind(o.kind);
        return k !== ALLOW_ALWAYS && k !== REJECT_ONCE && k !== REJECT_ALWAYS && k !== "cancelled" && trimmed(o.kind).toLowerCase() !== DECLINE;
      });
    const optionId = view.questionProtocol === "codebuddy-ext"
      ? "submit"
      : (submit && typeof submit.optionId === "string" ? submit.optionId : "");
    if (optionId === "") return { decision: "cancelled" };
    const mapped = {};
    questions.forEach((q, idx) => {
      const k = questionKey(q, idx);
      if (!Object.hasOwn(record, k)) return;
      const items = record[k];
      if (!items) return;
      const outKey = view.byIndex ? String(idx) : k;
      setOwn(mapped, outKey, Array.isArray(items) ? items.join(", ") : String(items));
    });
    return { optionId, answers: mapped };
  }
  return { optionId: JSON.stringify(record) };
}

// ── Permission views & options ───────────────────────────────────────────

function permissionOption(item) {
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
    byIndex: asked.byIndex,
    questionProtocol: asked.protocol || ""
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
    byIndex: view.byIndex === true,
    questionProtocol: trimmed(view.questionProtocol)
  };
}

export function normalizeDecisionKind(decision) {
  if (typeof decision !== "string") return undefined;
  const key = decision.trim().replace(/-/g, "_").toLowerCase();
  if (key === "allow_once" || key === "allow") return ALLOW_ONCE;
  if (key === "allow_always" || key === "always") return ALLOW_ALWAYS;
  if (key === "reject_once" || key === "reject" || key === "deny" || key === "deny_once") return REJECT_ONCE;
  if (key === "reject_always" || key === "deny_always") return REJECT_ALWAYS;
  if (key === "cancel" || key === "cancelled" || key === "canceled") return "cancelled";
  return undefined;
}

function optionIdOfKind(options, kind) {
  if (!kind) return undefined;
  const found = (Array.isArray(options) ? options : []).find((o) => o && o.kind === kind);
  return found && trimmed(found.optionId) !== "" ? found.optionId : undefined;
}

export function optionForDecision(options, decision, optionId, { allowJsonOption = false } = {}) {
  const list = Array.isArray(options) ? options : [];
  if (typeof optionId === "string" && optionId.trim() !== "") {
    const found = list.find((o) => o && o.optionId === optionId);
    if (found && typeof found.optionId === "string") return found.optionId;
    if (allowJsonOption) {
      const t = optionId.trim();
      if (t.startsWith("{") || t.startsWith("[")) {
        try { JSON.parse(t); return t; } catch { return undefined; }
      }
    }
    return undefined;
  }
  const kind = normalizeDecisionKind(decision);
  if (!kind || kind === "cancelled") return undefined;
  return optionIdOfKind(list, kind);
}

export function pickAllowOptionId(options, { allowAlways = true } = {}) {
  const kinds = allowAlways ? ALLOW_KINDS : [ALLOW_ONCE];
  for (const kind of kinds) {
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
  let raw = null;
  if (Array.isArray(prop.oneOf)) raw = prop.oneOf;
  else if (Array.isArray(prop.anyOf)) raw = prop.anyOf;
  else if (Array.isArray(prop.enum)) {
    const names = Array.isArray(prop.enumNames) ? prop.enumNames : null;
    raw = prop.enum.map((value, idx) => ({
      const: value,
      ...(names && typeof names[idx] === "string" && names[idx].trim() !== "" ? { title: names[idx].trim() } : {})
    }));
  }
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

const NUMBERED_FIELD_RE = /^([a-zA-Z_]+)(\d+)(_other)?$/;

function orderedFieldNames(names) {
  if (names.length < 2) return names;
  let sharedPrefix = "";
  const parsed = [];
  for (const name of names) {
    const m = NUMBERED_FIELD_RE.exec(name);
    if (!m) return names;
    if (sharedPrefix === "") sharedPrefix = m[1];
    else if (sharedPrefix !== m[1]) return names;
    parsed.push({ name, num: Number(m[2]), isOther: m[3] ? 1 : 0 });
  }
  parsed.sort((a, b) => (a.num - b.num) || (a.isOther - b.isOther));
  return parsed.map((p) => p.name);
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
    fields: orderedFieldNames(Object.keys(props)).map((name) => fieldOf(name, props[name], required.includes(name)))
  };
}

/**
 * Group form elicitation fields for DSH userQuestions UI.
 *
 * ACP agents (e.g. Antigravity `ask_question`) represent a choice question with
 * optional free-text "Other" input as two sibling properties: `<base>` (enum /
 * oneOf / anyOf) + `<base>_other` (optional string). Because DSH's userQuestions
 * UI already renders an inline custom-text input on every choice question,
 * pairing `<base>_other` onto `<base>` avoids showing a duplicate manual-input
 * step and routes custom answers back into `<base>_other`.
 */
function groupElicitationFields(form) {
  const fields = Array.isArray(form && form.fields) ? form.fields : [];
  const byName = new Map(fields.map((f) => [f.name, f]));
  const pairedOtherByBase = new Map();
  const consumed = new Set();
  for (const field of fields) {
    if (
      (field.kind === "choice" || field.kind === "choices")
      && Array.isArray(field.options) && field.options.length > 0
    ) {
      const candidate = byName.get(`${field.name}_other`);
      if (candidate && candidate.kind === "text" && candidate.required !== true) {
        pairedOtherByBase.set(field.name, candidate);
        consumed.add(candidate.name);
      }
    }
  }
  const groups = [];
  for (const field of fields) {
    if (consumed.has(field.name)) continue;
    groups.push({ field, otherField: pairedOtherByBase.get(field.name) });
  }
  return groups;
}

export function elicitationToUserQuestions(form) {
  return groupElicitationFields(form).map(({ field }) => {
    const item = { id: field.name, question: field.title || field.name };
    if (field.description) item.detail = field.description;
    if (field.kind === "choices") item.multiSelect = true;
    if (field.kind === "boolean") {
      item.options = [{ label: "true" }, { label: "false" }];
    } else if (Array.isArray(field.options) && field.options.length > 0) {
      item.options = field.options.map((opt) => ({
        label: opt.label || opt.value,
        ...(opt.description ? { description: opt.description } : {})
      }));
    }
    return item;
  });
}

export function elicitationValuesFromAnswers(form, answer) {
  const byId = new Map();
  const list = answer && Array.isArray(answer.answers) ? answer.answers : [];
  for (const item of list) {
    if (!item || typeof item !== "object" || typeof item.id !== "string") continue;
    const selected = Array.isArray(item.selected)
      ? item.selected.map((v) => String(v).trim()).filter(Boolean)
      : [];
    const custom = trimmed(item.custom);
    byId.set(item.id, { selected, custom });
  }
  const values = {};
  for (const { field, otherField } of groupElicitationFields(form)) {
    const entry = byId.get(field.name);
    if (!entry) continue;
    const toVal = (label) => {
      const match = (field.options || []).find((opt) => opt.label === label || opt.value === label);
      return match ? match.value : label;
    };
    if (otherField) {
      if (entry.selected.length > 0) {
        setOwn(
          values,
          field.name,
          field.kind === "choices"
            ? entry.selected.map(toVal)
            : toVal(entry.selected[0])
        );
      }
      if (entry.custom !== "") {
        setOwn(values, otherField.name, entry.custom);
      }
      continue;
    }
    if (field.kind === "choices") {
      const combined = entry.custom !== "" ? [...entry.selected, entry.custom] : entry.selected;
      if (combined.length > 0) setOwn(values, field.name, combined.map(toVal));
    } else if (field.kind === "choice" || field.kind === "boolean") {
      const chosen = entry.selected.length > 0 ? entry.selected[0] : entry.custom;
      if (chosen !== "") setOwn(values, field.name, toVal(chosen));
    } else {
      const chosen = entry.custom !== "" ? entry.custom : (entry.selected[0] || "");
      if (chosen !== "") setOwn(values, field.name, chosen);
    }
  }
  return values;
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
    const raw = Object.hasOwn(values, field.name) ? values[field.name] : undefined;
    const given = Array.isArray(raw)
      ? raw.map((x) => String(x).trim()).filter(Boolean)
      : (raw === undefined || raw === null ? [] : [String(raw).trim()].filter(Boolean));
    if (given.length === 0) {
      if (field.required === true) return { response: { action: "cancel" }, chosen: "Cancelled" };
      continue;
    }
    const first = given[0];
    const allowedValues = Array.isArray(field.options) && field.options.length > 0
      ? new Set(field.options.map((o) => o.value))
      : null;
    let val;
    let invalid = false;
    if (field.kind === "number") {
      const n = Number(first);
      if (!Number.isFinite(n) || (field.min !== undefined && n < field.min) || (field.max !== undefined && n > field.max)) invalid = true;
      else val = n;
    } else if (field.kind === "integer") {
      const n = Number(first);
      if (!Number.isInteger(n) || (field.min !== undefined && n < field.min) || (field.max !== undefined && n > field.max)) invalid = true;
      else val = n;
    } else if (field.kind === "boolean") {
      if (first === "true") val = true;
      else if (first === "false") val = false;
      else invalid = true;
    } else if (field.kind === "choices") {
      const picked = allowedValues ? given.filter((v) => allowedValues.has(v)) : given;
      if (picked.length === 0 || (field.min !== undefined && picked.length < field.min) || (field.max !== undefined && picked.length > field.max)) invalid = true;
      else val = picked;
    } else if (field.kind === "choice") {
      if (allowedValues && !allowedValues.has(first)) invalid = true;
      else val = first;
    } else {
      if ((field.min !== undefined && first.length < field.min) || (field.max !== undefined && first.length > field.max)) invalid = true;
      else val = first;
    }
    if (invalid) {
      if (field.required === true) return { response: { action: "cancel" }, chosen: "Cancelled" };
      continue;
    }
    const labelOf = (v) => {
      const opt = (field.options || []).find((e) => e.value === v);
      return opt && opt.label ? opt.label : v;
    };
    const text = field.kind === "boolean"
      ? (val === true ? "yes" : "no")
      : (field.kind === "choices" ? val.map(labelOf).join(", ") : labelOf(first));
    shown.push(`${field.title}: ${text}`);
    Object.defineProperty(content, field.name, {
      value: val,
      enumerable: true,
      writable: true,
      configurable: true
    });
  }
  return {
    response: { action: "accept", content },
    chosen: shown.length === 0 ? "Submitted" : shown.join("; ")
  };
}
