import { tmpdir } from "node:os";

export const REFRESH_INTERVAL_MS = 15 * 60 * 1000;
export const RETRY_INTERVAL_MS = 30 * 1000;
export const DUMMY_MODEL = "codebuddy";

/** A non-empty ACP model id (value / modelId), not a display name. */
export function isWellFormedModelId(id) {
  if (typeof id !== "string") return false;
  const value = id.trim();
  if (value === "" || value.length > 200) return false;
  if (/\s/.test(value)) return false;
  if (/[\u0000-\u001f]/.test(value)) return false;
  return true;
}

function stringifyId(value) {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function compactCreditLabel(raw) {
  const text = String(raw ?? "").trim().replace(/\s+/g, " ");
  if (text === "") return "";
  const xCredits = text.match(/^x(\d+(?:\.\d+)?)\s+credits?$/i);
  if (xCredits) return `x${xCredits[1]}`;
  const plainCredits = text.match(/^(\d+(?:\.\d+)?)\s+credits?$/i);
  if (plainCredits) return `x${plainCredits[1]}`;
  return text;
}

/**
 * Parse a short credit / 积分 badge from official ACP option or model
 * description (and name if needed). Never invents an amount.
 */
export function creditBadgeFromText(...parts) {
  const text = parts
    .filter((part) => typeof part === "string" && part.trim() !== "")
    .join(" ");
  if (text.trim() === "") return undefined;

  const hasFreeWord = /(?:^|[^\p{L}\p{N}])(?:free|免费)(?:$|[^\p{L}\p{N}])/iu.test(text);
  const zeroCredits = text.match(/\bx\s*0(?:\.0+)?\s*credits?\b/i)
    || text.match(/(?:^|[^\w])0(?:\.0+)?\s*credits?\b/i);
  const zeroPoints = text.match(/0(?:\.0+)?\s*积分/);

  if (hasFreeWord || zeroCredits || zeroPoints) {
    if (/免费/.test(text)) return { text: "免费", tone: "success" };
    const freeWord = text.match(/\bfree\b/i);
    if (freeWord) return { text: "free", tone: "success" };
    if (zeroPoints) return { text: compactCreditLabel(zeroPoints[0]), tone: "success" };
    if (zeroCredits) return { text: compactCreditLabel(zeroCredits[0]), tone: "success" };
    return { text: "免费", tone: "success" };
  }

  const points = text.match(/(\d+(?:\.\d+)?)\s*积分/);
  if (points) return { text: compactCreditLabel(points[0]), tone: "neutral" };

  const xCredits = text.match(/\bx\s*(\d+(?:\.\d+)?)\s*credits?\b/i);
  if (xCredits) return { text: `x${xCredits[1]}`, tone: "neutral" };

  const plainCredits = text.match(/\b(\d+(?:\.\d+)?)\s*credits?\b/i);
  if (plainCredits) return { text: `x${plainCredits[1]}`, tone: "neutral" };

  return undefined;
}

function modelEntry(id, name, description) {
  const entry = { id };
  entry.name = typeof name === "string" && name.trim() !== "" ? name.trim() : id;
  if (typeof description === "string" && description.trim() !== "") {
    entry.description = description;
  }
  const badge = creditBadgeFromText(description, name);
  if (badge) entry.badge = badge;
  return entry;
}

function modelsFromOptions(options) {
  if (!Array.isArray(options)) return [];
  const models = [];
  const seen = new Set();
  for (const item of options) {
    if (item === undefined || item === null || typeof item !== "object") continue;
    const id = stringifyId(item.value ?? item.modelId ?? item.id);
    if (!isWellFormedModelId(id) || seen.has(id)) continue;
    seen.add(id);
    models.push(modelEntry(id, item.name, item.description));
  }
  return models;
}

function modelsFromAvailable(available) {
  if (!Array.isArray(available)) return [];
  const models = [];
  const seen = new Set();
  for (const item of available) {
    if (item === undefined || item === null || typeof item !== "object") continue;
    const id = stringifyId(item.modelId ?? item.value ?? item.id);
    if (!isWellFormedModelId(id) || seen.has(id)) continue;
    seen.add(id);
    models.push(modelEntry(id, item.name, item.description));
  }
  return models;
}

function isModelConfigOption(item) {
  if (item === undefined || item === null || typeof item !== "object") return false;
  return item.id === "model" || item.category === "model";
}

function normalizeConfigKey(value) {
  return stringifyId(value).toLowerCase().replace(/-/g, "_");
}

/**
 * Official CodeBuddy ACP advertises reasoning as a session config option
 * whose id and category are `thought_level`. Also accept thinking / reasoning.
 */
export function isThoughtConfigOption(item) {
  if (item === undefined || item === null || typeof item !== "object") return false;
  const keys = [item.id, item.category, item.configId].map(normalizeConfigKey);
  return keys.some((key) => (
    key === "thought_level"
    || key === "thoughtlevel"
    || key === "thinking"
    || key === "reasoning"
  ));
}

function findConfigOption(list, predicate) {
  if (!Array.isArray(list)) return null;
  return list.find(predicate) || null;
}

function effortEntry(item) {
  if (item === undefined || item === null || typeof item !== "object") return null;
  const id = stringifyId(item.value ?? item.id);
  if (id === "") return null;
  const name = typeof item.name === "string" && item.name.trim() !== "" ? item.name.trim() : id;
  const entry = { id, name };
  if (typeof item.description === "string" && item.description.trim() !== "") {
    entry.description = item.description;
  }
  return entry;
}

function effortsFromOptions(options) {
  if (!Array.isArray(options)) return [];
  const efforts = [];
  const seen = new Set();
  for (const item of options) {
    const entry = effortEntry(item);
    if (entry === null || seen.has(entry.id)) continue;
    seen.add(entry.id);
    efforts.push(entry);
  }
  return efforts;
}

function thoughtLevelFromOption(option) {
  if (!isThoughtConfigOption(option)) return null;
  const id = stringifyId(option.id ?? option.configId) || "thought_level";
  const currentValue = stringifyId(option.currentValue ?? option.value);
  const efforts = effortsFromOptions(option.options);
  if (efforts.length === 0 && currentValue === "") return null;
  const parsed = { id, currentValue, efforts };
  return parsed;
}

/**
 * Parse official ACP thought-level / reasoning config from session/new
 * or a later config payload. Returns null when none is present.
 */
export function parseThoughtLevel(result) {
  if (result === undefined || result === null || typeof result !== "object") return null;
  const fromList = thoughtLevelFromOption(findConfigOption(result.configOptions, isThoughtConfigOption));
  if (fromList) return fromList;
  if (isThoughtConfigOption(result)) return thoughtLevelFromOption(result);
  return null;
}

function findModelConfigOption(list) {
  if (!Array.isArray(list)) return null;
  return list.find(isModelConfigOption) || null;
}

function hasConfigOptionsList(result) {
  return result !== undefined && result !== null && typeof result === "object" && Array.isArray(result.configOptions);
}

/**
 * Parse official ACP session/new (or a later config payload) into a catalog.
 * Prefers `configOptions` with id/category "model"; falls back to
 * `models.availableModels`. Does not hardcode a vendor list.
 *
 * When the payload includes a configOptions list (or is itself a thought-level
 * option), `thoughtLevel` is always set — `null` if that option is absent —
 * so a full refresh can clear a stale picker.
 */
export function parseModelCatalog(result) {
  if (result === undefined || result === null || typeof result !== "object") {
    return { models: [], currentId: "", thoughtLevel: null };
  }

  let models = [];
  let currentId = "";

  const option = findModelConfigOption(result.configOptions)
    || (isModelConfigOption(result) ? result : null);
  if (option) {
    currentId = stringifyId(option.currentValue ?? option.value ?? option.currentModelId);
    models = modelsFromOptions(option.options);
  }

  const packed = result.models && typeof result.models === "object" && !Array.isArray(result.models)
    ? result.models
    : null;
  if (models.length === 0 && packed) {
    if (!currentId) currentId = stringifyId(packed.currentModelId);
    models = modelsFromAvailable(packed.availableModels);
  } else if (packed && !currentId) {
    currentId = stringifyId(packed.currentModelId);
  }

  if (models.length === 0 && Array.isArray(result.models)) {
    models = result.models.flatMap((item) => {
      if (item === undefined || item === null || typeof item !== "object") return [];
      const id = stringifyId(item.id ?? item.modelId ?? item.value);
      if (!isWellFormedModelId(id)) return [];
      return [modelEntry(id, item.name, item.description)];
    });
  }

  if (!currentId) {
    // A thought-level option's currentValue is an effort id, not a model id.
    const useCurrentValue = !isThoughtConfigOption(result) || hasConfigOptionsList(result) || isModelConfigOption(result);
    currentId = stringifyId(
      result.currentId
      ?? result.currentModelId
      ?? (useCurrentValue ? result.currentValue : "")
      ?? (useCurrentValue ? result.model : "")
    );
  }
  if (currentId && !isWellFormedModelId(currentId)) currentId = "";

  const parsed = { models, currentId };
  // A complete configOptions list can clear a stale thought-level picker.
  // A lone model option (or models-only payload) must not.
  if (hasConfigOptionsList(result)) {
    parsed.thoughtLevel = parseThoughtLevel(result);
  } else if (isThoughtConfigOption(result)) {
    parsed.thoughtLevel = parseThoughtLevel(result);
  }
  return parsed;
}

/**
 * Parse a session/update payload that may carry a model-catalog or
 * thought-level change. Returns null when the update is unrelated.
 */
export function catalogFromUpdate(update) {
  if (update === undefined || update === null || typeof update !== "object") return null;
  const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
  const looksLikeConfig = kind === "config_option_update"
    || kind === "config_options_update"
    || kind === "session_config_option_update"
    || kind === "session_info_update";
  if (looksLikeConfig || update.configOptions || isModelConfigOption(update) || isThoughtConfigOption(update) || update.models) {
    const parsed = parseModelCatalog(update);
    if (parsed.models.length > 0 || parsed.currentId !== "" || Object.hasOwn(parsed, "thoughtLevel")) {
      if (!isThoughtConfigOption(update) && !hasConfigOptionsList(update) && parsed.thoughtLevel == null) {
        delete parsed.thoughtLevel;
      }
      if (parsed.models.length > 0 || parsed.currentId !== "" || Object.hasOwn(parsed, "thoughtLevel")) return parsed;
    }
  }
  if ((update.configId === "model" || update.id === "model") && (update.currentValue !== undefined || update.value !== undefined)) {
    const currentId = stringifyId(update.currentValue ?? update.value);
    return { models: modelsFromOptions(update.options), currentId: isWellFormedModelId(currentId) ? currentId : "" };
  }
  if (isThoughtConfigOption(update) && (update.currentValue !== undefined || update.value !== undefined || update.options)) {
    const thoughtLevel = parseThoughtLevel(update) || {
      id: stringifyId(update.id ?? update.configId) || "thought_level",
      currentValue: stringifyId(update.currentValue ?? update.value),
      efforts: effortsFromOptions(update.options)
    };
    return { models: [], currentId: "", thoughtLevel };
  }
  return null;
}

function sameBadge(left, right) {
  if (!left && !right) return true;
  if (!left || !right) return false;
  return left.text === right.text && left.tone === right.tone;
}

function sameModelList(left, right) {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i].id !== right[i].id) return false;
    if (left[i].name !== right[i].name) return false;
    if ((left[i].description || "") !== (right[i].description || "")) return false;
    if (!sameBadge(left[i].badge, right[i].badge)) return false;
  }
  return true;
}

function cloneEfforts(efforts) {
  return efforts.map((effort) => {
    const entry = { id: effort.id, name: effort.name };
    if (effort.description !== undefined) entry.description = effort.description;
    return entry;
  });
}

function sameThoughtLevel(left, right) {
  if (!left && !right) return true;
  if (!left || !right) return false;
  if (left.id !== right.id || left.currentValue !== right.currentValue) return false;
  if (left.efforts.length !== right.efforts.length) return false;
  for (let i = 0; i < left.efforts.length; i++) {
    if (left.efforts[i].id !== right.efforts[i].id) return false;
    if (left.efforts[i].name !== right.efforts[i].name) return false;
    if ((left.efforts[i].description || "") !== (right.efforts[i].description || "")) return false;
  }
  return true;
}

function mergeThoughtLevel(previous, incoming) {
  if (incoming === null) return null;
  if (incoming === undefined) return previous;
  const prev = previous && typeof previous === "object" ? previous : { id: "thought_level", currentValue: "", efforts: [] };
  const efforts = incoming.efforts && incoming.efforts.length > 0 ? cloneEfforts(incoming.efforts) : cloneEfforts(prev.efforts);
  const id = incoming.id || prev.id || "thought_level";
  const currentValue = incoming.currentValue !== "" && incoming.currentValue !== undefined
    ? incoming.currentValue
    : prev.currentValue;
  if (efforts.length === 0) return null;
  return { id, currentValue, efforts };
}

/**
 * In-memory ACP model catalog for one agent. Refresh is injected so tests never
 * spawn a real agent process, and `listModels` can stay non-blocking.
 */
export class ModelCatalog {
  constructor({ loader, cwd, onListChange, onError, formatError } = {}) {
    this.loader = typeof loader === "function" ? loader : undefined;
    this.cwd = typeof cwd === "string" && cwd.trim() !== "" ? cwd.trim() : tmpdir();
    this.onListChange = typeof onListChange === "function" ? onListChange : undefined;
    this.onError = typeof onError === "function" ? onError : undefined;
    this.formatError = typeof formatError === "function" ? formatError : defaultCatalogError;
    this.models = [];
    this.currentId = "";
    this.thoughtLevel = null;
    this.updatedAt = 0;
    this.lastAttemptAt = 0;
    this.lastError = null;
    this.refreshing = null;
    this.listeners = new Set();
    this.disposed = false;
  }

  snapshot() {
    return {
      models: this.models.map((model) => ({ ...model })),
      currentId: this.currentId,
      thoughtLevel: this.thoughtLevel
        ? { id: this.thoughtLevel.id, currentValue: this.thoughtLevel.currentValue, efforts: cloneEfforts(this.thoughtLevel.efforts) }
        : null,
      updatedAt: this.updatedAt,
      error: this.lastError
    };
  }

  list() {
    return this.models.map((model) => ({ ...model }));
  }

  /**
   * Redacted message from the last failed or empty refresh, if any.
   * Callers should still advertise a previous successful list when it exists.
   */
  failure() {
    return typeof this.lastError === "string" && this.lastError !== "" ? this.lastError : undefined;
  }

  reasoning() {
    const thought = this.thoughtLevel;
    if (!thought || !Array.isArray(thought.efforts) || thought.efforts.length === 0) return undefined;
    const efforts = cloneEfforts(thought.efforts);
    const info = { efforts };
    if (thought.currentValue && efforts.some((effort) => effort.id === thought.currentValue)) {
      info.defaultEffort = thought.currentValue;
    }
    return info;
  }

  thoughtConfigId() {
    return this.thoughtLevel && this.thoughtLevel.id ? this.thoughtLevel.id : "";
  }

  stale() {
    if (this.models.length === 0) {
      return !this.lastAttemptAt || Date.now() - this.lastAttemptAt >= RETRY_INTERVAL_MS;
    }
    return !this.updatedAt || Date.now() - this.updatedAt >= REFRESH_INTERVAL_MS;
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /**
   * Merge a parsed catalog. An empty model list never wipes a previous
   * success; a currentId-only patch updates the selection only.
   * `thoughtLevel: null` clears a previously advertised picker; omitting
   * the key leaves the current thought-level cache alone.
   */
  apply(parsed) {
    if (parsed === undefined || parsed === null || typeof parsed !== "object") return false;
    const incoming = Array.isArray(parsed.models) ? parsed.models : [];
    const nextModels = incoming.length > 0 ? incoming.map((model) => ({ ...model })) : this.models;
    let nextCurrent = typeof parsed.currentId === "string" ? parsed.currentId.trim() : "";
    if (nextCurrent && !isWellFormedModelId(nextCurrent)) nextCurrent = "";
    if (!nextCurrent) nextCurrent = this.currentId;
    if (nextCurrent === DUMMY_MODEL) nextCurrent = this.currentId === DUMMY_MODEL ? "" : this.currentId;
    if (!nextCurrent && nextModels.length > 0) nextCurrent = nextModels[0].id;

    const nextThought = Object.hasOwn(parsed, "thoughtLevel")
      ? mergeThoughtLevel(this.thoughtLevel, parsed.thoughtLevel)
      : this.thoughtLevel;

    const listChanged = !sameModelList(this.models, nextModels);
    const currentChanged = nextCurrent !== this.currentId;
    const thoughtChanged = !sameThoughtLevel(this.thoughtLevel, nextThought);
    if (incoming.length > 0) {
      this.models = nextModels;
      this.updatedAt = Date.now();
      this.lastError = null;
    }
    this.currentId = nextCurrent;
    this.thoughtLevel = nextThought;
    if (listChanged || currentChanged || thoughtChanged) this.#notify(this.snapshot());
    if (listChanged || thoughtChanged) this.#notifyList();
    return listChanged || currentChanged || thoughtChanged;
  }

  scheduleRefresh() {
    if (this.disposed || !this.stale() || this.refreshing) return;
    this.refresh().catch(() => {});
  }

  async refresh({ force = false } = {}) {
    if (this.disposed) return this.snapshot();
    if (this.refreshing) return this.refreshing;
    if (!force && !this.stale()) return this.snapshot();
    this.refreshing = this.#refreshOnce().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  async #refreshOnce() {
    this.lastAttemptAt = Date.now();
    if (typeof this.loader !== "function") return this.snapshot();
    try {
      const result = await this.loader(this.cwd);
      if (this.disposed) return this.snapshot();
      this.apply(parseModelCatalog(result));
      if (this.models.length === 0) {
        const err = new Error("empty catalog");
        err.code = "empty-catalog";
        this.#fail(err);
        throw err;
      }
      return this.snapshot();
    } catch (err) {
      if (!this.disposed) this.#fail(err);
      throw err;
    }
  }

  dispose() {
    this.disposed = true;
    this.listeners.clear();
    this.refreshing = null;
  }

  #fail(err) {
    const message = this.formatError(err);
    this.lastError = typeof message === "string" && message.trim() !== ""
      ? message.trim()
      : defaultCatalogError(err);
    if (typeof this.onError === "function") {
      try { this.onError(this.lastError, err); } catch {}
    }
    this.#notify(this.snapshot());
    this.#notifyList();
  }

  #notify(snapshot) {
    for (const fn of this.listeners) {
      try { fn(snapshot); } catch {}
    }
  }

  #notifyList() {
    if (typeof this.onListChange === "function") {
      try { this.onListChange(this.snapshot()); } catch {}
    }
  }
}

function defaultCatalogError(err) {
  if (err && typeof err === "object" && err.code === "empty-catalog") {
    const text = typeof err.message === "string" ? err.message.trim() : "";
    return text !== "" && text !== "empty catalog"
      ? text
      : "模型目录为空（ACP session/new 没有返回可用模型）。";
  }
  const text = err && typeof err === "object" && err.message ? String(err.message) : String(err ?? "");
  return text.trim() !== "" ? text.trim().slice(0, 400) : "catalog refresh failed";
}

export function refreshCwd(cwd) {
  return typeof cwd === "string" && cwd.trim() !== "" ? cwd.trim() : tmpdir();
}
