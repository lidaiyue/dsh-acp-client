/**
 * Incremental JSON-RPC frame splitter (NDJSON & LSP Content-Length) and bounded stderr ring.
 */

export const MAX_FRAME_BYTES = 64 * 1024 * 1024;
const STDERR_MAX = 8 * 1024;
const STDERR_LINES = 40;
const CRLF_CRLF = Buffer.from("\r\n\r\n");
const LF_LF = Buffer.from("\n\n");

export class FrameDecoder {
  constructor(onMessage, options = {}) {
    this.chunks = [];
    this.length = 0;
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
  }

  #indexOf(byteVal, from = 0) {
    let base = 0;
    for (const chunk of this.chunks) {
      if (base + chunk.length > from) {
        const at = chunk.indexOf(byteVal, Math.max(0, from - base));
        if (at !== -1) return base + at;
      }
      base += chunk.length;
    }
    return -1;
  }

  #overflow(message) {
    this.chunks = [];
    this.length = 0;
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

  #consume() {
    if (this.mode === "unknown") {
      const start = this.#take(Math.min(this.length, 64)).toString("utf8").replace(/^\uFEFF/, "");
      const lead = start.replace(/^[\s\r\n]+/, "");
      if (lead.length === 0) return;
      if (/^Content-Length:/i.test(lead)) this.mode = "lsp";
      else if (lead.startsWith("{")) this.mode = "ndjson";
      else if (this.length > 128) this.mode = "ndjson";
      else return;
    }
    if (this.mode === "ndjson") this.#consumeNdjson();
    else this.#consumeLsp();
  }

  #consumeNdjson() {
    while (this.length > 0) {
      const nl = this.#indexOf(0x0a);
      if (nl === -1) {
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
      const headerBuf = this.#take(Math.min(this.length, 1024));
      const crlf = headerBuf.indexOf(CRLF_CRLF);
      const lf = crlf === -1 ? headerBuf.indexOf(LF_LF) : -1;
      const headerEnd = crlf !== -1 ? crlf + 4 : lf !== -1 ? lf + 2 : -1;
      if (headerEnd === -1) {
        if (this.length > 1024) this.#overflow("unterminated header");
        return;
      }
      const header = headerBuf.subarray(0, headerEnd).toString("utf8");
      const match = /Content-Length:\s*(\d+)/i.exec(header);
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
    this.redactFn = redactFn;
  }

  push(chunk) {
    const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    this.chunks.push(text);
    this.size += text.length;
    while (this.size > STDERR_MAX && this.chunks.length > 1) {
      this.size -= this.chunks[0].length;
      this.chunks.shift();
    }
  }

  snippet() {
    const lines = this.chunks.join("").split(/\r?\n/).filter((line) => line.trim() !== "");
    return this.redactFn(lines.slice(-STDERR_LINES).join("\n"));
  }
}
