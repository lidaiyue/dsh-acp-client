import assert from "node:assert/strict";
import test from "node:test";
import { MAX_CONTENT_ITEMS, MAX_OUTPUT, tailText, tailOutput } from "../lib/output-limit.js";

test("MAX_OUTPUT is 64 KiB", () => {
  assert.equal(MAX_OUTPUT, 64 * 1024);
});

test("tailText keeps short strings and prefixes a long tail with an ellipsis", () => {
  assert.equal(tailText("hello"), "hello");
  const long = "a".repeat(MAX_OUTPUT + 50);
  const clipped = tailText(long);
  assert.equal(clipped.startsWith("…"), true);
  assert.ok(Buffer.byteLength(clipped, "utf8") <= MAX_OUTPUT);
  assert.equal(clipped.endsWith("a".repeat(20)), true);
});

test("tailText cuts on a UTF-8 boundary", () => {
  const text = "é".repeat(20);
  const clipped = tailText(text, 8);
  assert.equal(clipped.startsWith("…"), true);
  assert.doesNotThrow(() => Buffer.from(clipped, "utf8"));
  assert.ok(Buffer.byteLength(clipped, "utf8") <= 8);
});

test("tailOutput walks strings and content arrays", () => {
  const long = "b".repeat(MAX_OUTPUT + 10);
  assert.equal(tailOutput(long).startsWith("…"), true);
  const clipped = tailOutput([{ type: "text", text: long }, { type: "diff", path: "a.ts" }]);
  assert.equal(clipped[0].text.startsWith("…"), true);
  assert.equal(clipped[1].path, "a.ts");
});

test("tailOutput caps total array bytes and item count while preserving diffs", () => {
  const many = [
    { type: "diff", path: "keep.ts", oldText: "a", newText: "b" },
    ...Array.from({ length: MAX_CONTENT_ITEMS + 100 }, (_, i) => ({
      type: "text",
      text: `chunk-${i}-${"x".repeat(400)}`
    }))
  ];
  const capped = tailOutput(many, 4096);
  assert.equal(capped[0].type, "diff");
  assert.equal(capped[0].path, "keep.ts");
  assert.ok(capped.length <= MAX_CONTENT_ITEMS);
  const totalBytes = capped.slice(1).reduce((sum, item) => sum + Buffer.byteLength(item.text, "utf8"), 0);
  assert.ok(totalBytes <= 4096);
  assert.match(capped.at(-1).text, /chunk-355/);
});
