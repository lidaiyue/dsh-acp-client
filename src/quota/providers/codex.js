import { Buffer } from "node:buffer";

import { QUOTA_REQUEST_TIMEOUT_MS, REFRESH_SKEW_MS, clampPercent, parseFiniteNumber, parseRetryAfterMs, refreshError, windowEntry } from "../shared.js";
import { overseasFetch } from "../http.js";

const CHATGPT_RECORD_KEY = "llm-pi-ai/openai-codex";
const CHATGPT_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const CHATGPT_TOKEN_URL = "https://auth.openai.com/oauth/token";
const CHATGPT_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";

function chatgptAccountId(access) {
  try {
    const payload = JSON.parse(Buffer.from(String(access).split(".")[1] ?? "", "base64url").toString("utf8"));
    const claim = payload["https://api.openai.com/auth"];
    return claim && typeof claim.chatgpt_account_id === "string" ? claim.chatgpt_account_id : undefined;
  } catch {
    return undefined;
  }
}

function parseChatgptExpiry(payload) {
  return parseFiniteNumber(payload && payload.expires) ?? 0;
}

function chatgptNeedsRefresh(payload) {
  return typeof payload?.access !== "string" || parseChatgptExpiry(payload) <= Date.now() + REFRESH_SKEW_MS;
}

function hasRefreshToken(payload) {
  return Boolean(payload && typeof payload.refresh === "string" && payload.refresh.trim() !== "");
}

async function refreshChatgptAccess(payload) {
  if (!hasRefreshToken(payload)) {
    throw refreshError("Codex session expired — sign in again", "auth");
  }
  let response;
  try {
    response = await overseasFetch(CHATGPT_TOKEN_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: CHATGPT_CLIENT_ID,
        refresh_token: payload.refresh.trim(),
      }),
      signal: AbortSignal.timeout(QUOTA_REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw refreshError(`OAuth refresh failed: ${error && error.message ? error.message : error}`, "transient");
  }
  const body = await response.json().catch(() => ({}));
  const accessToken = typeof body.access_token === "string" ? body.access_token.trim() : "";
  const expiresIn = body.expires_in;
  if (!response.ok || accessToken === "" || typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    const kind = response.status === 400 || response.status === 401 ? "auth" : "transient";
    throw refreshError(`OAuth refresh HTTP ${response.status}`, kind);
  }
  const refreshedToken = typeof body.refresh_token === "string" ? body.refresh_token.trim() : "";
  return {
    ...payload,
    access: accessToken,
    refresh: refreshedToken !== "" ? refreshedToken : payload.refresh.trim(),
    expires: Date.now() + expiresIn * 1000,
  };
}

async function loadChatgptPayload(credentials) {
  if (credentials === undefined) throw new Error("credential store unavailable");
  const record = await credentials.readRecord(CHATGPT_RECORD_KEY);
  if (record === undefined || record.kind !== "grant") return { status: "signed-out" };
  if (!chatgptNeedsRefresh(record.payload)) return { payload: record.payload };
  if (!hasRefreshToken(record.payload)) {
    const hasAccess = typeof record.payload?.access === "string" && record.payload.access.trim() !== "";
    if (hasAccess && parseChatgptExpiry(record.payload) > Date.now()) {
      return { payload: record.payload };
    }
    return { status: "signed-out" };
  }
  let refreshed;
  try {
    refreshed = await refreshChatgptAccess(record.payload);
  } catch (error) {
    if (error && error.kind === "auth") return { status: "signed-out" };
    return { status: "error", message: error && error.message ? error.message : String(error) };
  }
  let finalPayload;
  await credentials.modifyRecord(CHATGPT_RECORD_KEY, (current) => {
    if (current === undefined || current.kind !== "grant") {
      finalPayload = undefined;
      return current;
    }
    if (!chatgptNeedsRefresh(current.payload) && current.payload.access !== record.payload.access) {
      finalPayload = current.payload;
      return current;
    }
    finalPayload = refreshed;
    return { kind: "grant", payload: refreshed };
  });
  return finalPayload === undefined ? { status: "signed-out" } : { payload: finalPayload };
}

async function fetchChatgptUsage(payload) {
  const accountId = payload.accountId ?? chatgptAccountId(payload.access);
  const headers = {
    Accept: "application/json",
    Authorization: `Bearer ${payload.access}`,
    "User-Agent": "codex-cli/0.159.2",
  };
  if (accountId !== undefined) headers["chatgpt-account-id"] = accountId;
  const response = await overseasFetch(CHATGPT_USAGE_URL, { headers, signal: AbortSignal.timeout(QUOTA_REQUEST_TIMEOUT_MS) });
  const body = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, body, retryAfterMs: parseRetryAfterMs(response.headers) };
}

function chatgptKind(seconds) {
  if (seconds === 18000) return "5h";
  if (seconds === 604800) return "week";
  if (seconds % 86400 === 0 && seconds >= 86400 * 28 && seconds <= 86400 * 31) return "month";
  if (seconds === 86400) return "day";
  return "span";
}

function parseChatgptWindow(window) {
  if (window === null || typeof window !== "object") return undefined;
  const used = parseFiniteNumber(window.used_percent);
  if (used === undefined) return undefined;
  const usedPercent = clampPercent(used);
  const resetAt = parseFiniteNumber(window.reset_at);
  const finiteSeconds = parseFiniteNumber(window.limit_window_seconds);
  const kind = finiteSeconds === undefined ? "span" : chatgptKind(finiteSeconds);
  return windowEntry(
    kind,
    clampPercent(100 - usedPercent),
    resetAt !== undefined ? resetAt * 1000 : undefined,
    finiteSeconds,
  );
}

export function parseChatgptUsage(body) {
  const rateLimit = body && typeof body === "object" ? body.rate_limit : undefined;
  const primary = rateLimit && typeof rateLimit === "object" ? parseChatgptWindow(rateLimit.primary_window) : undefined;
  if (primary === undefined) throw new Error("usage payload has no primary window");
  const secondary = rateLimit && typeof rateLimit === "object" ? parseChatgptWindow(rateLimit.secondary_window) : undefined;
  const windows = secondary === undefined ? [primary] : [primary, secondary];
  const plan = typeof body.plan_type === "string" ? body.plan_type : undefined;
  return plan === undefined ? { status: "ok", windows } : { status: "ok", plan, windows };
}

export async function loadCodex(credentials) {
  const loaded = await loadChatgptPayload(credentials);
  if (loaded.payload === undefined) return loaded;
  let payload = loaded.payload;
  let result = await fetchChatgptUsage(payload);
  if (!result.ok && (result.status === 401 || result.status === 403)) {
    const staleAccess = payload.access;
    const latest = await credentials.readRecord(CHATGPT_RECORD_KEY);
    if (latest === undefined || latest.kind !== "grant") return { status: "signed-out" };
    let candidate;
    if (latest.payload.access !== staleAccess) {
      candidate = latest.payload;
    } else {
      if (!hasRefreshToken(latest.payload)) return { status: "signed-out" };
      let refreshed;
      try {
        refreshed = await refreshChatgptAccess(latest.payload);
      } catch (error) {
        if (error && error.kind === "auth") return { status: "signed-out" };
        return { status: "error", message: error && error.message ? error.message : String(error) };
      }
      await credentials.modifyRecord(CHATGPT_RECORD_KEY, (current) => {
        if (current === undefined || current.kind !== "grant") {
          candidate = undefined;
          return current;
        }
        if (current.payload.access !== staleAccess) {
          candidate = current.payload;
          return current;
        }
        candidate = refreshed;
        return { kind: "grant", payload: refreshed };
      });
    }
    payload = candidate;
    // 读取与重写之间可能被另一个窗口登出；按未登录处理而不是解引用 undefined。
    if (payload === undefined) return { status: "signed-out" };
    result = await fetchChatgptUsage(payload);
  }
  if (!result.ok) {
    if (result.status === 401 || result.status === 403) return { status: "signed-out" };
    return {
      status: "error",
      message: `usage HTTP ${result.status}`,
      statusCode: result.status,
      ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}),
    };
  }
  return parseChatgptUsage(result.body);
}
