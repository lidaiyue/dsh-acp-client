import { homedir } from "node:os";
import { join } from "node:path";

export const REFRESH_SKEW_MS = 60 * 1000;
export const QUOTA_REQUEST_TIMEOUT_MS = 8_000;

const pathLocks = new Map();

export function withPathLock(filePath, fn) {
  const key = String(filePath);
  const prev = pathLocks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const tail = next.then(() => {}, () => {}).finally(() => {
    if (pathLocks.get(key) === tail) pathLocks.delete(key);
  });
  pathLocks.set(key, tail);
  return next;
}

export function expandHome(value, home = homedir()) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (trimmed === "") return "";
  if (trimmed === "~") return home;
  return trimmed.startsWith("~/") || trimmed.startsWith("~\\")
    ? join(home, trimmed.slice(2))
    : trimmed;
}

export function refreshError(message, kind) {
  const error = new Error(message);
  error.kind = kind;
  return error;
}

export function clampPercent(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

export function parseFiniteNumber(value, { stripPercent = false } = {}) {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string") return undefined;
  let trimmed = value.trim();
  if (stripPercent && trimmed.endsWith("%")) trimmed = trimmed.slice(0, -1).trim();
  if (trimmed === "") return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function windowEntry(kind, remainingPercent, resetsAtMs, seconds, group) {
  const entry = { kind, remainingPercent, resetsAtMs };
  if (typeof seconds === "number" && Number.isFinite(seconds)) entry.seconds = seconds;
  if (typeof group === "string" && group !== "") entry.group = group;
  return entry;
}

export function parseRetryAfterMs(headers, now = Date.now()) {
  if (!headers) return undefined;
  const raw = typeof headers.get === "function"
    ? headers.get("retry-after")
    : headers["retry-after"] ?? headers["Retry-After"];
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  const trimmed = raw.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : undefined;
  }
  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs)) return undefined;
  const diff = targetMs - now;
  return diff > 0 ? diff : undefined;
}

export function safeMessage(error) {
  let text = error && error.message ? String(error.message) : String(error);
  const code = error && error.cause && typeof error.cause.code === "string" ? error.cause.code : undefined;
  if (code !== undefined && !text.includes(code)) text += ` (${code})`;
  const home = homedir();
  if (home.length > 1) text = text.split(home).join("~");
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^@/\s]+@/gi, "$1[redacted]@")
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/Basic\s+\S+/gi, "Basic [redacted]")
    .replace(/([?&](?:key|token|access_token|api_key|refresh_token|client_secret|secret|password|auth)=)[^&\s#]+/gi, "$1[redacted]")
    .replace(/\b((?:refresh_token|client_secret|secret|password|auth)=)[^&\s#]+/gi, "$1[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, "[redacted-jwt]")
    .replace(/\b(?:sk|xai)-[A-Za-z0-9_-]{8,}|\bghp_[A-Za-z0-9_-]{8,}|\bya29\.[A-Za-z0-9_.-]{8,}|\b1\/\/[A-Za-z0-9_.-]{8,}/g, "[redacted-key]")
    .replace(/[0-9a-f]{16,}\.\w{8,}/gi, "[redacted-key]")
    .slice(0, 200);
}

export function parseMs(value) {
  if (typeof value !== "string" || value === "") return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

export function parseExpiresAt(value) {
  if (typeof value !== "string" || value === "") return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

const LOCAL_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3})\d*)?$/;

export function parseInstant(value, options = {}) {
  const allowSeconds = options.allowSeconds !== false;
  const utc = options.utc === true;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    if (value > 1e12) return value;
    return allowSeconds ? value * 1000 : undefined;
  }
  if (typeof value === "string" && value !== "") {
    const trimmed = value.trim();
    const match = LOCAL_TIMESTAMP_RE.exec(trimmed);
    if (match !== null) {
      const year = Number(match[1]);
      const month = Number(match[2]) - 1;
      const day = Number(match[3]);
      const hour = Number(match[4]);
      const minute = Number(match[5]);
      const second = Number(match[6]);
      const frac = match[7] !== undefined ? Number(match[7].padEnd(3, "0")) : 0;
      const ms = utc
        ? Date.UTC(year, month, day, hour, minute, second, frac)
        : new Date(year, month, day, hour, minute, second, frac).getTime();
      return Number.isFinite(ms) ? ms : undefined;
    }
    if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) return num > 1e12 ? num : (allowSeconds ? num * 1000 : undefined);
      return undefined;
    }
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}
