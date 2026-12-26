/**
 * Incremental JSON-RPC frame splitter (NDJSON & LSP Content-Length) and bounded stderr ring.
 */

import { StringDecoder } from "node:string_decoder";

export const MAX_FRAME_BYTES = 64 * 1024 * 1024;
const STDERR_MAX = 8 * 1024;
const STDERR_LINES = 40;
const MAX_HEADER_BYTES = 1024;
const CRLF_CRLF = Buffer.from("\r\n\r\n");
const LF_LF = Buffer.from("\n\n");
const CONTENT_LENGTH_RE = /(?:^|\r?\n)Content-Length:\s*(\d+)/i;

function findHeaderEnd(buf) {
  const crlf = buf.indexOf(CRLF_CRLF);
  const lf = buf.indexOf(LF_LF);
  if (crlf === -1 && lf === -1) return -1;
  if (crlf === -1) return lf + 2;
  if (lf === -1) return crlf + 4;
  return crlf < lf ? crlf + 4 : lf + 2;
}

export class FrameDecoder {
  constructor(onMessage, options = {}) {
    this.chunks = [];
    this.length = 0;
    this.scanned = 0;
    this.scanChunkIdx = 0;
    this.scanChunkBase = 0;
    this.mode = "unknown";
    this.onMessage = onMessage;
    this.maxFrameBytes = options.maxFrameBytes ?? MAX_FRAME_BYTES;
    this.onOverflow = typeof options.onOverflow === "function" ? options.onOverflow : undefined;
    this.onError = typeof options.onError === "function" ? options.onError : undefined;
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.chunks.push(buf);
    this.length += buf.length;
    this.#consume();
  }

  #byteAt(index) {
    let offset = index;
    for (const chunk of this.chunks) {
      if (offset < chunk.length) return chunk[offset];
      offset -= chunk.length;
    }
    return -1;
  }

  #take(n) {
    if (n <= 0) return Buffer.alloc(0);
    if (this.chunks.length === 1) return this.chunks[0].subarray(0, n);
    const out = Buffer.allocUnsafe(n);
    let filled = 0;
    for (const chunk of this.chunks) {
      if (filled >= n) break;
      const part = chunk.subarray(0, Math.min(chunk.length, n - filled));
      part.copy(out, filled);
      filled += part.length;
    }
    return out;
  }

  #drop(n) {
    let left = n;
    while (left > 0 && this.chunks.length > 0) {
      const head = this.chunks[0];
      if (head.length <= left) {
        left -= head.length;
        this.chunks.shift();
      } else {
        this.chunks[0] = head.subarray(left);
        left = 0;
      }
    }
    this.length = Math.max(0, this.length - n);
    this.scanned = Math.max(0, this.scanned - n);
    this.scanChunkIdx = 0;
    this.scanChunkBase = 0;
  }

  #indexOf(byteVal, from = 0) {
    let idx = 0;
    let base = 0;
    if (from >= this.scanChunkBase && this.scanChunkIdx < this.chunks.length) {
      idx = this.scanChunkIdx;
      base = this.scanChunkBase;
    }
    for (; idx < this.chunks.length; idx++) {
      const chunk = this.chunks[idx];
      if (base + chunk.length > from) {
        const at = chunk.indexOf(byteVal, Math.max(0, from - base));
        if (at !== -1) {
          this.scanChunkIdx = idx;
          this.scanChunkBase = base;
          return base + at;
        }
      }
      base += chunk.length;
    }
    this.scanChunkIdx = Math.max(0, this.chunks.length - 1);
    this.scanChunkBase = Math.max(0, base - (this.chunks.length > 0 ? this.chunks[this.chunks.length - 1].length : 0));
    return -1;
  }

  #overflow(message) {
    this.chunks = [];
    this.length = 0;
    this.scanned = 0;
    this.scanChunkIdx = 0;
    this.scanChunkBase = 0;
    this.mode = "unknown";
    if (this.onOverflow) this.onOverflow(message);
  }

  #dispatch(raw) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    try {
      this.onMessage(parsed);
    } catch (err) {
      if (this.onError) {
        try { this.onError(err); } catch {}
      }
    }
  }

  #stripLeadingWhitespace() {
    while (this.length > 0) {
      if (this.length >= 3) {
        const b0 = this.#byteAt(0);
        if (b0 === 0xef && this.#byteAt(1) === 0xbb && this.#byteAt(2) === 0xbf) {
          this.#drop(3);
          continue;
        }
      }
      const b = this.#byteAt(0);
      if (b === 0x20 || b === 0x09 || b === 0x0d || b === 0x0a) {
        let count = 1;
        while (count < this.length) {
          const next = this.#byteAt(count);
          if (next === 0x20 || next === 0x09 || next === 0x0d || next === 0x0a) count += 1;
          else break;
        }
        if (count > this.maxFrameBytes) {
          this.#overflow("frame too large");
          return false;
        }
        this.#drop(count);
        continue;
      }
      break;
    }
    return true;
  }

  #consume() {
    if (this.mode === "unknown") {
      if (!this.#stripLeadingWhitespace()) return;
      if (this.length === 0) return;
      const first = this.#byteAt(0);
      if (first === 0xef && this.length < 3) return;
      if (first === 0x7b) {
        this.mode = "ndjson";
      } else {
        const peek = this.#take(Math.min(this.length, MAX_HEADER_BYTES));
        const headerEnd = findHeaderEnd(peek);
        const headerText = (headerEnd !== -1 ? peek.subarray(0, headerEnd) : peek).toString("utf8");
        if (CONTENT_LENGTH_RE.test(headerText)) {
          this.mode = "lsp";
        } else if (headerEnd !== -1 || this.length >= MAX_HEADER_BYTES) {
          this.mode = "ndjson";
        } else if (peek.indexOf(0x0a) !== -1) {
          const completeLines = headerText.split("\n").slice(0, -1).map((line) => line.replace(/\r$/, ""));
          const allHeaderLines = completeLines.length > 0 && completeLines.every((line) => /^[A-Za-z0-9-]+:/.test(line));
          if (!allHeaderLines) this.mode = "ndjson";
          else return;
        } else {
          return;
        }
      }
    }
    if (this.mode === "ndjson") this.#consumeNdjson();
    else this.#consumeLsp();
  }

  #consumeNdjson() {
    while (this.length > 0) {
      const nl = this.#indexOf(0x0a, this.scanned);
      if (nl === -1) {
        this.scanned = this.length;
        if (this.length > this.maxFrameBytes) this.#overflow("frame too large");
        return;
      }
      if (nl > this.maxFrameBytes) {
        this.#overflow("frame too large");
        return;
      }
      const line = this.#take(nl).toString("utf8").replace(/\r$/, "").trim();
      this.#drop(nl + 1);
      if (line !== "") this.#dispatch(line);
    }
  }

  #consumeLsp() {
    while (this.length > 0) {
      const headerBuf = this.#take(Math.min(this.length, MAX_HEADER_BYTES));
      const headerEnd = findHeaderEnd(headerBuf);
      if (headerEnd === -1) {
        if (this.length > MAX_HEADER_BYTES) this.#overflow("unterminated header");
        return;
      }
      const header = headerBuf.subarray(0, headerEnd).toString("utf8");
      const match = CONTENT_LENGTH_RE.exec(header);
      if (match === null) {
        this.#drop(headerEnd);
        continue;
      }
      const length = Number(match[1]);
      if (!Number.isSafeInteger(length) || length < 0 || length > this.maxFrameBytes) {
        this.#overflow("frame too large");
        return;
      }
      const total = headerEnd + length;
      if (this.length < total) return;
      const body = this.#take(total).subarray(headerEnd).toString("utf8");
      this.#drop(total);
      this.#dispatch(body);
    }
  }
}

export class StderrRing {
  constructor(redactFn = (s) => s) {
    this.chunks = [];
    this.size = 0;
    this.decoder = new StringDecoder("utf8");
    this.redactFn = redactFn;
  }

  push(chunk) {
    const text = Buffer.isBuffer(chunk) ? this.decoder.write(chunk) : String(chunk);
    if (text.length === 0) return;
    const bounded = text.length > STDERR_MAX ? text.slice(-STDERR_MAX) : text;
    this.chunks.push(bounded);
    this.size += bounded.length;
    while (this.size > STDERR_MAX && this.chunks.length > 1) {
      this.size -= this.chunks[0].length;
      this.chunks.shift();
    }
    if (this.size > STDERR_MAX && this.chunks.length === 1) {
      this.chunks[0] = this.chunks[0].slice(-STDERR_MAX);
      this.size = this.chunks[0].length;
    }
  }

  snippet() {
    const raw = this.chunks.join("");
    const bounded = raw.length > STDERR_MAX ? raw.slice(-STDERR_MAX) : raw;
    const lines = bounded.split(/\r?\n/).filter((line) => line.trim() !== "");
    return this.redactFn(lines.slice(-STDERR_LINES).join("\n"), { fromEnd: true });
  }
}
