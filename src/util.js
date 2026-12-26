/**
 * Shared pure utilities and output-size guards.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const MAX_OUTPUT = 64 * 1024;
const MAX_CONTENT_ITEMS = 256;
const MAX_PINNED_ITEMS = 32;

export function readJsonObjectSync(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export async function writeJsonAtomic(file, obj) {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const payload = JSON.stringify(obj, null, 2) + "\n";
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(tmp, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(tmp, file);
  } catch {
    try { await unlink(tmp); } catch {}
  }
}

export function isObject(value) {
  return value !== undefined && value !== null && typeof value === "object" && !Array.isArray(value);
}

export function str(value) {
  return typeof value === "string" ? value : "";
}

export function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

export function isBlank(value) {
  return typeof value !== "string" || value.trim() === "";
}

export function serviceOf(ctx, key) {
  if (!ctx || typeof ctx !== "object") return undefined;
  if (typeof ctx.get === "function") {
    try {
      const got = ctx.get(key);
      if (got !== undefined) return got;
    } catch {}
  }
  try {
    return ctx[key];
  } catch {
    return undefined;
  }
}

export function textOf(content) {
  if (content === undefined || content === null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(textOf).filter(Boolean).join("");
  if (typeof content === "object") {
    if (typeof content.text === "string") return content.text;
    if (content.content !== undefined) return textOf(content.content);
  }
  return "";
}

export function deferred() {
  const box = { settled: false };
  box.promise = new Promise((resolve, reject) => {
    box.resolve = (value) => {
      if (box.settled) return;
      box.settled = true;
      resolve(value);
    };
    box.reject = (err) => {
      if (box.settled) return;
      box.settled = true;
      reject(err);
    };
  });
  return box;
}

export function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === "function") timer.unref();
  });
}

export function isAbs(path) {
  return typeof path === "string" && (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path));
}

export function redact(text, options) {
  const maxLen = options && typeof options.maxLength === "number" && Number.isFinite(options.maxLength) && options.maxLength >= 0
    ? Math.floor(options.maxLength)
    : 400;
  const fromEnd = Boolean(options && options.fromEnd);
  const cleaned = String(text ?? "")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^@/\s]+@/gi, "$1[redacted]@")
    .replace(/\b(Bearer|Basic)\s+[^\s"',;]+/gi, "$1 [redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted-token]")
    .replace(/[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "[redacted-token]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{8,}|ya29\.[A-Za-z0-9._-]{8,}|1\/\/[A-Za-z0-9_-]+|ghp_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]+)/g, "[redacted-key]")
    .replace(/\b[0-9a-f]{20,}\.[A-Za-z0-9_-]{10,}/gi, "[redacted-key]")
    .replace(/([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|key|token|secret|password|auth)=)[^&#\s"']+/gi, "$1[redacted]")
    .replace(/("(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|token|secret|password|authorization)"\s*:\s*)"(?:\\.|[^"\\])*"/gi, '$1"[redacted]"')
    .replace(/("?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|token|secret|password|authorization)"?\s*[:=]\s*)(?!Bearer \[redacted\]|Basic \[redacted\]|"\[redacted\]"|\[redacted\])(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&,;}]+)/gi, "$1[redacted]")
    .replace(/\b(auth=)[^\s&#"';]+/gi, "$1[redacted]");
  if (cleaned.length <= maxLen) return cleaned;
  return fromEnd ? cleaned.slice(-maxLen) : cleaned.slice(0, maxLen);
}

/**
 * Keep the last `max` bytes of `text`, respecting UTF-8 code-point boundaries.
 */
export function tailText(text, max = MAX_OUTPUT) {
  const value = text === undefined || text === null ? "" : String(text);
  const limit = typeof max === "number" && Number.isFinite(max) && max >= 0 ? Math.floor(max) : MAX_OUTPUT;
  if (limit === 0) return "";
  const buf = Buffer.from(value, "utf8");
  if (buf.length <= limit) return value;
  const mark = Buffer.from("…", "utf8");
  if (limit < mark.length) return "";
  if (limit === mark.length) return "…";
  const keepMax = limit - mark.length;
  let start = Math.max(0, buf.length - keepMax);
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  return "…" + buf.subarray(start).toString("utf8");
}

function itemTextBytes(item) {
  if (typeof item === "string") return Buffer.byteLength(item, "utf8");
  if (Array.isArray(item)) {
    let total = 0;
    for (const child of item) total += itemTextBytes(child);
    return total;
  }
  if (!isObject(item)) return 0;
  let total = 0;
  for (const key of ["text", "output", "rawOutput", "oldText", "newText", "old_text", "new_text", "path"]) {
    if (typeof item[key] === "string") total += Buffer.byteLength(item[key], "utf8");
  }
  if (item.content !== undefined) total += itemTextBytes(item.content);
  if (Array.isArray(item.changes)) total += itemTextBytes(item.changes);
  return total;
}

function isProtectedContentItem(item) {
  if (!isObject(item)) return false;
  if (item.type === "session" || item.type === "diff") return true;
  return typeof item.path === "string"
    && (item.oldText !== undefined || item.newText !== undefined || item.old_text !== undefined || item.new_text !== undefined);
}

export function tailOutput(value, max = MAX_OUTPUT) {
  if (typeof value === "string") return tailText(value, max);
  if (Array.isArray(value)) {
    const limit = typeof max === "number" && Number.isFinite(max) && max >= 0 ? Math.floor(max) : MAX_OUTPUT;
    const trimmedItems = value.map((item) => tailOutput(item, limit));
    const pinnedRaw = [];
    const others = [];
    for (let i = 0; i < trimmedItems.length; i += 1) {
      if (isProtectedContentItem(trimmedItems[i])) pinnedRaw.push({ i, item: trimmedItems[i] });
      else others.push({ i, item: trimmedItems[i] });
    }
    const pinned = [];
    let pinnedBytes = 0;
    for (let idx = pinnedRaw.length - 1; idx >= 0; idx -= 1) {
      if (pinned.length >= MAX_PINNED_ITEMS) break;
      const entry = pinnedRaw[idx];
      const size = itemTextBytes(entry.item);
      if (pinned.length > 0 && pinnedBytes + size > limit) break;
      pinnedBytes += size;
      pinned.push(entry);
    }
    pinned.reverse();
    const kept = [];
    let bytes = 0;
    const maxOthers = Math.max(1, MAX_CONTENT_ITEMS - pinned.length);
    for (let idx = others.length - 1; idx >= 0; idx -= 1) {
      if (kept.length >= maxOthers) break;
      const entry = others[idx];
      const size = itemTextBytes(entry.item);
      if (kept.length > 0 && bytes + size > limit) break;
      bytes += size;
      kept.push(entry);
    }
    kept.reverse();
    return [...pinned, ...kept].sort((a, b) => a.i - b.i).map((e) => e.item);
  }
  if (isObject(value)) {
    const next = { ...value };
    for (const key of ["text", "output", "rawOutput"]) {
      if (typeof next[key] === "string") next[key] = tailText(next[key], max);
    }
    if (next.content !== undefined) next.content = tailOutput(next.content, max);
    return next;
  }
  return value;
}
