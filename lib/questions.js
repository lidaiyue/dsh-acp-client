/**
 * AskUserQuestion payloads carried on session/request_permission `_meta`.
 * Claude Code uses `_meta.questions` (answered as a JSON optionId).
 * Qwen uses `_meta.qwenQuestions` and answers by question index beside a
 * Submit option. Both are vendor metadata, not PermissionOptionKind.
 */

function isObject(value) {
  return value !== undefined && value !== null && typeof value === "object" && !Array.isArray(value);
}

function textOf(value) {
  return typeof value === "string" ? value : "";
}

export function questionOption(item) {
  if (!isObject(item)) return null;
  const label = textOf(item.label).trim() || textOf(item.name).trim() || textOf(item.value).trim();
  if (label === "") return null;
  const option = { label };
  const description = textOf(item.description).trim();
  if (description !== "") option.description = description;
  const preview = textOf(item.preview).trim();
  if (preview !== "") option.preview = preview;
  const value = textOf(item.value).trim();
  if (value !== "") option.value = value;
  return option;
}

export function normalizeQuestion(item) {
  if (!isObject(item)) return null;
  const question = textOf(item.question).trim() || textOf(item.header).trim() || textOf(item.title).trim();
  if (question === "") return null;
  const options = Array.isArray(item.options)
    ? item.options.map(questionOption).filter((option) => option !== null)
    : [];
  const view = {
    question,
    header: textOf(item.header).trim(),
    multiSelect: item.multiSelect === true || item.multi_select === true,
    options
  };
  const answerKey = textOf(item.answerKey).trim() || textOf(item.answer_key).trim() || textOf(item.id).trim();
  if (answerKey !== "") view.answerKey = answerKey;
  return view;
}

function questionsFrom(value) {
  if (!Array.isArray(value)) return [];
  return value.map(normalizeQuestion).filter((item) => item !== null);
}

function metaOf(params) {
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

/**
 * @param {unknown} params
 * @returns {{ questions: ReturnType<typeof normalizeQuestion>[], byIndex: boolean }}
 */
export function askedQuestions(params) {
  const meta = metaOf(params);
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
  if (question && typeof question.answerKey === "string" && question.answerKey.trim() !== "") {
    return question.answerKey.trim();
  }
  if (question && typeof question.question === "string" && question.question.trim() !== "") {
    return question.question.trim();
  }
  return String(index);
}

/**
 * Build the permission outcome for a filled-in question card.
 * Claude: optionId is the JSON object of question → answers.
 * Qwen: optionId is the Submit (allow_once) option, plus an `answers`
 * map keyed by question index.
 *
 * @param {{ questions?: object[], byIndex?: boolean, options?: object[] }} view
 * @param {Record<string, string|string[]>} answers
 * @returns {{ optionId: string, answers?: Record<string, string> } | { decision: "cancelled" }}
 */
export function answerFromQuestions(view, answers) {
  const questions = Array.isArray(view && view.questions) ? view.questions : [];
  if (questions.length === 0) return { decision: "cancelled" };
  const record = {};
  for (let index = 0; index < questions.length; index += 1) {
    const key = questionKey(questions[index], index);
    const value = answers && answers[key] !== undefined ? answers[key] : (answers && answers[String(index)]);
    if (Array.isArray(value)) {
      const items = value.map((item) => String(item).trim()).filter(Boolean);
      if (items.length > 0) record[key] = items;
    } else if (typeof value === "string" && value.trim() !== "") {
      record[key] = [value.trim()];
    }
  }
  if (Object.keys(record).length === 0) return { decision: "cancelled" };
  if (view && view.byIndex) {
    const options = Array.isArray(view.options) ? view.options : [];
    // Submitting answers is an allow: never fall back to options[0], which on a
    // reject-first agent would mean "answers delivered, request rejected".
    const submit = options.find((item) => item && item.kind === "allow_once")
      || options.find((item) => item && item.kind === "allow_always")
      || options.find((item) => item && item.kind !== "reject_once" && item.kind !== "reject_always" && item.kind !== "cancelled");
    const optionId = submit && typeof submit.optionId === "string" ? submit.optionId : "";
    if (optionId === "") return { decision: "cancelled" };
    const indexed = {};
    questions.forEach((question, index) => {
      const key = questionKey(question, index);
      const items = record[key];
      if (!items) return;
      indexed[String(index)] = Array.isArray(items) ? items.join(", ") : String(items);
    });
    return { optionId, answers: indexed };
  }
  return { optionId: JSON.stringify(record) };
}

export function sanitizeQuestions(list) {
  if (!Array.isArray(list)) return [];
  return list.map(normalizeQuestion).filter((item) => item !== null);
}
