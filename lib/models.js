import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const REFRESH_INTERVAL_MS = 15 * 60 * 1000;
export const RETRY_INTERVAL_MS = 30 * 1000;
export const DUMMY_MODEL = "codebuddy";

export function defaultCatalogCachePath() {
  return join(homedir(), ".dsh", "dsh-acp-client", "catalogs.json");
}

function readCatalogCacheFile(path) {
  try {
    const raw = readFileSync(path, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Lightweight on-disk cache for ACP model catalogs (stale-while-revalidate).
 * Reads once at startup; writes are coalesced and atomic so switching sessions
 * never waits on spawning a cold ACP process just to populate the picker.
 */
export function createCatalogCacheStore({ path } = {}) {
  const file = typeof path === "string" && path.trim() !== "" ? path.trim() : defaultCatalogCachePath();
  const data = readCatalogCacheFile(file);
  let writeChain = Promise.resolve();
  let dirty = false;
  let scheduled = false;

  const flush = () => {
    scheduled = false;
    if (!dirty) return;
    dirty = false;
    const payload = JSON.stringify(data, null, 2) + "\n";
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeChain = writeChain.then(async () => {
      try {
        await mkdir(dirname(file), { recursive: true });
        await writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
        await rename(tmp, file);
      } catch {}
    });
  };

  return {
    path: file,
    get(key) {
      if (typeof key !== "string" || key.trim() === "") return undefined;
      const entry = data[key.trim()];
      if (!entry || typeof entry !== "object" || !Array.isArray(entry.models) || entry.models.length === 0) {
        return undefined;
      }
      return entry;
    },
    save(key, snapshot) {
      if (typeof key !== "string" || key.trim() === "" || !snapshot || !Array.isArray(snapshot.models) || snapshot.models.length === 0) {
        return;
      }
      data[key.trim()] = {
        models: snapshot.models.map((model) => ({ ...model })),
        currentId: typeof snapshot.currentId === "string" ? snapshot.currentId : "",
        thoughtLevel: snapshot.thoughtLevel || null,
        mode: snapshot.mode || null,
        updatedAt: Number.isFinite(snapshot.updatedAt) ? snapshot.updatedAt : Date.now()
      };
      dirty = true;
      if (!scheduled) {
        scheduled = true;
        queueMicrotask(flush);
      }
    },
    flush() {
      flush();
      return writeChain;
    }
  };
}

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

function positiveContextWindow(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}

function modelMetaFromItem(item) {
  if (!item || typeof item !== "object") return {};
  const meta = item._meta && typeof item._meta === "object" ? item._meta : {};
  const contextWindow = positiveContextWindow(
    item.contextWindow ?? item.maxContextTokens ?? meta.totalContextTokens ?? meta.contextWindow ?? meta.maxContextTokens
  );
  let reasoning;
  const rawEfforts = Array.isArray(meta.reasoningEfforts)
    ? meta.reasoningEfforts
    : (Array.isArray(item.reasoningEfforts) ? item.reasoningEfforts : null);
  if (rawEfforts && meta.supportsReasoningEffort !== false) {
    const efforts = [];
    const seen = new Set();
    let defaultEffort = stringifyId(meta.reasoningEffort ?? item.reasoningEffort);
    for (const raw of rawEfforts) {
      if (!raw || typeof raw !== "object") continue;
      const id = stringifyId(raw.id ?? raw.value);
      if (id === "" || seen.has(id)) continue;
      seen.add(id);
      const name = typeof raw.label === "string" && raw.label.trim() !== ""
        ? raw.label.trim()
        : (typeof raw.name === "string" && raw.name.trim() !== "" ? raw.name.trim() : id);
      const entry = { id, name };
      if (typeof raw.description === "string" && raw.description.trim() !== "") entry.description = raw.description;
      efforts.push(entry);
      if (defaultEffort === "" && raw.default === true) defaultEffort = id;
    }
    if (efforts.length > 0) {
      reasoning = { efforts };
      if (defaultEffort && efforts.some((e) => e.id === defaultEffort)) reasoning.defaultEffort = defaultEffort;
    }
  }
  return { contextWindow, reasoning };
}

function modelEntry(id, name, description, meta = {}) {
  const entry = { id };
  entry.name = typeof name === "string" && name.trim() !== "" ? name.trim() : id;
  if (typeof description === "string" && description.trim() !== "") {
    entry.description = description;
  }
  const badge = creditBadgeFromText(description, name);
  if (badge) entry.badge = badge;
  if (meta.contextWindow !== undefined) entry.contextWindow = meta.contextWindow;
  if (meta.reasoning !== undefined) entry.reasoning = meta.reasoning;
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
    models.push(modelEntry(id, item.name, item.description, modelMetaFromItem(item)));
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
    models.push(modelEntry(id, item.name, item.description, modelMetaFromItem(item)));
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
    || key === "reasoning_effort"
    || key === "reasoningeffort"
    || key === "effort"
  ));
}

export function isModeConfigOption(item) {
  if (item === undefined || item === null || typeof item !== "object") return false;
  const keys = [item.id, item.category, item.configId].map(normalizeConfigKey);
  return keys.some((key) => key === "mode");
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

function modeConfigFromOption(option) {
  if (!isModeConfigOption(option)) return null;
  const id = stringifyId(option.id ?? option.configId) || "mode";
  const currentValue = stringifyId(option.currentValue ?? option.value ?? option.currentModeId);
  const options = effortsFromOptions(option.options);
  if (options.length === 0 && currentValue === "") return null;
  return { id, currentValue, options };
}

/**
 * Parse official ACP execution mode config from `configOptions` (id/category
 * "mode") or legacy `modes.{ currentModeId, availableModes }`.
 */
export function parseModeConfig(result) {
  if (result === undefined || result === null || typeof result !== "object") return null;
  const fromList = modeConfigFromOption(findConfigOption(result.configOptions, isModeConfigOption));
  if (fromList) return fromList;
  if (isModeConfigOption(result)) return modeConfigFromOption(result);
  const packed = result.modes && typeof result.modes === "object" && !Array.isArray(result.modes)
    ? result.modes
    : null;
  if (packed) {
    const currentValue = stringifyId(packed.currentModeId ?? packed.currentValue);
    const options = effortsFromOptions(packed.availableModes ?? packed.options);
    if (options.length > 0 || currentValue !== "") {
      return { id: "mode", currentValue, options };
    }
  }
  const direct = stringifyId(result.currentModeId ?? result.modeId);
  if (direct !== "") return { id: "mode", currentValue: direct, options: [] };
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
  const availableModels = packed ? modelsFromAvailable(packed.availableModels) : [];
  if (models.length === 0 && packed) {
    if (!currentId) currentId = stringifyId(packed.currentModelId);
    models = availableModels;
  } else if (packed) {
    if (!currentId) currentId = stringifyId(packed.currentModelId);
    if (availableModels.length > 0) {
      const metaById = new Map(availableModels.map((m) => [m.id, m]));
      models = models.map((model) => {
        const extra = metaById.get(model.id);
        if (!extra) return model;
        const merged = { ...model };
        if (merged.contextWindow === undefined && extra.contextWindow !== undefined) merged.contextWindow = extra.contextWindow;
        if (merged.reasoning === undefined && extra.reasoning !== undefined) merged.reasoning = extra.reasoning;
        return merged;
      });
    }
  }

  if (models.length === 0 && Array.isArray(result.models)) {
    models = result.models.flatMap((item) => {
      if (item === undefined || item === null || typeof item !== "object") return [];
      const id = stringifyId(item.id ?? item.modelId ?? item.value);
      if (!isWellFormedModelId(id)) return [];
      return [modelEntry(id, item.name, item.description, modelMetaFromItem(item))];
    });
  }

  if (!currentId) {
    // A thought-level or mode option's currentValue is not a model id.
    const useCurrentValue = (!isThoughtConfigOption(result) && !isModeConfigOption(result))
      || hasConfigOptionsList(result)
      || isModelConfigOption(result);
    currentId = stringifyId(
      result.currentId
      ?? result.currentModelId
      ?? (useCurrentValue ? result.currentValue : "")
      ?? (useCurrentValue ? result.model : "")
    );
  }
  if (currentId && !isWellFormedModelId(currentId)) currentId = "";

  const parsed = { models, currentId };
  // A complete configOptions list can clear a stale thought-level / mode picker.
  // A lone model option (or models-only payload) must not.
  if (hasConfigOptionsList(result)) {
    parsed.thoughtLevel = parseThoughtLevel(result);
    parsed.mode = parseModeConfig(result);
  } else {
    if (isThoughtConfigOption(result)) parsed.thoughtLevel = parseThoughtLevel(result);
    if (isModeConfigOption(result) || (result.modes && typeof result.modes === "object")) {
      parsed.mode = parseModeConfig(result);
    }
  }
  return parsed;
}

/**
 * Parse a session/update payload that may carry a model-catalog,
 * thought-level, or mode change. Returns null when the update is unrelated.
 */
export function catalogFromUpdate(update) {
  if (update === undefined || update === null || typeof update !== "object") return null;
  const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
  if (kind === "current_mode_update") {
    const mode = parseModeConfig(update);
    return mode ? { models: [], currentId: "", mode } : null;
  }
  const looksLikeConfig = kind === "config_option_update"
    || kind === "config_options_update"
    || kind === "session_config_option_update"
    || kind === "session_info_update";
  if (looksLikeConfig || update.configOptions || isModelConfigOption(update) || isThoughtConfigOption(update) || isModeConfigOption(update) || update.models || update.modes) {
    const parsed = parseModelCatalog(update);
    if (parsed.models.length > 0 || parsed.currentId !== "" || Object.hasOwn(parsed, "thoughtLevel") || Object.hasOwn(parsed, "mode")) {
      if (!isThoughtConfigOption(update) && !hasConfigOptionsList(update) && parsed.thoughtLevel == null) {
        delete parsed.thoughtLevel;
      }
      if (!isModeConfigOption(update) && !hasConfigOptionsList(update) && !update.modes && parsed.mode == null) {
        delete parsed.mode;
      }
      if (parsed.models.length > 0 || parsed.currentId !== "" || Object.hasOwn(parsed, "thoughtLevel") || Object.hasOwn(parsed, "mode")) return parsed;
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
  if (isModeConfigOption(update) && (update.currentValue !== undefined || update.value !== undefined || update.options)) {
    const mode = parseModeConfig(update) || {
      id: stringifyId(update.id ?? update.configId) || "mode",
      currentValue: stringifyId(update.currentValue ?? update.value),
      options: effortsFromOptions(update.options)
    };
    return { models: [], currentId: "", mode };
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

function sameModeConfig(left, right) {
  if (!left && !right) return true;
  if (!left || !right) return false;
  if (left.id !== right.id || left.currentValue !== right.currentValue) return false;
  if (left.options.length !== right.options.length) return false;
  for (let i = 0; i < left.options.length; i++) {
    if (left.options[i].id !== right.options[i].id) return false;
    if (left.options[i].name !== right.options[i].name) return false;
    if ((left.options[i].description || "") !== (right.options[i].description || "")) return false;
  }
  return true;
}

function mergeModeConfig(previous, incoming) {
  if (incoming === null) return null;
  if (incoming === undefined) return previous;
  const prev = previous && typeof previous === "object" ? previous : { id: "mode", currentValue: "", options: [] };
  const options = incoming.options && incoming.options.length > 0 ? cloneEfforts(incoming.options) : cloneEfforts(prev.options);
  const id = incoming.id || prev.id || "mode";
  const currentValue = incoming.currentValue !== "" && incoming.currentValue !== undefined
    ? incoming.currentValue
    : prev.currentValue;
  if (options.length === 0 && currentValue === "") return null;
  return { id, currentValue, options };
}

/**
 * In-memory ACP model catalog for one agent. Refresh is injected so tests never
 * spawn a real agent process, and `listModels` can stay non-blocking.
 */
export class ModelCatalog {
  constructor({ loader, cwd, onListChange, onError, formatError, cache, cacheKey } = {}) {
    this.loader = typeof loader === "function" ? loader : undefined;
    this.cwd = typeof cwd === "string" && cwd.trim() !== "" ? cwd.trim() : tmpdir();
    this.onListChange = typeof onListChange === "function" ? onListChange : undefined;
    this.onError = typeof onError === "function" ? onError : undefined;
    this.formatError = typeof formatError === "function" ? formatError : defaultCatalogError;
    this.cache = cache && typeof cache.get === "function" && typeof cache.save === "function" ? cache : undefined;
    this.cacheKey = typeof cacheKey === "string" && cacheKey.trim() !== "" ? cacheKey.trim() : "";
    this.models = [];
    this.currentId = "";
    this.thoughtLevel = null;
    this.mode = null;
    this.updatedAt = 0;
    this.lastAttemptAt = 0;
    this.lastError = null;
    this.refreshing = null;
    this.listeners = new Set();
    this.disposed = false;
    this.#hydrateFromCache();
  }

  #hydrateFromCache() {
    if (!this.cache || !this.cacheKey) return;
    let cached;
    try { cached = this.cache.get(this.cacheKey); } catch { cached = undefined; }
    if (!cached || !Array.isArray(cached.models) || cached.models.length === 0) return;
    const valid = cached.models.filter((item) => item && typeof item === "object" && isWellFormedModelId(item.id));
    if (valid.length === 0) return;
    this.models = valid.map((model) => ({ ...model }));
    const cur = typeof cached.currentId === "string" ? cached.currentId.trim() : "";
    this.currentId = isWellFormedModelId(cur) && cur !== DUMMY_MODEL ? cur : this.models[0].id;
    this.thoughtLevel = cached.thoughtLevel ? mergeThoughtLevel(null, cached.thoughtLevel) : null;
    this.mode = cached.mode ? mergeModeConfig(null, cached.mode) : null;
    this.updatedAt = Number.isFinite(cached.updatedAt) && cached.updatedAt > 0 ? cached.updatedAt : 0;
  }

  snapshot() {
    return {
      models: this.models.map((model) => ({ ...model })),
      currentId: this.currentId,
      thoughtLevel: this.thoughtLevel
        ? { id: this.thoughtLevel.id, currentValue: this.thoughtLevel.currentValue, efforts: cloneEfforts(this.thoughtLevel.efforts) }
        : null,
      mode: this.mode
        ? { id: this.mode.id, currentValue: this.mode.currentValue, options: cloneEfforts(this.mode.options) }
        : null,
      updatedAt: this.updatedAt,
      error: this.lastError
    };
  }

  modeConfig() {
    if (!this.mode || !Array.isArray(this.mode.options) || this.mode.options.length === 0) return null;
    return {
      id: this.mode.id || "mode",
      currentValue: this.mode.currentValue || "",
      options: cloneEfforts(this.mode.options)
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
    const nextMode = Object.hasOwn(parsed, "mode")
      ? mergeModeConfig(this.mode, parsed.mode)
      : this.mode;

    const listChanged = !sameModelList(this.models, nextModels);
    const currentChanged = nextCurrent !== this.currentId;
    const thoughtChanged = !sameThoughtLevel(this.thoughtLevel, nextThought);
    const modeChanged = !sameModeConfig(this.mode, nextMode);
    if (incoming.length > 0) {
      this.models = nextModels;
      this.updatedAt = Date.now();
      this.lastError = null;
    }
    this.currentId = nextCurrent;
    this.thoughtLevel = nextThought;
    this.mode = nextMode;
    if (this.cache && this.cacheKey && this.models.length > 0 && (incoming.length > 0 || listChanged || currentChanged || thoughtChanged || modeChanged)) {
      try { this.cache.save(this.cacheKey, this.snapshot()); } catch {}
    }
    if (listChanged || currentChanged || thoughtChanged || modeChanged) this.#notify(this.snapshot());
    if (listChanged || thoughtChanged) this.#notifyList();
    return listChanged || currentChanged || thoughtChanged || modeChanged;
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
