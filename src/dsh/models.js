/**
 * ACP model & reasoning effort catalog parser + stale-while-revalidate disk cache.
 */

import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { isObject, readJsonObjectSync, redact, trimmed, writeJsonAtomic } from "../util.js";
import { explainAgentError } from "../protocol/runtime.js";

const REFRESH_INTERVAL_MS = 15 * 60 * 1000;
const RETRY_INTERVAL_MS = 30 * 1000;
const AUTH_RETRY_INTERVAL_MS = 5 * 60 * 1000;
export const DUMMY_MODEL = "codebuddy";
const EMPTY_CATALOG_CODE = "empty-catalog";

function isAuthCatalogError(err, formatted = "") {
  const raw = err && typeof err === "object" ? trimmed(err.message) : trimmed(err);
  const text = `${raw}\n${trimmed(formatted)}`;
  return /\b(?:auth(?:entication|orization)?\s+required|unauthenticated|not\s+logged\s+in|login\s+required|unauthorized)\b|\/auth\b|未登录|请先[^\n]{0,16}登录/i.test(text);
}

function defaultCatalogCachePath() {
  return join(homedir(), ".dsh", "dsh-acp-client", "catalogs.json");
}

export function defaultContextWindow(agentId, modelId = "") {
  const aid = trimmed(agentId).toLowerCase();
  const mid = trimmed(modelId);
  if (aid === "grok") return 256_000;
  if (aid === "agy") {
    if (/^gemini/i.test(mid)) return 1_048_576;
    if (/^claude/i.test(mid)) return /\[1m\]/i.test(mid) ? 1_000_000 : 200_000;
  }
  if (aid === "claude") {
    if (/\[1m\]/i.test(mid)) return 1_000_000;
    if (/^(?:default|opus|sonnet|haiku|claude)/i.test(mid)) return 200_000;
  }
  return undefined;
}

const FORBIDDEN_CACHE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isSafeCacheKey(key) {
  return typeof key === "string" && key !== "" && !FORBIDDEN_CACHE_KEYS.has(key);
}

function normalizeContextWindowsMap(raw) {
  const out = {};
  if (!isObject(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    const id = trimmed(k);
    if (isSafeCacheKey(id) && isWellFormedModelId(id) && typeof v === "number" && Number.isFinite(v) && v > 0) {
      out[id] = Math.round(v);
    }
  }
  return out;
}

export function createCatalogCacheStore({ path } = {}) {
  const file = trimmed(path) || defaultCatalogCachePath();
  const rawData = readJsonObjectSync(file);
  const data = Object.create(null);
  for (const [k, v] of Object.entries(rawData)) {
    if (isSafeCacheKey(k)) data[k] = v;
  }
  let writeChain = Promise.resolve();
  let dirty = false;
  let scheduled = false;

  const flush = () => {
    scheduled = false;
    if (!dirty) return;
    dirty = false;
    writeChain = writeChain.then(() => writeJsonAtomic(file, data)).catch(() => {});
  };

  return {
    path: file,
    get(key) {
      const k = trimmed(key);
      if (!isSafeCacheKey(k) || !Object.hasOwn(data, k)) return undefined;
      const entry = data[k];
      return isObject(entry) && Array.isArray(entry.models) && entry.models.length > 0 ? entry : undefined;
    },
    getContextWindows(key) {
      const k = trimmed(key);
      if (!isSafeCacheKey(k) || !Object.hasOwn(data, k)) return {};
      const entry = data[k];
      return isObject(entry) ? normalizeContextWindowsMap(entry.contextWindows) : {};
    },
    save(key, snapshot) {
      const k = trimmed(key);
      if (!isSafeCacheKey(k) || !snapshot) return;
      const hasModels = Array.isArray(snapshot.models) && snapshot.models.length > 0;
      const contextWindows = normalizeContextWindowsMap(snapshot.contextWindows);
      const hasWindows = Object.keys(contextWindows).length > 0;
      if (!hasModels && !hasWindows) return;
      const prev = Object.hasOwn(data, k) && isObject(data[k]) ? data[k] : null;
      const mergedWindows = { ...normalizeContextWindowsMap(prev && prev.contextWindows), ...contextWindows };
      data[k] = {
        models: hasModels ? snapshot.models.map((m) => ({ ...m })) : (Array.isArray(prev && prev.models) ? prev.models : []),
        currentId: typeof snapshot.currentId === "string" && snapshot.currentId !== ""
          ? snapshot.currentId
          : (typeof (prev && prev.currentId) === "string" ? prev.currentId : ""),
        thoughtLevel: snapshot.thoughtLevel !== undefined ? (snapshot.thoughtLevel || null) : ((prev && prev.thoughtLevel) || null),
        ...(Object.keys(mergedWindows).length > 0 ? { contextWindows: mergedWindows } : {}),
        updatedAt: Number.isFinite(snapshot.updatedAt) && snapshot.updatedAt > 0
          ? snapshot.updatedAt
          : (hasModels ? Date.now() : ((prev && Number.isFinite(prev.updatedAt) ? prev.updatedAt : 0)))
      };
      dirty = true;
      if (!scheduled) {
        scheduled = true;
        queueMicrotask(flush);
      }
    },
    clear(key) {
      const k = trimmed(key);
      if (!isSafeCacheKey(k) || !Object.hasOwn(data, k)) return;
      delete data[k];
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

export function isWellFormedModelId(id) {
  if (typeof id !== "string") return false;
  const v = id.trim();
  return v !== "" && v.length <= 200 && !/\s/.test(v) && !/[\u0000-\u001f]/.test(v);
}

function stringifyId(v) {
  if (typeof v === "string") return v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return "";
}

function compactCredit(raw) {
  const t = String(raw ?? "").trim().replace(/\s+/g, " ");
  if (t === "") return "";
  const x = t.match(/^x(\d+(?:\.\d+)?)\s+credits?$/i);
  if (x) return `x${x[1]}`;
  const p = t.match(/^(\d+(?:\.\d+)?)\s+credits?$/i);
  if (p) return `x${p[1]}`;
  return t;
}

function creditBadgeFromText(description, ...rest) {
  const parts = [description, ...rest];
  const text = parts.filter((p) => typeof p === "string" && p.trim() !== "").join(" ");
  if (text.trim() === "") return undefined;
  const hasFree = /(?:^|[^\p{L}\p{N}])(?:free|免费)(?:$|[^\p{L}\p{N}])/iu.test(text);
  const zeroCredits = text.match(/\bx\s*0(?:\.0+)?\s*credits?\b/i) || text.match(/(?:^|[^\w])0(?:\.0+)?\s*credits?\b/i);
  const zeroPoints = text.match(/0(?:\.0+)?\s*积分/);
  if (hasFree || zeroCredits || zeroPoints) {
    if (/免费/.test(text)) return { text: "免费", tone: "success" };
    if (/\bfree\b/i.test(text)) return { text: "free", tone: "success" };
    if (zeroPoints) return { text: compactCredit(zeroPoints[0]), tone: "success" };
    if (zeroCredits) return { text: compactCredit(zeroCredits[0]), tone: "success" };
    return { text: "免费", tone: "success" };
  }
  const points = text.match(/(\d+(?:\.\d+)?)\s*积分/);
  if (points) return { text: compactCredit(points[0]), tone: "neutral" };
  const xCredits = text.match(/\bx\s*(\d+(?:\.\d+)?)\s*credits?\b/i);
  if (xCredits) return { text: `x${xCredits[1]}`, tone: "neutral" };
  const plainCredits = text.match(/\b(\d+(?:\.\d+)?)\s*credits?\b/i);
  if (plainCredits) return { text: `x${plainCredits[1]}`, tone: "neutral" };
  // Bare multiplier descriptions (e.g. CodeBuddy `deepseek-v4.1-flash-paid`: "x0.11", `glm-5.3-flash-paid`: "x0.08")
  if (typeof description === "string") {
    const bare = description.trim().match(/^x\s*(\d+(?:\.\d+)?)$/i);
    if (bare) {
      const value = Number(bare[1]);
      return { text: `x${bare[1]}`, tone: Number.isFinite(value) && value === 0 ? "success" : "neutral" };
    }
  }
  return undefined;
}

function positiveWindow(v) {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined;
}

function modelMetaFromItem(item) {
  if (!isObject(item)) return {};
  const meta = isObject(item._meta) ? item._meta : {};
  const contextWindow = positiveWindow(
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
      if (!isObject(raw)) continue;
      const id = stringifyId(raw.id ?? raw.value);
      if (id === "" || seen.has(id)) continue;
      seen.add(id);
      const entry = { id, name: trimmed(raw.label) || trimmed(raw.name) || id };
      if (trimmed(raw.description) !== "") entry.description = raw.description;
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
  const entry = { id, name: trimmed(name) || id };
  if (trimmed(description) !== "") entry.description = description;
  const badge = creditBadgeFromText(description, name);
  if (badge) entry.badge = badge;
  if (meta.contextWindow !== undefined) entry.contextWindow = meta.contextWindow;
  if (meta.reasoning !== undefined) entry.reasoning = meta.reasoning;
  return entry;
}

function disambiguateDuplicateModelNames(models) {
  if (!Array.isArray(models) || models.length < 2) return models;
  const counts = new Map();
  for (const m of models) {
    const key = trimmed(m.name).toLowerCase();
    if (key !== "") counts.set(key, (counts.get(key) || 0) + 1);
  }
  const ids = new Set(models.map((m) => m.id));
  for (const m of models) {
    const key = trimmed(m.name).toLowerCase();
    if ((counts.get(key) || 0) < 2) continue;
    if (/-paid$/i.test(m.id) && ids.has(m.id.replace(/-paid$/i, "")) && !/\bpaid\b/i.test(m.name)) {
      m.name = `${m.name} (paid)`;
    }
  }
  return models;
}

function modelsFromList(list, primaryKey) {
  if (!Array.isArray(list)) return [];
  const models = [];
  const seen = new Set();
  for (const item of list) {
    if (!isObject(item)) continue;
    const id = primaryKey === "modelId"
      ? stringifyId(item.modelId ?? item.value ?? item.id)
      : stringifyId(item.value ?? item.modelId ?? item.id);
    if (!isWellFormedModelId(id) || seen.has(id)) continue;
    seen.add(id);
    models.push(modelEntry(id, item.name, item.description, modelMetaFromItem(item)));
  }
  return disambiguateDuplicateModelNames(models);
}

function normalizeConfigKey(v) {
  return stringifyId(v).toLowerCase().replace(/-/g, "_");
}

function isModelConfigOption(item) {
  return isObject(item) && (item.id === "model" || item.category === "model" || item.configId === "model");
}

function isThoughtConfigOption(item) {
  if (!isObject(item)) return false;
  const keys = [item.id, item.category, item.configId].map(normalizeConfigKey);
  return keys.some((k) => (
    k === "thought_level" || k === "thoughtlevel" || k === "thinking"
    || k === "reasoning" || k === "reasoning_effort" || k === "reasoningeffort" || k === "effort"
  ));
}

function isModeConfigOption(item) {
  if (!isObject(item)) return false;
  return [item.id, item.category, item.configId].map(normalizeConfigKey).some((k) => k === "mode");
}

function effortsFromOptions(options) {
  if (!Array.isArray(options)) return [];
  const out = [];
  const seen = new Set();
  for (const item of options) {
    if (!isObject(item)) continue;
    const id = stringifyId(item.value ?? item.id);
    if (id === "" || seen.has(id)) continue;
    seen.add(id);
    const entry = { id, name: trimmed(item.name) || id };
    if (trimmed(item.description) !== "") entry.description = item.description;
    out.push(entry);
  }
  return out;
}

function thoughtFromOption(opt) {
  if (!isThoughtConfigOption(opt)) return null;
  const id = stringifyId(opt.id ?? opt.configId) || "thought_level";
  const currentValue = stringifyId(opt.currentValue ?? opt.value);
  const efforts = effortsFromOptions(opt.options);
  if (efforts.length === 0 && currentValue === "") return null;
  return { id, currentValue, efforts };
}

export function parseThoughtLevel(result) {
  if (!isObject(result)) return null;
  if (Array.isArray(result.configOptions)) {
    const found = result.configOptions.find(isThoughtConfigOption);
    if (found) return thoughtFromOption(found);
  }
  return isThoughtConfigOption(result) ? thoughtFromOption(result) : null;
}

export function parseModelCatalog(result) {
  if (!isObject(result)) return { models: [], currentId: "", thoughtLevel: null };
  let models = [];
  let currentId = "";

  const modelOpt = (Array.isArray(result.configOptions) && result.configOptions.find(isModelConfigOption))
    || (isModelConfigOption(result) ? result : null);
  if (modelOpt) {
    currentId = stringifyId(modelOpt.currentValue ?? modelOpt.value ?? modelOpt.currentModelId);
    models = modelsFromList(modelOpt.options, "value");
  }

  const packed = isObject(result.models) ? result.models : null;
  const available = packed ? modelsFromList(packed.availableModels, "modelId") : [];
  if (models.length === 0 && packed) {
    if (!currentId) currentId = stringifyId(packed.currentModelId);
    models = available;
  } else if (packed) {
    if (!currentId) currentId = stringifyId(packed.currentModelId);
    if (available.length > 0) {
      const byId = new Map(available.map((m) => [m.id, m]));
      models = models.map((m) => {
        const extra = byId.get(m.id);
        if (!extra) return m;
        return {
          ...m,
          ...(m.contextWindow === undefined && extra.contextWindow !== undefined ? { contextWindow: extra.contextWindow } : {}),
          ...(m.reasoning === undefined && extra.reasoning !== undefined ? { reasoning: extra.reasoning } : {})
        };
      });
    }
  }

  if (models.length === 0 && Array.isArray(result.models)) {
    models = modelsFromList(result.models, "modelId");
  }

  if (!currentId) {
    const hasSingleOptionIdentity = trimmed(result.configId) !== "" || trimmed(result.id) !== "" || trimmed(result.category) !== "";
    const allowCur = Array.isArray(result.configOptions)
      || isModelConfigOption(result)
      || (!hasSingleOptionIdentity && !isThoughtConfigOption(result) && !isModeConfigOption(result));
    currentId = stringifyId(
      result.currentId ?? result.currentModelId ?? (allowCur ? result.currentValue : "") ?? (allowCur ? result.model : "")
    );
  }
  if (currentId && !isWellFormedModelId(currentId)) currentId = "";

  const parsed = { models, currentId };
  if (Array.isArray(result.configOptions) || isThoughtConfigOption(result)) {
    parsed.thoughtLevel = parseThoughtLevel(result);
  }
  return parsed;
}

export function catalogFromUpdate(update) {
  if (!isObject(update)) return null;
  const kind = trimmed(update.sessionUpdate);
  const looksLikeConfig = kind === "config_option_update"
    || kind === "config_options_update"
    || kind === "session_config_option_update"
    || kind === "session_info_update";
  if (looksLikeConfig || update.configOptions || isModelConfigOption(update) || isThoughtConfigOption(update) || update.models) {
    const parsed = parseModelCatalog(update);
    if (!isThoughtConfigOption(update) && !Array.isArray(update.configOptions) && parsed.thoughtLevel == null) {
      delete parsed.thoughtLevel;
    }
    if (parsed.models.length > 0 || parsed.currentId !== "" || Object.hasOwn(parsed, "thoughtLevel")) return parsed;
  }
  if ((update.configId === "model" || update.id === "model") && (update.currentValue !== undefined || update.value !== undefined)) {
    const cur = stringifyId(update.currentValue ?? update.value);
    return { models: modelsFromList(update.options, "value"), currentId: isWellFormedModelId(cur) ? cur : "" };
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

function sameReasoning(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if ((a.defaultEffort || "") !== (b.defaultEffort || "")) return false;
  const ea = Array.isArray(a.efforts) ? a.efforts : [];
  const eb = Array.isArray(b.efforts) ? b.efforts : [];
  if (ea.length !== eb.length) return false;
  for (let i = 0; i < ea.length; i += 1) {
    if (!ea[i] || !eb[i]) return false;
    if (ea[i].id !== eb[i].id || ea[i].name !== eb[i].name || (ea[i].description || "") !== (eb[i].description || "")) {
      return false;
    }
  }
  return true;
}

function sameModels(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].id !== b[i].id || a[i].name !== b[i].name || (a[i].description || "") !== (b[i].description || "")) return false;
    const ba = a[i].badge;
    const bb = b[i].badge;
    if (Boolean(ba) !== Boolean(bb) || (ba && (ba.text !== bb.text || ba.tone !== bb.tone))) return false;
    if ((a[i].contextWindow ?? undefined) !== (b[i].contextWindow ?? undefined)) return false;
    if (!sameReasoning(a[i].reasoning, b[i].reasoning)) return false;
  }
  return true;
}

function cloneEfforts(list) {
  return list.map((e) => ({ id: e.id, name: e.name, ...(e.description !== undefined ? { description: e.description } : {}) }));
}

function sameThought(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.id !== b.id || a.currentValue !== b.currentValue || a.efforts.length !== b.efforts.length) return false;
  return a.efforts.every((e, i) => e.id === b.efforts[i].id && e.name === b.efforts[i].name);
}

function mergeThought(prev, incoming) {
  if (incoming === null) return null;
  if (incoming === undefined) return prev;
  const base = isObject(prev) ? prev : { id: "thought_level", currentValue: "", efforts: [] };
  const efforts = incoming.efforts && incoming.efforts.length > 0 ? cloneEfforts(incoming.efforts) : cloneEfforts(base.efforts);
  if (efforts.length === 0) return null;
  return {
    id: incoming.id || base.id || "thought_level",
    currentValue: incoming.currentValue || base.currentValue || "",
    efforts
  };
}

export function formatCatalogFailure(err, { name, command } = {}) {
  const label = trimmed(name) || "ACP";
  if (err && typeof err === "object" && err.code === EMPTY_CATALOG_CODE) {
    const t = trimmed(err.message);
    return redact(t && t !== "empty catalog" ? t : `${label} 模型目录为空（ACP session/new 没有返回可用模型）。`);
  }
  const explained = explainAgentError(err, trimmed(command) || label, label);
  return redact(trimmed(explained) || `${label} catalog refresh failed`);
}

export function isUnknownModelError(err) {
  const text = err && typeof err === "object" && err.message ? String(err.message) : String(err ?? "");
  return /\bunknown\s+model(?:\s+id)?\b/i.test(text);
}

export function explainUnknownModelError(err, { label = "ACP", modelId = "", catalog } = {}) {
  if (!isUnknownModelError(err)) return undefined;
  const who = trimmed(label) || "ACP";
  const raw = trimmed(err && typeof err === "object" && err.message ? err.message : String(err ?? ""));
  const explicit = trimmed(modelId);
  const fromRaw = (raw.match(/unknown\s+model(?:\s+id)?\s*[:：]\s*([^\s,;]+)/i) || [])[1] || "";
  const id = explicit || fromRaw;
  const model = id !== "" ? `「${id}」` : "";
  const failure = catalog && typeof catalog.failure === "function" ? trimmed(catalog.failure()) : "";
  const reason = failure !== "" ? `最近一次模型目录刷新失败：${failure}。` : "";
  return redact(
    `${who} 无法识别模型${model}（provider 返回 ${raw}）。${reason}`
    + "通常是模型列表过期或模型已下线，也可能是网络/代理异常导致 provider 拉不到模型配置；"
    + "请检查网络/代理后刷新模型列表，或切换其他模型重试。"
  );
}

export function logCatalogFailure(logger, provider, message) {
  const line = `[dsh-acp-client] ${trimmed(provider) || "acp"} catalog refresh failed: ${trimmed(message) || "catalog refresh failed"}`;
  try { if (logger && typeof logger.warn === "function") { logger.warn(line); return line; } } catch {}
  try { console.warn(line); } catch {}
  return line;
}

export class ModelCatalog {
  constructor({ loader, cwd, onListChange, onError, formatError, cache, cacheKey } = {}) {
    this.loader = typeof loader === "function" ? loader : undefined;
    this.cwd = trimmed(cwd) || tmpdir();
    this.onListChange = typeof onListChange === "function" ? onListChange : undefined;
    this.onError = typeof onError === "function" ? onError : undefined;
    this.formatError = typeof formatError === "function" ? formatError : (e) => formatCatalogFailure(e);
    this.cache = cache && typeof cache.get === "function" && typeof cache.save === "function" ? cache : undefined;
    this.cacheKey = trimmed(cacheKey);

    this.models = [];
    this.currentId = "";
    this.thoughtLevel = null;
    this.contextWindows = new Map();
    this.updatedAt = 0;
    this.lastAttemptAt = 0;
    this.lastError = null;
    this.lastErrorAuth = false;
    this.refreshing = null;
    this.refreshingForce = false;
    this.listeners = new Set();
    this.disposed = false;
    this.#hydrate();
  }

  #hydrate() {
    if (!this.cache || !this.cacheKey) return;
    if (typeof this.cache.getContextWindows === "function") {
      try {
        const persisted = this.cache.getContextWindows(this.cacheKey);
        for (const [id, sz] of Object.entries(persisted || {})) {
          if (isWellFormedModelId(id) && typeof sz === "number" && Number.isFinite(sz) && sz > 0) {
            this.contextWindows.set(id, Math.round(sz));
          }
        }
      } catch {}
    }
    let cached;
    try { cached = this.cache.get(this.cacheKey); } catch { cached = undefined; }
    if (!cached) return;
    if (isObject(cached.contextWindows)) {
      for (const [id, sz] of Object.entries(cached.contextWindows)) {
        if (isWellFormedModelId(id) && typeof sz === "number" && Number.isFinite(sz) && sz > 0) {
          this.contextWindows.set(id, Math.round(sz));
        }
      }
    }
    if (!Array.isArray(cached.models)) return;
    const valid = cached.models.filter((m) => isObject(m) && isWellFormedModelId(m.id));
    if (valid.length === 0) return;
    this.models = valid.map((m) => {
      const w = positiveWindow(m.contextWindow);
      if (w !== undefined) {
        this.contextWindows.set(m.id, w);
        return { ...m, contextWindow: w };
      }
      const learned = this.contextWindows.get(m.id);
      return learned !== undefined ? { ...m, contextWindow: learned } : { ...m };
    });
    const cur = trimmed(cached.currentId);
    this.currentId = isWellFormedModelId(cur) && cur !== DUMMY_MODEL ? cur : this.models[0].id;
    this.thoughtLevel = cached.thoughtLevel ? mergeThought(null, cached.thoughtLevel) : null;
    this.updatedAt = Number.isFinite(cached.updatedAt) && cached.updatedAt > 0 ? cached.updatedAt : 0;
  }

  snapshot() {
    return {
      models: this.models.map((m) => ({ ...m })),
      currentId: this.currentId,
      thoughtLevel: this.thoughtLevel
        ? { id: this.thoughtLevel.id, currentValue: this.thoughtLevel.currentValue, efforts: cloneEfforts(this.thoughtLevel.efforts) }
        : null,
      contextWindows: Object.fromEntries(this.contextWindows),
      updatedAt: this.updatedAt,
      error: this.lastError
    };
  }

  list() { return this.models.map((m) => ({ ...m })); }
  failure() { return trimmed(this.lastError) || undefined; }

  contextWindowOf(modelId) {
    const id = trimmed(modelId);
    if (id === "") return undefined;
    const mapped = this.contextWindows.get(id);
    if (typeof mapped === "number" && Number.isFinite(mapped) && mapped > 0) return mapped;
    const found = this.models.find((m) => m.id === id);
    return found ? positiveWindow(found.contextWindow) : undefined;
  }

  noteContextWindow(modelId, size) {
    if (this.disposed) return false;
    const id = trimmed(modelId);
    if (!isWellFormedModelId(id) || typeof size !== "number" || !Number.isFinite(size) || size <= 0) return false;
    const v = Math.round(size);
    const prev = this.contextWindows.get(id);
    this.contextWindows.set(id, v);
    let modelPatched = false;
    for (let i = 0; i < this.models.length; i += 1) {
      if (this.models[i].id === id && this.models[i].contextWindow !== v) {
        this.models[i] = { ...this.models[i], contextWindow: v };
        modelPatched = true;
      }
    }
    const changed = prev !== v || modelPatched;
    if (changed && this.cache && this.cacheKey) {
      try { this.cache.save(this.cacheKey, this.snapshot()); } catch {}
    }
    return changed;
  }

  reasoning() {
    const t = this.thoughtLevel;
    if (!t || !Array.isArray(t.efforts) || t.efforts.length === 0) return undefined;
    const efforts = cloneEfforts(t.efforts);
    const info = { efforts };
    if (t.currentValue && efforts.some((e) => e.id === t.currentValue)) info.defaultEffort = t.currentValue;
    return info;
  }

  stale() {
    if (this.models.length === 0) {
      const interval = this.lastErrorAuth ? AUTH_RETRY_INTERVAL_MS : RETRY_INTERVAL_MS;
      return !this.lastAttemptAt || Date.now() - this.lastAttemptAt >= interval;
    }
    return !this.updatedAt || Date.now() - this.updatedAt >= REFRESH_INTERVAL_MS;
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  apply(parsed) {
    if (this.disposed) return false;
    if (!isObject(parsed)) return false;
    const incoming = Array.isArray(parsed.models)
      ? parsed.models.filter((m) => isObject(m) && isWellFormedModelId(m.id))
      : [];
    for (const m of incoming) {
      const w = positiveWindow(m.contextWindow);
      if (w !== undefined) this.contextWindows.set(m.id, w);
    }
    const nextModels = incoming.length > 0
      ? incoming.map((m) => {
          const learned = m.contextWindow === undefined ? this.contextWindows.get(m.id) : undefined;
          return learned !== undefined ? { ...m, contextWindow: learned } : { ...m };
        })
      : this.models;
    let explicitCurrent = trimmed(parsed.currentId);
    if (explicitCurrent && !isWellFormedModelId(explicitCurrent)) explicitCurrent = "";
    const hasExplicitCurrent = explicitCurrent !== "" && explicitCurrent !== DUMMY_MODEL;
    let nextCurrent = hasExplicitCurrent ? explicitCurrent : this.currentId;
    if (nextCurrent === DUMMY_MODEL) nextCurrent = "";
    if (incoming.length > 0 && !hasExplicitCurrent && nextCurrent !== "" && !nextModels.some((m) => m.id === nextCurrent)) {
      nextCurrent = "";
    }
    if (!nextCurrent && nextModels.length > 0) nextCurrent = nextModels[0].id;
    const nextThought = Object.hasOwn(parsed, "thoughtLevel") ? mergeThought(this.thoughtLevel, parsed.thoughtLevel) : this.thoughtLevel;

    const listChanged = !sameModels(this.models, nextModels);
    const currentChanged = nextCurrent !== this.currentId;
    const thoughtChanged = !sameThought(this.thoughtLevel, nextThought);
    if (incoming.length > 0) {
      this.models = nextModels;
      this.updatedAt = Date.now();
      this.lastError = null;
      this.lastErrorAuth = false;
    }
    this.currentId = nextCurrent;
    this.thoughtLevel = nextThought;
    if (this.cache && this.cacheKey && (this.models.length > 0 || this.contextWindows.size > 0) && (incoming.length > 0 || listChanged || currentChanged || thoughtChanged)) {
      try { this.cache.save(this.cacheKey, this.snapshot()); } catch {}
    }
    if (listChanged || currentChanged || thoughtChanged) {
      for (const fn of this.listeners) { try { fn(this.snapshot()); } catch {} }
    }
    if ((listChanged || thoughtChanged) && this.onListChange) {
      try { this.onListChange(this.snapshot()); } catch {}
    }
    return listChanged || currentChanged || thoughtChanged;
  }

  scheduleRefresh() {
    if (this.disposed || !this.stale() || this.refreshing) return;
    this.refresh().catch(() => {});
  }

  async refresh({ force = false } = {}) {
    if (this.disposed) return this.snapshot();
    if (this.refreshing) {
      if (force && !this.refreshingForce) {
        try { await this.refreshing; } catch {}
        if (this.disposed) return this.snapshot();
        return this.refresh({ force: true });
      }
      return this.refreshing;
    }
    if (!force && !this.stale()) return this.snapshot();
    this.refreshingForce = Boolean(force);
    this.refreshing = this.#refreshOnce(force).finally(() => {
      this.refreshing = null;
      this.refreshingForce = false;
    });
    return this.refreshing;
  }

  async #refreshOnce(force = false) {
    this.lastAttemptAt = Date.now();
    if (!this.loader) return this.snapshot();
    try {
      const result = await this.loader(this.cwd, { force: Boolean(force) });
      if (this.disposed) return this.snapshot();
      this.apply(parseModelCatalog(result));
      if (this.models.length === 0) {
        throw Object.assign(new Error("empty catalog"), { code: EMPTY_CATALOG_CODE });
      }
      return this.snapshot();
    } catch (err) {
      if (!this.disposed) this.#fail(err);
      throw err;
    }
  }

  #fail(err) {
    const prevError = this.lastError;
    const nextError = trimmed(this.formatError(err)) || "catalog refresh failed";
    const isAuth = isAuthCatalogError(err, nextError);
    let cleared = false;
    if (isAuth && (this.models.length > 0 || this.currentId !== "")) {
      this.models = [];
      this.currentId = "";
      this.thoughtLevel = null;
      this.updatedAt = 0;
      cleared = true;
      if (this.cache && this.cacheKey && typeof this.cache.clear === "function") {
        try { this.cache.clear(this.cacheKey); } catch {}
      }
    }
    this.lastError = nextError;
    this.lastErrorAuth = isAuth;
    if (this.onError) { try { this.onError(this.lastError, err); } catch {} }
    if (cleared || nextError !== prevError) {
      for (const fn of this.listeners) { try { fn(this.snapshot()); } catch {} }
      if (this.onListChange) { try { this.onListChange(this.snapshot()); } catch {} }
    }
  }

  dispose() {
    this.disposed = true;
    this.listeners.clear();
    this.refreshing = null;
    this.refreshingForce = false;
    if (this.cache && typeof this.cache.flush === "function") { try { void this.cache.flush(); } catch {} }
  }
}

export function refreshCwd(cwd) {
  return trimmed(cwd) || tmpdir();
}
