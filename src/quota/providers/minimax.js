import { homedir } from "node:os";
import { join } from "node:path";
import { readFile } from "node:fs/promises";

import { QUOTA_REQUEST_TIMEOUT_MS, clampPercent, expandHome, parseFiniteNumber, parseInstant, parseRetryAfterMs, windowEntry } from "../shared.js";
import { directFetch, overseasFetch } from "../http.js";

const TOKEN_SKEW_MS = 60 * 1000;

function minimaxDataRoots(env = process.env, home = homedir()) {
  const roots = [];
  const explicit = expandHome(env.MINIMAX_DATA_DIR, home) || expandHome(env.MAVIS_DATA_DIR, home);
  if (explicit !== "") roots.push(explicit);
  const profile = typeof env.MINIMAX_PROFILE === "string" ? env.MINIMAX_PROFILE.trim() : "";
  if (profile !== "") roots.push(join(home, `.minimax-${profile}`));
  roots.push(join(home, ".minimax"));
  return [...new Set(roots)];
}

function normalizeMiniMaxRegion(raw) {
  const lowered = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (lowered === "cn" || lowered === "china") return "cn";
  if (lowered === "en" || lowered === "global" || lowered === "intl") return "en";
  return undefined;
}

function minimaxAuthCandidates(options = {}) {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const normalized = normalizeMiniMaxRegion(env.MINIMAX_REGION);
  const regions = normalized === undefined ? ["cn", "en"] : [normalized];
  const list = [];
  for (const root of minimaxDataRoots(env, home)) {
    for (const region of regions) {
      const dir = join(root, "auth", "prod", region, "mcode-public");
      list.push({ region, path: join(dir, "auth.json"), statePath: join(dir, "auth-state.json") });
    }
  }
  return list;
}

function collectRecords(document) {
  if (document === null || typeof document !== "object" || Array.isArray(document)) return [];
  const records = document.records && typeof document.records === "object" && !Array.isArray(document.records)
    ? Object.values(document.records)
    : [document];
  const out = [];
  for (const record of records) {
    if (record === null || typeof record !== "object") continue;
    const accessToken = typeof record.accessToken === "string" && record.accessToken !== ""
      ? record.accessToken
      : typeof record.access_token === "string" && record.access_token !== "" ? record.access_token : undefined;
    if (accessToken === undefined) continue;
    const expiresAtMs = parseInstant(record.expiresAtMs ?? record.expires_at_ms) ?? 0;
    const generation = parseFiniteNumber(record.generation);
    out.push({
      accessToken,
      ...(typeof record.refreshToken === "string" && record.refreshToken !== "" ? { refreshToken: record.refreshToken } : {}),
      expiresAtMs,
      ...(generation !== undefined ? { generation } : {}),
    });
  }
  return out;
}

function isFreshMiniMaxToken(credential, now) {
  return credential.expiresAtMs === 0 || credential.expiresAtMs - now > TOKEN_SKEW_MS;
}

function isBetterMiniMaxCredential(next, best, now) {
  if (best === undefined) return true;
  const nextFresh = isFreshMiniMaxToken(next, now);
  const bestFresh = isFreshMiniMaxToken(best, now);
  if (nextFresh !== bestFresh) return nextFresh;
  if (next.expiresAtMs === 0 && best.expiresAtMs !== 0) return false;
  if (best.expiresAtMs === 0 && next.expiresAtMs !== 0) return true;
  return next.expiresAtMs > best.expiresAtMs;
}

export function parseMiniMaxAuthDocument(document, state, now = Date.now()) {
  const records = collectRecords(document);
  if (records.length === 0) return undefined;
  const stateGeneration = state ? parseFiniteNumber(state.generation) : undefined;
  const pool = stateGeneration !== undefined
    ? records.filter((item) => item.generation === stateGeneration)
    : records;
  if (pool.length === 0) return undefined;
  return pool.reduce((best, item) => (isBetterMiniMaxCredential(item, best, now) ? item : best));
}

async function readMiniMaxCredential(options = {}, now = Date.now()) {
  const env = options.env ?? process.env;
  const envToken = typeof env.MINIMAX_ACCESS_TOKEN === "string" ? env.MINIMAX_ACCESS_TOKEN.trim() : "";
  if (envToken !== "") {
    return { credential: { accessToken: envToken, expiresAtMs: 0 }, region: normalizeMiniMaxRegion(env.MINIMAX_REGION) ?? "cn" };
  }
  let best;
  for (const candidate of minimaxAuthCandidates(options)) {
    let text;
    try {
      text = await readFile(candidate.path, "utf8");
    } catch (error) {
      if (error && error.code === "ENOENT") continue;
      throw error;
    }
    let document;
    try {
      document = JSON.parse(text);
    } catch {
      continue;
    }
    let state;
    try {
      state = JSON.parse(await readFile(candidate.statePath, "utf8"));
    } catch {}
    const credential = parseMiniMaxAuthDocument(document, state, now);
    if (credential === undefined) continue;
    if (best === undefined || isBetterMiniMaxCredential(credential, best.credential, now)) {
      best = { credential, region: candidate.region };
    }
  }
  return best;
}

function parsePercentValue(value) {
  return parseFiniteNumber(value, { stripPercent: true });
}

function remainingPercent(remainingField, usedField, totalField, statusField) {
  const status = parseFiniteNumber(statusField);
  if (status === 3) return undefined;
  if (status === 2) return 0;
  const remaining = parsePercentValue(remainingField);
  if (remaining !== undefined) return clampPercent(remaining);
  const used = parsePercentValue(usedField);
  if (used === undefined) return undefined;
  const total = parsePercentValue(totalField);
  return clampPercent(total !== undefined ? total - used : 100 - used);
}

function resetTimeMs(endTime, remainsTime, now) {
  const end = parseFiniteNumber(endTime);
  if (end !== undefined && end > 0) return end > 1e12 ? end : end * 1000;
  const remains = parseFiniteNumber(remainsTime);
  if (remains !== undefined && remains > 0) return now + remains;
  return undefined;
}

export function parseMiniMaxRemains(body, now = Date.now()) {
  const base = body && typeof body.base_resp === "object" ? body.base_resp : undefined;
  const statusCode = base ? parseFiniteNumber(base.status_code) : undefined;
  if (statusCode !== undefined && statusCode !== 0) {
    const error = new Error(`MiniMax quota code ${base.status_code}${typeof base.status_msg === "string" && base.status_msg ? `: ${base.status_msg}` : ""}`);
    error.code = "MINIMAX_BASE_ERROR";
    error.statusCode = statusCode;
    throw error;
  }
  const rows = body && Array.isArray(body.model_remains) ? body.model_remains : [];
  const item = rows.find((row) => row && row.model_name === "general") ?? rows.find((row) => row && typeof row === "object");
  if (item === undefined) throw new Error("MiniMax quota payload has no model_remains");
  const windows = [];
  const interval = remainingPercent(
    item.current_interval_remaining_percent,
    item.current_interval_used_percent,
    item.current_interval_total_percent,
    item.current_interval_status,
  );
  if (interval !== undefined) {
    const resetsAtMs = resetTimeMs(item.end_time, item.remains_time, now);
    windows.push(windowEntry("5h", interval, resetsAtMs === undefined ? undefined : Math.max(resetsAtMs, now)));
  }
  const weekly = remainingPercent(
    item.current_weekly_remaining_percent,
    item.current_weekly_used_percent,
    item.current_weekly_total_percent,
    item.current_weekly_status,
  );
  if (weekly !== undefined) {
    const resetsAtMs = resetTimeMs(item.weekly_end_time, item.weekly_remains_time, now);
    windows.push(windowEntry("week", weekly, resetsAtMs === undefined ? undefined : Math.max(resetsAtMs, now)));
  }
  if (windows.length === 0) throw new Error("MiniMax quota payload has no quota windows");
  const plan = typeof item.current_subscribe_title === "string" && item.current_subscribe_title !== ""
    ? item.current_subscribe_title
    : undefined;
  return plan === undefined ? { status: "ok", windows } : { status: "ok", plan, windows };
}

async function fetchMiniMaxRemains(credential, region, fetcher) {
  const base = region === "en" ? "https://api.minimax.io" : "https://api.minimax.cn";
  const response = await fetcher(`${base}/backend/account/token_plan/remains_percent`, {
    headers: {
      Authorization: `Bearer ${credential.accessToken}`,
      Accept: "application/json",
      "User-Agent": "mcode-cli",
    },
    signal: AbortSignal.timeout(QUOTA_REQUEST_TIMEOUT_MS),
  });
  const body = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, body, retryAfterMs: parseRetryAfterMs(response.headers) };
}

export async function loadMiniMax(options = {}) {
  const now = typeof options.now === "function" ? options.now() : Date.now();
  const found = await readMiniMaxCredential(options, now);
  if (found === undefined) return { status: "signed-out" };
  if (found.credential.expiresAtMs > 0 && found.credential.expiresAtMs - now <= TOKEN_SKEW_MS) {
    // mcode 自己负责刷新并维护 generation；外部写回会让 App 判定登录失效，这里只读不刷。
    return { status: "signed-out" };
  }
  const fetcher = options.fetcher ?? (found.region === "cn" ? directFetch : overseasFetch);
  const result = await fetchMiniMaxRemains(found.credential, found.region, fetcher);
  if (result.status === 401 || result.status === 403) return { status: "signed-out" };
  if (!result.ok) {
    return {
      status: "error",
      message: `MiniMax quota HTTP ${result.status}`,
      statusCode: result.status,
      ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}),
    };
  }
  try {
    return parseMiniMaxRemains(result.body, now);
  } catch (error) {
    if (error && (error.statusCode === 1016 || error.statusCode === 1003)) return { status: "signed-out" };
    throw error;
  }
}
