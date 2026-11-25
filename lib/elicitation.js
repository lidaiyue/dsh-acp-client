/**
 * ACP `elicitation/create` in form mode: a restricted JSON Schema becomes
 * form fields, and the user's reply becomes the official response
 * (`accept` / `decline` / `cancel`). URL mode is not supported.
 */

function isObject(value) {
  return value !== undefined && value !== null && typeof value === "object" && !Array.isArray(value);
}

function textOf(value) {
  return typeof value === "string" ? value.trim() : "";
}

function numberOf(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function choicesOf(property) {
  const raw = Array.isArray(property.oneOf)
    ? property.oneOf
    : (Array.isArray(property.enum) ? property.enum.map((value) => ({ const: value })) : null);
  if (!raw) return undefined;
  const options = [];
  for (const item of raw) {
    if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
      options.push({ value: String(item), label: String(item) });
      continue;
    }
    if (!isObject(item)) continue;
    const value = item.const !== undefined ? String(item.const) : textOf(item.value);
    if (value === "") continue;
    const option = { value, label: textOf(item.title) || textOf(item.label) || value };
    const description = textOf(item.description);
    if (description !== "") option.description = description;
    options.push(option);
  }
  return options.length > 0 ? options : undefined;
}

function defaultOf(property, kind) {
  if (property === undefined || property === null) return [];
  if (Object.hasOwn(property, "default") === false) return [];
  const value = property.default;
  if (kind === "boolean") return [value === true || value === "true" ? "true" : "false"];
  if (Array.isArray(value)) return value.map((item) => String(item));
  if (value === undefined || value === null) return [];
  return [String(value)];
}

function fieldOf(name, property, required) {
  const spec = isObject(property) ? property : {};
  const type = textOf(spec.type) || "string";
  const enumChoices = choicesOf(spec);
  let kind;
  let options = [];
  let min;
  let max;
  if (type === "boolean") {
    kind = "boolean";
  } else if (type === "integer") {
    kind = "integer";
    min = numberOf(spec.minimum);
    max = numberOf(spec.maximum);
  } else if (type === "number") {
    kind = "number";
    min = numberOf(spec.minimum);
    max = numberOf(spec.maximum);
  } else if (type === "array") {
    kind = "choices";
    const itemChoices = isObject(spec.items) ? choicesOf(spec.items) : enumChoices;
    options = itemChoices || [];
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
    title: textOf(spec.title) || name,
    description: textOf(spec.description),
    required: required === true,
    kind,
    options,
    default: defaultOf(spec, kind)
  };
  if (min !== undefined) field.min = min;
  if (max !== undefined) field.max = max;
  return field;
}

/**
 * @param {unknown} params
 * @returns {{ message: string, fields: object[] }}
 */
export function formOf(params) {
  if (!isObject(params)) throw new Error("elicitation params are missing");
  const mode = textOf(params.mode);
  if (mode !== "" && mode !== "form") throw new Error("only form elicitation is supported");
  const schema = isObject(params.requestedSchema) ? params.requestedSchema : null;
  if (schema === null) throw new Error("requestedSchema is missing");
  const required = Array.isArray(schema.required)
    ? schema.required.filter((name) => typeof name === "string")
    : [];
  const properties = isObject(schema.properties) ? schema.properties : null;
  if (properties === null) throw new Error("requestedSchema has no properties");
  const fields = Object.keys(properties).map((name) => fieldOf(name, properties[name], required.includes(name)));
  return {
    message: textOf(params.message),
    fields
  };
}

export const DECLINE = "decline";

/**
 * @param {{ fields: object[] }} form
 * @param {string|null|undefined} reply
 * @returns {{ response: { action: string, content?: object }, chosen: string }}
 */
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
      ? raw.map((item) => String(item).trim()).filter(Boolean)
      : (raw === undefined || raw === null ? [] : [String(raw).trim()].filter(Boolean));
    if (given.length === 0) continue;
    const first = given[0];
    let value;
    if (field.kind === "number") {
      const n = Number(first);
      if (!Number.isFinite(n)) continue;
      value = n;
    } else if (field.kind === "integer") {
      const n = Number(first);
      if (!Number.isInteger(n)) continue;
      value = n;
    } else if (field.kind === "boolean") {
      value = first === "true";
    } else if (field.kind === "choices") {
      value = given;
    } else {
      value = first;
    }
    const label = (item) => {
      const option = (field.options || []).find((entry) => entry.value === item);
      return option && option.label ? option.label : item;
    };
    let text;
    if (field.kind === "boolean") text = first === "true" ? "yes" : "no";
    else if (field.kind === "choices") text = given.map(label).join(", ");
    else text = label(first);
    shown.push(`${field.title}: ${text}`);
    content[field.name] = value;
  }
  return {
    response: { action: "accept", content },
    chosen: shown.length === 0 ? "Submitted" : shown.join("; ")
  };
}

export function elicitationOptions() {
  return [{ optionId: DECLINE, name: "Decline", kind: "reject_once" }];
}
