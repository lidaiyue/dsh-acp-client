import { homedir } from "node:os";
import { join } from "node:path";
import { readFile } from "node:fs/promises";

import { QUOTA_REQUEST_TIMEOUT_MS, clampPercent, expandHome, parseFiniteNumber, parseInstant, parseRetryAfterMs, windowEntry } from "../shared.js";
import { overseasFetch } from "../http.js";

const USAGE_URL = "https://api.kimi.com/coding/v1/usages";
const TOKEN_SKEW_MS = 60 * 1000;

export function kimiCredentialCandidates(env = process.env, home = homedir()) {
  const list = [expandHome(env.KIMI_CODE_CREDENTIALS, home), expandHome(env.KIMI_CREDENTIALS, home)];
  const roots = [expandHome(env.KIMI_SHARE_DIR, home), expandHome(env.KIMI_CODE_HOME, home), join(home, ".kimi-code"), join(home, ".kimi")];
  for (const root of roots) {
    if (root !== "") list.push(join(root, "credentials", "kimi-code.json"));
  }
  return [...new Set(list.filter(Boolean))];
}

function parseKimiCredentialDocument(document) {
  if (document === null || typeof document !== "object" || Array.isArray(document)) return undefined;
  const accessToken = typeof document.access_token === "string" && document.access_token !== ""
    ? document.access_token
    : undefined;
  if (accessToken === undefined) return undefined;
  const expiresAtMs = parseInstant(document.expires_at, { utc: true }) ?? 0;
  return {
    accessToken,
    ...(typeof document.refresh_token === "string" && document.refresh_token !== ""
      ? { refreshToken: document.refresh_token }
      : {}),
    expiresAtMs,
  };
}

async function readKimiCredential(env, home) {
  for (const path of kimiCredentialCandidates(env, home)) {
    let text;
    try {
      text = await readFile(path, "utf8");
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
    const credential = parseKimiCredentialDocument(document);
    if (credential !== undefined) return credential;
  }
  return undefined;
}

function parseQuotaNumber(value) {
  return parseFiniteNumber(value, { stripPercent: true });
}

function parseKimiMs(value) {
  return parseInstant(value, { utc: true, allowSeconds: false });
}

function ratioRemaining(detail) {
  const limit = parseQuotaNumber(detail?.limit);
  const remaining = parseQuotaNumber(detail?.remaining);
  if (limit === undefined || remaining === undefined || limit <= 0) return undefined;
  return clampPercent((remaining / limit) * 100);
}

function windowSecondsOf(window) {
  if (window === null || typeof window !== "object") return undefined;
  const duration = parseQuotaNumber(window.duration);
  if (duration === undefined || duration <= 0) return undefined;
  const unit = typeof window.timeUnit === "string" ? window.timeUnit.toUpperCase() : "TIME_UNIT_MINUTE";
  if (unit.includes("MILLISECOND")) return duration / 1000;
  if (unit.includes("SECOND")) return duration;
  if (unit.includes("MINUTE")) return duration * 60;
  if (unit.includes("HOUR")) return duration * 3600;
  if (unit.includes("DAY")) return duration * 86400;
  if (unit.includes("WEEK")) return duration * 7 * 86400;
  return duration * 60;
}

function windowKindOf(seconds) {
  if (seconds === 5 * 3600) return "5h";
  if (seconds === 7 * 86400) return "week";
  if (seconds === 86400) return "day";
  return "span";
}

export function parseKimiUsage(body) {
  if (body === null || typeof body !== "object") throw new Error("unexpected Kimi usage payload");
  const windows = [];
  const usage = body.usage && typeof body.usage === "object" ? body.usage : undefined;
  const totalRemaining = usage ? ratioRemaining(usage) : undefined;
  if (totalRemaining !== undefined) {
    const resetsAtMs = parseKimiMs(usage.resetTime ?? usage.reset_time);
    windows.push(windowEntry("week", totalRemaining, resetsAtMs));
  }
  const limits = Array.isArray(body.limits) ? body.limits : [];
  for (const limit of limits) {
    if (limit === null || typeof limit !== "object") continue;
    const seconds = windowSecondsOf(limit.window);
    const remaining = ratioRemaining(limit.detail && typeof limit.detail === "object" ? limit.detail : limit);
    if (remaining === undefined) continue;
    const kind = seconds === undefined ? "span" : windowKindOf(seconds);
    if (kind === "week" && windows.some((item) => item.kind === "week")) continue;
    const resetsAtMs = parseKimiMs(
      limit.detail?.resetTime ?? limit.detail?.reset_time ?? limit.resetTime ?? limit.reset_time,
    );
    windows.push(windowEntry(kind, remaining, resetsAtMs, seconds));
  }
  if (windows.length === 0) throw new Error("Kimi usage payload has no quota windows");
  const level = body.user && body.user.membership && typeof body.user.membership.level === "string"
    ? body.user.membership.level
    : undefined;
  return level === undefined ? { status: "ok", windows } : { status: "ok", plan: level, windows };
}

async function fetchKimiUsage(accessToken, fetcher) {
  const response = await fetcher(USAGE_URL, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      "User-Agent": "Kimi-Code-CLI",
    },
    signal: AbortSignal.timeout(QUOTA_REQUEST_TIMEOUT_MS),
  });
  const body = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, body, retryAfterMs: parseRetryAfterMs(response.headers) };
}

export async function loadKimi(options = {}) {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const fetcher = options.fetcher ?? overseasFetch;
  const now = typeof options.now === "function" ? options.now() : Date.now();
  const credential = await readKimiCredential(env, home);
  if (credential === undefined) return { status: "signed-out" };
  if (credential.expiresAtMs > 0 && credential.expiresAtMs - now <= TOKEN_SKEW_MS) {
    // Kimi refresh token 会轮换，外部写回会与 CLI 竞争并踢掉登录态，这里只读不刷。
    return { status: "signed-out" };
  }
  const result = await fetchKimiUsage(credential.accessToken, fetcher);
  if (result.status === 401 || result.status === 403) return { status: "signed-out" };
  if (!result.ok) {
    return {
      status: "error",
      message: `Kimi usage HTTP ${result.status}`,
      statusCode: result.status,
      ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}),
    };
  }
  return parseKimiUsage(result.body);
}
