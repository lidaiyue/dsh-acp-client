import assert from "node:assert/strict";
import test from "node:test";
import { LineBuffer } from "../lib/acp.js";

/** Feed `parts` in order and collect the parsed messages. */
function feed(parts, options) {
  const seen = [];
  const overflows = [];
  const buffer = new LineBuffer((message) => seen.push(message), {
    ...options,
    onOverflow: (reason) => overflows.push(reason)
  });
  for (const part of parts) buffer.push(Buffer.from(part));
  return { seen, overflows, buffer };
}

test("ndjson frames split across chunks are reassembled", () => {
  const { seen } = feed(['{"a":', '1}\n{"b"', ':2}\n']);
  assert.deepEqual(seen, [{ a: 1 }, { b: 2 }]);
});

test("a CRLF line ending and a BOM do not break the first frame", () => {
  const { seen } = feed(["\uFEFF", '{"a":1}\r\n', '{"b":2}\n']);
  assert.deepEqual(seen, [{ a: 1 }, { b: 2 }]);
});

test("a frame is parsed before the stream ends without a trailing newline", () => {
  const { seen } = feed(['{"a":1}\n{"b":2}']);
  assert.deepEqual(seen, [{ a: 1 }]);
});

test("LSP Content-Length frames handle chunk boundaries and mixed runs", () => {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } });
  const frame = `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
  const { seen } = feed([frame.slice(0, 10), frame.slice(10, 25), frame.slice(25) + frame]);
  assert.deepEqual(seen, [{ jsonrpc: "2.0", id: 1, result: { ok: true } }, { jsonrpc: "2.0", id: 1, result: { ok: true } }]);
});

test("a frame past the cap is dropped instead of buffered", () => {
  const { seen, overflows } = feed(['{"a":"'], { maxFrameBytes: 32 });
  assert.deepEqual(seen, []);
  assert.deepEqual(overflows, []);
  const rest = feed(['{"a":"', "x".repeat(64)], { maxFrameBytes: 32 });
  assert.equal(rest.overflows.length, 1);
  assert.equal(rest.seen.length, 0);
});

test("a Content-Length larger than the cap is refused before allocating it", () => {
  const { overflows, seen } = feed([`Content-Length: ${999999}\r\n\r\n{}`], { maxFrameBytes: 1024 });
  assert.equal(overflows.length, 1);
  assert.deepEqual(seen, []);
});

test("an unterminated LSP header is refused once it cannot be a header", () => {
  const { overflows } = feed([`Content-Length: 5\r\n${"X".repeat(2048)}`], { maxFrameBytes: 4096 });
  assert.equal(overflows.length, 1);
});

test("a large single frame is parsed without quadratic copying", () => {
  const big = "y".repeat(4 * 1024 * 1024);
  const message = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { text: big } });
  const parts = [];
  const chunk = 64 * 1024;
  for (let at = 0; at < message.length; at += chunk) parts.push(message.slice(at, at + chunk) + (at + chunk >= message.length ? "\n" : ""));
  const started = Date.now();
  const { seen } = feed(parts);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].result.text.length, big.length);
  // A per-chunk Buffer.concat of a 4 MB frame takes far longer than this.
  assert.ok(Date.now() - started < 1500, "framing a 4 MB message took too long");
});
