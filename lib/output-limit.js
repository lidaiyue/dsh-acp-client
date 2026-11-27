/**
 * Keep the tail of long tool output, matching OpenIDEA's generic timeline
 * cap (`MAX_OUTPUT = 64 KiB`), not the native shim.
 */
export const MAX_OUTPUT = 64 * 1024;
export const MAX_CONTENT_ITEMS = 256;

function itemTextBytes(item) {
  if (typeof item === "string") return Buffer.byteLength(item, "utf8");
  if (!item || typeof item !== "object") return 0;
  let total = 0;
  for (const key of ["text", "output", "rawOutput"]) {
    if (typeof item[key] === "string") total += Buffer.byteLength(item[key], "utf8");
  }
  if (item.content !== undefined) total += itemTextBytes(item.content);
  return total;
}

function isDiffContentItem(item) {
  if (!item || typeof item !== "object") return false;
  return item.type === "diff"
    || (typeof item.path === "string" && (item.oldText !== undefined || item.newText !== undefined || item.old_text !== undefined || item.new_text !== undefined));
}

function capContentArray(items, max) {
  const limit = typeof max === "number" && Number.isFinite(max) && max >= 0 ? Math.floor(max) : MAX_OUTPUT;
  const trimmed = items.map((item) => tailOutput(item, limit));
  const diffs = [];
  const others = [];
  for (let i = 0; i < trimmed.length; i += 1) {
    if (isDiffContentItem(trimmed[i])) diffs.push({ i, item: trimmed[i] });
    else others.push({ i, item: trimmed[i] });
  }
  const kept = [];
  let bytes = 0;
  const maxOthers = Math.max(1, MAX_CONTENT_ITEMS - diffs.length);
  for (let idx = others.length - 1; idx >= 0; idx -= 1) {
    if (kept.length >= maxOthers) break;
    const entry = others[idx];
    const size = itemTextBytes(entry.item);
    if (kept.length > 0 && bytes + size > limit) break;
    bytes += size;
    kept.push(entry);
  }
  kept.reverse();
  const merged = [...diffs, ...kept].sort((a, b) => a.i - b.i);
  return merged.map((entry) => entry.item);
}

/**
 * Return the last `max` bytes of `text`, cutting on a UTF-8 code-point
 * boundary. Non-strings are stringified; short values are unchanged.
 * @param {unknown} text
 * @param {number} [max]
 * @returns {string}
 */
export function tailText(text, max = MAX_OUTPUT) {
  const value = text === undefined || text === null ? "" : String(text);
  const limit = typeof max === "number" && Number.isFinite(max) && max >= 0 ? Math.floor(max) : MAX_OUTPUT;
  if (limit === 0) return "";
  const buf = Buffer.from(value, "utf8");
  if (buf.length <= limit) return value;
  // Leave room for the leading ellipsis when possible.
  const mark = Buffer.from("…", "utf8");
  const budget = Math.max(0, limit);
  let start = buf.length - budget;
  if (start < 0) start = 0;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  const tail = buf.subarray(start);
  const keep = budget > mark.length ? tail.subarray(Math.max(0, tail.length - (budget - mark.length))) : tail;
  let cut = 0;
  while (cut < keep.length && (keep[cut] & 0xc0) === 0x80) cut += 1;
  return "…" + keep.subarray(cut).toString("utf8");
}

/**
 * Truncate a value that may be a string, a content item, or an array of
 * content items. Objects are left in place except for string fields that
 * hold tool output (`text`, `output`).
 * @param {unknown} value
 * @param {number} [max]
 * @returns {unknown}
 */
export function tailOutput(value, max = MAX_OUTPUT) {
  if (typeof value === "string") return tailText(value, max);
  if (Array.isArray(value)) return capContentArray(value, max);
  if (value && typeof value === "object") {
    const next = { ...value };
    for (const key of ["text", "output", "rawOutput"]) {
      if (typeof next[key] === "string") next[key] = tailText(next[key], max);
    }
    if (next.content !== undefined) next.content = tailOutput(next.content, max);
    return next;
  }
  return value;
}
