/**
 * Shared pure utilities and output-size guards.
 */

export const MAX_OUTPUT = 64 * 1024;
export const MAX_CONTENT_ITEMS = 256;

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

export function redact(text) {
  return String(text ?? "")
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/[A-Za-z0-9-_]{24,}\.[A-Za-z0-9-_]{10,}\.[A-Za-z0-9-_]{10,}/g, "[redacted-token]")
    .replace(/(api[_-]?key|token|secret|authorization)\s*[:=]\s*\S+/gi, "$1=[redacted]")
    .slice(0, 400);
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
  let start = Math.max(0, buf.length - limit);
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  const tail = buf.subarray(start);
  const keep = limit > mark.length ? tail.subarray(Math.max(0, tail.length - (limit - mark.length))) : tail;
  let cut = 0;
  while (cut < keep.length && (keep[cut] & 0xc0) === 0x80) cut += 1;
  return "…" + keep.subarray(cut).toString("utf8");
}

function itemTextBytes(item) {
  if (typeof item === "string") return Buffer.byteLength(item, "utf8");
  if (!isObject(item)) return 0;
  let total = 0;
  for (const key of ["text", "output", "rawOutput"]) {
    if (typeof item[key] === "string") total += Buffer.byteLength(item[key], "utf8");
  }
  if (item.content !== undefined) total += itemTextBytes(item.content);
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
    const pinned = [];
    const others = [];
    for (let i = 0; i < trimmedItems.length; i += 1) {
      if (isProtectedContentItem(trimmedItems[i])) pinned.push({ i, item: trimmedItems[i] });
      else others.push({ i, item: trimmedItems[i] });
    }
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
