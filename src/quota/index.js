import { safeMessage } from "./shared.js";
import { overseasFetch } from "./http.js";
import { destroyProxyAgents } from "./proxy.js";
import { checkTrust, json } from "../dsh/routes.js";
import { loadGlm, migrateGlmApiKey } from "./providers/glm.js";
import { loadGrok } from "./providers/grok.js";
import { loadCodex } from "./providers/codex.js";
import { loadCodebuddy } from "./providers/codebuddy.js";
import { loadAgy } from "./providers/agy.js";
import { loadClaude } from "./providers/claude.js";
import { loadKimi } from "./providers/kimi.js";
import { loadMiniMax } from "./providers/minimax.js";
import { loadQianwen } from "./providers/qianwen.js";

export const QUOTA_STATUS_PATH = "/plugins/dsh-acp-client/quota/status";

export const QUOTA_AGENT_IDS = [
  "codebuddy",
  "claude",
  "codex",
  "grok",
  "agy",
  "kimi",
  "glm",
  "minimax",
  "qianwen",
];

const QUOTA_AGENT_SET = new Set(QUOTA_AGENT_IDS);

export function requestedQuotaAgents(req) {
  let raw = null;
  try {
    raw = new URL(req.url ?? "/", "http://x").searchParams.get("providers");
  } catch {
    raw = null;
  }
  if (raw === null || raw.trim() === "") return QUOTA_AGENT_IDS.slice();
  const ids = raw.split(",").map((part) => part.trim()).filter((part) => QUOTA_AGENT_SET.has(part));
  return [...new Set(ids)];
}

export function wantsQuotaRefresh(req) {
  return req.headers["x-dsh-quota-refresh"] === "1" || req.headers["x-dsh-acp-quota-refresh"] === "1";
}

function loadQuotaProvider(id, credentials, force = false) {
  if (id === "codebuddy") return loadCodebuddy();
  if (id === "claude") return loadClaude(credentials);
  if (id === "codex") return loadCodex(credentials);
  if (id === "grok") return loadGrok();
  if (id === "agy") return loadAgy(overseasFetch, undefined, undefined, force);
  if (id === "kimi") return loadKimi();
  if (id === "glm") return loadGlm(credentials);
  if (id === "minimax") return loadMiniMax();
  if (id === "qianwen") return loadQianwen();
  return Promise.resolve({ status: "error", message: "unknown provider" });
}

const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 30_000;
const FORCE_RATE_LIMIT_COOLDOWN_MS = 5_000;
const MAX_RATE_LIMIT_COOLDOWN_MS = 300_000;

/**
 * 每次请求都实时回源；做三件事：
 * - 同一 provider 的并发请求合并（inflight）
 * - 上游失败时保留上一次成功值，并附 refreshError 说明
 * - 遇到 429 / Retry-After 时短冷却退避，避免反复打限流接口
 */
export function createSnapshotStore(loader = loadQuotaProvider, now = () => Date.now()) {
  const slots = new Map();

  function slotOf(id) {
    let slot = slots.get(id);
    if (slot === undefined) {
      slot = {
        value: undefined,
        at: 0,
        inflight: undefined,
        inflightForced: false,
        pendingForced: undefined,
        cooldownUntil: 0,
        rateLimitedAt: 0,
        rateLimitError: undefined,
      };
      slots.set(id, slot);
    }
    return slot;
  }

  function remember(slot, next) {
    const t = now();
    const hadOk = slot.value !== undefined && slot.value.status === "ok";
    const failed = next === undefined || next === null || (typeof next === "object" && next.status === "error");
    if (failed) {
      const rawMessage = next && typeof next.message === "string" && next.message !== "" ? next.message : "refresh failed";
      const message = safeMessage(rawMessage);
      const explicitRetryMs = next && typeof next === "object" && typeof next.retryAfterMs === "number"
        && Number.isFinite(next.retryAfterMs) && next.retryAfterMs > 0
        ? next.retryAfterMs
        : undefined;
      const isRateLimited = explicitRetryMs !== undefined
        || (next && typeof next === "object" && next.statusCode === 429)
        || /\bHTTP\s+429\b/i.test(rawMessage);
      if (isRateLimited) {
        const cooldownMs = Math.min(MAX_RATE_LIMIT_COOLDOWN_MS, Math.max(1000, explicitRetryMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS));
        slot.rateLimitedAt = t;
        slot.cooldownUntil = t + cooldownMs;
        slot.rateLimitError = message;
      }
      const isAuthFailure = Boolean(next && typeof next === "object" && next.authError === true);
      if (hadOk && !isAuthFailure) {
        return { value: slot.value, fetchedAt: slot.at, refreshError: message };
      }
      const sanitized = next && typeof next === "object"
        ? { ...next, status: "error", message }
        : { status: "error", message };
      slot.value = sanitized;
      slot.at = t;
      return { value: slot.value, fetchedAt: slot.at, refreshError: message };
    }
    slot.cooldownUntil = 0;
    slot.rateLimitedAt = 0;
    slot.rateLimitError = undefined;
    slot.value = next;
    slot.at = t;
    return { value: slot.value, fetchedAt: slot.at };
  }

  function start(slot, id, credentials, force) {
    slot.inflightForced = force;
    const pending = Promise.resolve()
      .then(() => loader(id, credentials, force))
      .then((next) => remember(slot, next))
      .catch((error) => {
        const retryAfterMs = error && typeof error.retryAfterMs === "number" ? error.retryAfterMs : undefined;
        const statusCode = error && typeof error.status === "number" ? error.status : undefined;
        return remember(slot, {
          status: "error",
          message: safeMessage(error),
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          ...(statusCode !== undefined ? { statusCode } : {}),
        });
      })
      .finally(() => {
        if (slot.inflight === pending) {
          slot.inflight = undefined;
          slot.inflightForced = false;
        }
      });
    slot.inflight = pending;
    return pending;
  }

  function cooldownHit(slot, force) {
    const t = now();
    const effectiveCooldownUntil = force
      ? Math.min(slot.cooldownUntil, slot.rateLimitedAt + FORCE_RATE_LIMIT_COOLDOWN_MS)
      : slot.cooldownUntil;
    if (slot.value !== undefined && slot.cooldownUntil > 0 && t < effectiveCooldownUntil) {
      return {
        value: slot.value,
        fetchedAt: slot.at,
        refreshError: slot.rateLimitError ?? "rate limited",
      };
    }
    return undefined;
  }

  function snapshot(id, credentials, force = false) {
    const slot = slotOf(id);
    if (slot.inflight !== undefined) {
      if (!force || slot.inflightForced) return slot.inflight;
      if (slot.pendingForced !== undefined) return slot.pendingForced;
      const queued = slot.inflight
        .then(() => cooldownHit(slot, true) ?? start(slot, id, credentials, true))
        .finally(() => {
          if (slot.pendingForced === queued) slot.pendingForced = undefined;
        });
      slot.pendingForced = queued;
      return queued;
    }
    const cached = cooldownHit(slot, force);
    if (cached !== undefined) return Promise.resolve(cached);
    return start(slot, id, credentials, force);
  }

  return { snapshot };
}

function publicProviderValue(value) {
  if (value === null || typeof value !== "object") return value;
  if (value.partial !== true && value.retryAfterMs === undefined && value.statusCode === undefined && value.authError === undefined) {
    return value;
  }
  const { partial: _partial, retryAfterMs: _retryAfterMs, statusCode: _statusCode, authError: _authError, ...rest } = value;
  return rest;
}

function safeJson(res, status, body) {
  if (!res || res.headersSent || res.writableEnded || res.destroyed) return;
  json(res, status, body);
}

export function createQuotaRoute(ctx, store = createSnapshotStore(), credentialsOf = () => undefined) {
  return async function handleQuotaRoute(req, res, peer) {
    try {
      if (req.method !== "GET") {
        safeJson(res, 405, { ok: false, error: "method not allowed" });
        return;
      }
      if (!checkTrust(req, res, ctx, peer)) return;
      const ids = requestedQuotaAgents(req);
      const force = wantsQuotaRefresh(req);
      const credentials = credentialsOf();
      const entries = await Promise.all(ids.map(async (id) => [id, await store.snapshot(id, credentials, force)]));
      const providers = {};
      const meta = {};
      for (const [id, entry] of entries) {
        const raw = entry.value;
        providers[id] = publicProviderValue(raw);
        meta[id] = {
          fetchedAt: entry.fetchedAt,
          pending: typeof entry.refreshError !== "string" && raw !== null && typeof raw === "object" && raw.partial === true,
        };
        if (typeof entry.refreshError === "string") meta[id].refreshError = entry.refreshError;
      }
      safeJson(res, 200, { ok: true, providers, meta });
    } catch (error) {
      safeJson(res, 500, { ok: false, error: safeMessage(error) });
    }
  };
}

export { destroyProxyAgents, migrateGlmApiKey };
