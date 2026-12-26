import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { readFile, writeFile, rename, rm, stat } from "node:fs/promises";

import { QUOTA_REQUEST_TIMEOUT_MS, REFRESH_SKEW_MS, clampPercent, expandHome, windowEntry, parseMs, parseExpiresAt, parseRetryAfterMs, refreshError, safeMessage, withPathLock } from "../shared.js";
import { overseasFetch } from "../http.js";

const GROK_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
const GROK_TOKEN_URL = "https://auth.x.ai/oauth2/token";
const GROK_BILLING_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";

let cachedGrok;

function grokHome(env = process.env, home = homedir()) {
  return expandHome(env.GROK_HOME, home) || join(home, ".grok");
}

async function readGrokAuthEntry(path = join(grokHome(), "auth.json")) {
  let raw;
  let mode;
  let mtimeMs;
  try {
    raw = await readFile(path, "utf8");
    const info = await stat(path);
    mode = info.mode & 0o777;
    mtimeMs = info.mtimeMs;
  } catch (error) {
    if (error && error.code === "ENOENT") return undefined;
    throw error;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    // V8 的 JSON 解析错误消息会引用文件字节，这里不能让它带着 token 进入响应。
    throw new Error("grok auth.json is not valid JSON");
  }
  if (data === null || typeof data !== "object") return undefined;
  for (const [key, value] of Object.entries(data)) {
    if (value && typeof value === "object" && typeof value.key === "string" && value.key.trim() !== "" && key.includes("auth.x.ai")) {
      return { path, mode, mtimeMs, data, entryKey: key, value: { ...value, key: value.key.trim() } };
    }
  }
  return undefined;
}

function selectGrokSession(record, cached) {
  const storedRefresh = typeof record.value.refresh_token === "string" ? record.value.refresh_token.trim() : "";
  const stored = {
    path: record.path,
    entryKey: record.entryKey,
    key: record.value.key,
    refreshToken: storedRefresh,
    originRefreshToken: storedRefresh,
    expiresAtMs: parseExpiresAt(record.value.expires_at),
  };
  if (cached === undefined) return stored;
  if (cached.path !== record.path || cached.entryKey !== record.entryKey) return stored;
  const cachedOrigin = cached.originRefreshToken || cached.refreshToken;
  const sameSession = storedRefresh !== "" && cachedOrigin !== ""
    ? storedRefresh === cachedOrigin
    : stored.key === cached.key;
  if (!sameSession) return stored;
  return cached.expiresAtMs > stored.expiresAtMs ? cached : stored;
}

async function postForm(url, fields, fetcher = overseasFetch) {
  const response = await fetcher(url, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(fields),
    signal: AbortSignal.timeout(QUOTA_REQUEST_TIMEOUT_MS),
  });
  const body = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, body };
}

async function writeGrokAuthRecord(record, entry, burnedTokens = []) {
  const path = record.path;
  await withPathLock(path, async () => {
    let raw;
    let info;
    try {
      raw = await readFile(path, "utf8");
      info = await stat(path);
    } catch (error) {
      if (error && error.code === "ENOENT") return;
      throw error;
    }
    let diskData;
    try {
      diskData = JSON.parse(raw);
    } catch {
      throw new Error("grok auth.json is not valid JSON");
    }
    if (diskData === null || typeof diskData !== "object" || Array.isArray(diskData)) return;
    const diskEntry = diskData[record.entryKey];
    if (diskEntry === null || typeof diskEntry !== "object" || Array.isArray(diskEntry)) return;
    const diskRefresh = typeof diskEntry.refresh_token === "string" ? diskEntry.refresh_token.trim() : "";
    const burned = new Set(burnedTokens.filter((t) => typeof t === "string" && t !== ""));
    if (diskRefresh !== "" && !burned.has(diskRefresh)) {
      // 期间 grok CLI 已经写入了一个不同的新 refresh_token（或切换了账号），保留磁盘版本。
      return;
    }
    if (diskRefresh === "" && typeof diskEntry.key === "string" && diskEntry.key.trim() !== record.value.key) {
      return;
    }

    const mergedEntry = {
      ...diskEntry,
      key: entry.key,
      expires_at: entry.expires_at,
      ...(typeof entry.refresh_token === "string" && entry.refresh_token !== "" ? { refresh_token: entry.refresh_token } : {}),
    };
    const next = { ...diskData, [record.entryKey]: mergedEntry };
    const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      // 原本 group/world 可读的源文件在写入新 token 后不应继续保持宽松权限。
      const rawMode = (info.mode & 0o777) & 0o600;
      const mode = rawMode === 0 ? 0o600 : rawMode;
      await writeFile(tmp, JSON.stringify(next, null, 2) + "\n", { mode, flag: "wx" });
      await rename(tmp, path);
    } catch (error) {
      try { await rm(tmp, { force: true }); } catch {}
      throw error;
    }
  });
}

async function refreshGrokAccess(record, session, options = {}) {
  if (!session.refreshToken) {
    throw refreshError("OAuth token expired — run grok login", "auth");
  }
  const fetcher = options.fetcher ?? overseasFetch;
  const now = typeof options.now === "function" ? options.now() : Date.now();
  const burnedRefreshToken = session.refreshToken;
  let result;
  try {
    result = await postForm(GROK_TOKEN_URL, {
      grant_type: "refresh_token",
      client_id: GROK_CLIENT_ID,
      refresh_token: burnedRefreshToken,
    }, fetcher);
  } catch (error) {
    throw refreshError(`Grok token refresh failed: ${error && error.message ? error.message : error}`, "transient");
  }
  const body = result.body;
  const accessToken = typeof body.access_token === "string" ? body.access_token.trim() : "";
  const expiresIn = body.expires_in;
  if (!result.ok || accessToken === "" || typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    const kind = result.status === 400 || result.status === 401 ? "auth" : "transient";
    throw refreshError(`OAuth refresh HTTP ${result.status}`, kind);
  }
  const expiresAtMs = now + expiresIn * 1000;
  const refreshedToken = typeof body.refresh_token === "string" ? body.refresh_token.trim() : "";
  const nextRefreshToken = refreshedToken !== "" ? refreshedToken : session.refreshToken;
  const entry = {
    ...record.value,
    key: accessToken,
    expires_at: new Date(expiresAtMs).toISOString(),
    ...(nextRefreshToken !== "" ? { refresh_token: nextRefreshToken } : {}),
  };
  const nextSession = {
    path: record.path,
    entryKey: record.entryKey,
    key: accessToken,
    refreshToken: nextRefreshToken,
    originRefreshToken: session.originRefreshToken || session.refreshToken,
    expiresAtMs,
  };
  cachedGrok = nextSession;
  try {
    await writeGrokAuthRecord(record, entry, [burnedRefreshToken, nextSession.originRefreshToken]);
  } catch (error) {
    // 回写失败不阻断本次读数；进程内 cachedGrok 保留最新凭据，但清晰记录脱敏告警。
    try {
      console.warn(`[dsh-acp-client] failed to persist refreshed Grok credentials: ${safeMessage(error)}`);
    } catch {}
  }
  return nextSession;
}

async function fetchGrokBilling(token, fetcher = overseasFetch) {
  const response = await fetcher(GROK_BILLING_URL, {
    headers: {
      Authorization: `Bearer ${token}`,
      "x-xai-token-auth": "xai-grok-cli",
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(QUOTA_REQUEST_TIMEOUT_MS),
  });
  const body = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, body, retryAfterMs: parseRetryAfterMs(response.headers) };
}

function isActivePeriod(startMs, endMs) {
  const now = Date.now();
  return typeof startMs === "number" && typeof endMs === "number" && startMs <= now && now <= endMs;
}

function parseGrokUsedPercent(cfg, period) {
  if (typeof cfg.creditUsagePercent === "number" && Number.isFinite(cfg.creditUsagePercent)) return cfg.creditUsagePercent;
  const cap = cfg.onDemandCap && typeof cfg.onDemandCap === "object" ? cfg.onDemandCap.val : undefined;
  const usedVal = cfg.onDemandUsed && typeof cfg.onDemandUsed === "object" ? cfg.onDemandUsed.val : undefined;
  if (typeof cap === "number" && Number.isFinite(cap) && cap > 0 && typeof usedVal === "number" && Number.isFinite(usedVal)) {
    return (usedVal / cap) * 100;
  }
  const startMs = parseMs(period.start) ?? parseMs(cfg.billingPeriodStart);
  const endMs = parseMs(period.end) ?? parseMs(cfg.billingPeriodEnd);
  if (isActivePeriod(startMs, endMs)) return 0;
  return undefined;
}

function grokKind(periodType) {
  const text = typeof periodType === "string" ? periodType.toLowerCase() : "";
  if (text.includes("month")) return "month";
  if (text.includes("day") && !text.includes("week")) return "day";
  return "week";
}

export function parseGrokBilling(body) {
  const cfg = body && typeof body === "object" ? body.config : undefined;
  if (!cfg || typeof cfg !== "object") throw new Error("unexpected billing payload");
  const period = cfg.currentPeriod && typeof cfg.currentPeriod === "object" ? cfg.currentPeriod : {};
  const used = parseGrokUsedPercent(cfg, period);
  if (typeof used !== "number" || !Number.isFinite(used)) throw new Error("weekly usage percent unavailable");
  const remainingPercent = clampPercent(100 - used);
  const end = typeof period.end === "string" ? period.end : cfg.billingPeriodEnd;
  const kind = grokKind(typeof period.type === "string" ? period.type : undefined);
  return { status: "ok", windows: [windowEntry(kind, remainingPercent, parseMs(end))] };
}

export async function loadGrok(options = {}) {
  const fetcher = options.fetcher ?? overseasFetch;
  const nowFn = typeof options.now === "function" ? options.now : () => Date.now();
  const path = join(grokHome(options.env ?? process.env, options.home ?? homedir()), "auth.json");
  const record = await readGrokAuthEntry(path);
  if (record === undefined) {
    cachedGrok = undefined;
    return { status: "signed-out" };
  }
  let session = selectGrokSession(record, cachedGrok);
  if (cachedGrok !== undefined && session !== cachedGrok) {
    const cachedOrigin = cachedGrok.originRefreshToken || cachedGrok.refreshToken;
    const sameSession = cachedGrok.path === record.path && cachedGrok.entryKey === record.entryKey
      && (session.refreshToken !== "" && cachedOrigin !== "" ? session.refreshToken === cachedOrigin : session.key === cachedGrok.key);
    if (!sameSession) cachedGrok = undefined;
  }
  let refreshed = false;
  let lastRefreshError;
  if (session.refreshToken !== "" && session.expiresAtMs > 0 && session.expiresAtMs - nowFn() <= REFRESH_SKEW_MS) {
    refreshed = true;
    try {
      session = await refreshGrokAccess(record, session, { fetcher, now: nowFn });
    } catch (error) {
      lastRefreshError = error;
      if (nowFn() >= session.expiresAtMs) {
        if (error && error.kind === "transient") return { status: "error", message: error.message };
        cachedGrok = undefined;
        return { status: "signed-out" };
      }
    }
  }
  let result = await fetchGrokBilling(session.key, fetcher);
  if (!result.ok && (result.status === 401 || result.status === 403) && session.refreshToken !== "" && !refreshed) {
    refreshed = true;
    try {
      session = await refreshGrokAccess(record, session, { fetcher, now: nowFn });
      result = await fetchGrokBilling(session.key, fetcher);
    } catch (error) {
      if (error && error.kind === "transient") return { status: "error", message: error.message };
      cachedGrok = undefined;
      return { status: "signed-out" };
    }
  }
  if (!result.ok) {
    if (result.status === 401 || result.status === 403) {
      if (lastRefreshError && lastRefreshError.kind === "transient") {
        return { status: "error", message: lastRefreshError.message };
      }
      cachedGrok = undefined;
      return { status: "signed-out" };
    }
    return {
      status: "error",
      message: `billing HTTP ${result.status}`,
      statusCode: result.status,
      ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}),
    };
  }
  return parseGrokBilling(result.body);
}
