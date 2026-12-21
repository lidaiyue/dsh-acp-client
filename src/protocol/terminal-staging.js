/**
 * Terminal output decoder (T3 Code runtimeModel.ts) and pre-response update staging
 * queue (Zed session_updates.rs).
 */

import { isObject, trimmed } from "../util.js";

// ── T3-style Base64 terminal output decoder with cross-chunk UTF-8 stitching ──

const MAX_TERMINAL_OUTPUT_BYTES = 256 * 1024;
const TERMINAL_TRIM_BYTES = 64 * 1024;
const MAX_TERMINAL_FRAME_BYTES = 16 * 1024 * 1024;

function isBase64Code(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 47;
}

function decodeBase64Frame(encoded) {
  if (typeof encoded !== "string") return undefined;
  if (encoded.length === 0) return Buffer.alloc(0);
  if (encoded.length > Math.ceil(MAX_TERMINAL_FRAME_BYTES / 3) * 4) return undefined;
  const padding = encoded.endsWith("==") ? 2 : (encoded.endsWith("=") ? 1 : 0);
  const dataLen = encoded.length - padding;
  if (
    encoded.length % 4 === 1
    || (padding > 0 && encoded.length % 4 !== 0)
    || (padding === 1 && dataLen % 4 !== 3)
    || (padding === 2 && dataLen % 4 !== 2)
  ) {
    return undefined;
  }
  for (let i = 0; i < dataLen; i += 1) {
    if (!isBase64Code(encoded.charCodeAt(i))) return undefined;
  }
  const buf = Buffer.from(encoded, "base64");
  return buf.byteLength <= MAX_TERMINAL_FRAME_BYTES ? buf : undefined;
}

export function trailingIncompleteUtf8Start(bytes) {
  if (!bytes || bytes.length === 0) return 0;
  let leadIdx = bytes.length - 1;
  while (leadIdx >= 0 && (bytes[leadIdx] & 0xc0) === 0x80) leadIdx -= 1;
  if (leadIdx < 0) return bytes.length;
  const lead = bytes[leadIdx];
  const expected = lead >= 0xc2 && lead <= 0xdf ? 2
    : lead >= 0xe0 && lead <= 0xef ? 3
      : lead >= 0xf0 && lead <= 0xf4 ? 4
        : 1;
  return bytes.length - leadIdx < expected ? leadIdx : bytes.length;
}

function decodeTerminalChunk(pending, encoded) {
  const frame = decodeBase64Frame(encoded);
  if (frame === undefined) return undefined;
  const bytes = pending && pending.length > 0 ? Buffer.concat([Buffer.from(pending), frame]) : frame;
  const completeEnd = trailingIncompleteUtf8Start(bytes);
  const text = bytes.subarray(0, completeEnd).toString("utf8");
  return completeEnd === bytes.length
    ? { text }
    : { text, pendingBytes: Uint8Array.from(bytes.subarray(completeEnd)) };
}

function appendBoundedOutput(output, outputBytes, text) {
  const combined = output + text;
  const combinedBytes = outputBytes + Buffer.byteLength(text, "utf8");
  const excess = combinedBytes - MAX_TERMINAL_OUTPUT_BYTES;
  if (excess <= 0) return { output: combined, outputBytes: combinedBytes };
  let start = 0;
  let dropped = 0;
  while (start < combined.length && dropped < excess + TERMINAL_TRIM_BYTES) {
    const cp = combined.codePointAt(start);
    dropped += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    start += cp < 0x10000 ? 1 : 2;
  }
  return { output: combined.slice(start), outputBytes: Math.max(0, combinedBytes - dropped) };
}

export function applyTerminalUpdate(previous, update) {
  const cur = previous || { output: "", outputBytes: 0 };
  if (!isObject(update)) return cur;

  if (update.sessionUpdate === "terminal_output_chunk") {
    const decoded = decodeTerminalChunk(cur.pendingBytes, update.data);
    if (!decoded) return cur;
    const next = { ...cur, ...appendBoundedOutput(cur.output, cur.outputBytes, decoded.text) };
    if (decoded.pendingBytes) next.pendingBytes = decoded.pendingBytes;
    else delete next.pendingBytes;
    return next;
  }

  let next = { ...cur };
  if (update.command === null) delete next.command;
  else if (typeof update.command === "string") next.command = update.command;

  if (update.cwd === null) delete next.cwd;
  else if (typeof update.cwd === "string") next.cwd = update.cwd;

  if (update.output !== undefined) {
    const decoded = update.output === null
      ? { text: "" }
      : (isObject(update.output) && typeof update.output.data === "string"
        ? decodeTerminalChunk(undefined, update.output.data)
        : (typeof update.output === "string" ? { text: update.output } : undefined));
    if (decoded) {
      next = { ...next, ...appendBoundedOutput("", 0, decoded.text) };
      if (decoded.pendingBytes) next.pendingBytes = decoded.pendingBytes;
      else delete next.pendingBytes;
    }
  }

  if (update.exitStatus === null) {
    delete next.exitStatus;
  } else if (update.exitStatus !== undefined) {
    const tail = next.pendingBytes ? Buffer.from(next.pendingBytes).toString("utf8") : "";
    delete next.pendingBytes;
    if (tail) next = { ...next, ...appendBoundedOutput(next.output, next.outputBytes, tail) };
    next.exitStatus = update.exitStatus;
  }
  return next;
}

// ── Zed-style PendingSessionUpdates pre-response staging queue ───────────────

const MAX_PENDING_SESSION_UPDATES = 1024;
const MAX_PENDING_SESSION_UPDATE_BYTES = 16 * 1024 * 1024;

/**
 * Stages `session/update` notifications that arrive BEFORE `session/new` or
 * `session/resume` resolves its `sessionId` (Zed `PendingSessionUpdates`).
 * Once the root `sessionId` is known, `take()` drains both the root session's
 * updates and any subagents announced inside that prefix, in arrival order.
 */
export class PendingSessionUpdates {
  constructor({ maxCount = MAX_PENDING_SESSION_UPDATES, maxBytes = MAX_PENDING_SESSION_UPDATE_BYTES } = {}) {
    this.maxCount = maxCount;
    this.maxBytes = maxBytes;
    this.generation = 0;
    this.creations = new Map();
    this.updates = [];
    this.encodedBytes = 0;
  }

  begin(requestId) {
    this.generation += 1;
    this.creations.set(requestId, { generation: this.generation, overflowed: false });
  }

  hasPending() {
    return this.creations.size > 0;
  }

  /**
   * Returns `true` if the notification was staged or dropped during overflow;
   * `false` if no creation is pending (caller should dispatch immediately).
   */
  stage(params, approxBytes = 0) {
    if (this.creations.size === 0) return false;
    for (const c of this.creations.values()) {
      if (c.overflowed) return true;
    }
    const size = Number.isFinite(approxBytes) && approxBytes > 0
      ? approxBytes
      : Buffer.byteLength(JSON.stringify(params || {}), "utf8");
    if (this.updates.length >= this.maxCount || size > this.maxBytes - this.encodedBytes) {
      for (const c of this.creations.values()) c.overflowed = true;
      this.updates = [];
      this.encodedBytes = 0;
      return true;
    }
    this.encodedBytes += size;
    this.updates.push({ generation: this.generation, size, params });
    return true;
  }

  take(requestId, sessionId) {
    const creation = this.creations.get(requestId);
    this.creations.delete(requestId);
    if (!creation || creation.overflowed) {
      this.#prune();
      return [];
    }
    const rootSid = trimmed(sessionId);
    if (rootSid === "") {
      this.#prune();
      return [];
    }
    const candidates = [];
    const remaining = [];
    for (const item of this.updates) {
      if (item.generation >= creation.generation) candidates.push(item);
      else remaining.push(item);
    }
    const knownSessions = new Set([rootSid]);
    let added = true;
    while (added) {
      added = false;
      for (const item of candidates) {
        const sid = trimmed(item.params && item.params.sessionId);
        if (sid !== "" && !knownSessions.has(sid)) continue;
        const upd = item.params && isObject(item.params.update) ? item.params.update : item.params;
        if (upd && upd.sessionUpdate === "subagent_update") {
          const childSid = trimmed(upd.sessionId) || trimmed(upd.id);
          if (childSid !== "" && !knownSessions.has(childSid)) {
            knownSessions.add(childSid);
            added = true;
          }
        }
      }
    }
    const matched = [];
    for (const item of candidates) {
      const sid = trimmed(item.params && item.params.sessionId);
      if (sid === "" || knownSessions.has(sid)) matched.push(item.params);
      else remaining.push(item);
    }
    this.updates = remaining;
    this.#prune();
    return matched;
  }

  finish(requestId) {
    this.creations.delete(requestId);
    this.#prune();
  }

  clear() {
    this.creations.clear();
    this.updates = [];
    this.encodedBytes = 0;
  }

  #prune() {
    let oldest = Infinity;
    for (const c of this.creations.values()) {
      if (!c.overflowed && c.generation < oldest) oldest = c.generation;
    }
    if (oldest === Infinity) {
      this.updates = [];
      this.encodedBytes = 0;
      return;
    }
    let bytes = 0;
    this.updates = this.updates.filter((item) => {
      const keep = item.generation >= oldest;
      if (keep) bytes += item.size;
      return keep;
    });
    this.encodedBytes = bytes;
  }
}
