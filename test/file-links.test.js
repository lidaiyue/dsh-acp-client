import assert from "node:assert/strict";
import test from "node:test";

import { createFileLinkNormalizer, fileUriToLocalTarget, normalizeFileLinks } from "../lib/file-links.js";
import { streamTurn } from "../lib/stream.js";
import { AcpTurnRegistry } from "../lib/tool-executor.js";

test("fileUriToLocalTarget converts POSIX, Windows, UNC, encoded, and line-anchored file:// URIs", () => {
  assert.equal(
    fileUriToLocalTarget("file:///Users/lucas/Documents/Projects/Personal/dsh/plugins/dsh-workbuddy/README.zh-CN.md#L125-L128"),
    "/Users/lucas/Documents/Projects/Personal/dsh/plugins/dsh-workbuddy/README.zh-CN.md#L125-L128"
  );
  assert.equal(
    fileUriToLocalTarget("file:///Users/lucas/Documents/Projects/Personal/dsh/plugins/dsh-workbuddy/lib/catalog.js"),
    "/Users/lucas/Documents/Projects/Personal/dsh/plugins/dsh-workbuddy/lib/catalog.js"
  );
  assert.equal(
    fileUriToLocalTarget("file:///Users/lucas/My%20Docs/notes.md#L10"),
    "/Users/lucas/My%20Docs/notes.md#L10"
  );
  assert.equal(
    fileUriToLocalTarget("file:///Users/lucas/文档/测试.md#L10C3-L20C8"),
    "/Users/lucas/文档/测试.md#L10-L20"
  );
  assert.equal(
    fileUriToLocalTarget("file:///Users/lucas/a.js:42:3"),
    "/Users/lucas/a.js:42:3"
  );
  assert.equal(
    fileUriToLocalTarget("file://localhost/Users/lucas/a.js#15"),
    "/Users/lucas/a.js#L15"
  );
  assert.equal(
    fileUriToLocalTarget("file:///C:/Users/lucas/foo.ts#L10-L20"),
    "C:/Users/lucas/foo.ts#L10-L20"
  );
  assert.equal(
    fileUriToLocalTarget("file:///C%3A/Users/lucas/foo.ts"),
    "C:/Users/lucas/foo.ts"
  );
  assert.equal(
    fileUriToLocalTarget("file://server/share/dir/a.txt"),
    "//server/share/dir/a.txt"
  );
  assert.equal(fileUriToLocalTarget("https://example.com/a.md"), undefined);
  assert.equal(fileUriToLocalTarget("file://"), undefined);
  assert.equal(fileUriToLocalTarget("file:///bad%ZZpath"), undefined);
  assert.equal(fileUriToLocalTarget("file:///Users/lucas/a.md?foo=1"), undefined);
});

test("normalizeFileLinks rewrites Markdown file:// links and images while preserving code spans and fences", () => {
  const input = [
    "See [README.zh-CN.md](file:///Users/lucas/README.zh-CN.md#L125-L128) and [`catalog.js`](file:///Users/lucas/lib/catalog.js).",
    "Angle link: [my file](<file:///Users/lucas/My Docs/foo (1).js#L5>)",
    "Balanced parens: [bar.js](file:///Users/lucas/dir(1)/bar.js \"tip\")",
    "Image: ![shot](file:///Users/lucas/shot.png)",
    "External: [site](https://example.com) and inline `[skip](file:///Users/lucas/skip.js)`",
    "```markdown",
    "[fenced](file:///Users/lucas/fenced.js#L1)",
    "```",
    "~~~",
    "[tilde-fenced](file:///Users/lucas/tilde.js)",
    "~~~",
    "After fence: [ok.js](file:///Users/lucas/ok.js#L3)"
  ].join("\n");

  const expected = [
    "See [README.zh-CN.md](/Users/lucas/README.zh-CN.md#L125-L128) and [`catalog.js`](/Users/lucas/lib/catalog.js).",
    "Angle link: [my file](</Users/lucas/My Docs/foo (1).js#L5>)",
    "Balanced parens: [bar.js](/Users/lucas/dir(1)/bar.js \"tip\")",
    "Image: ![shot](/Users/lucas/shot.png)",
    "External: [site](https://example.com) and inline `[skip](file:///Users/lucas/skip.js)`",
    "```markdown",
    "[fenced](file:///Users/lucas/fenced.js#L1)",
    "```",
    "~~~",
    "[tilde-fenced](file:///Users/lucas/tilde.js)",
    "~~~",
    "After fence: [ok.js](/Users/lucas/ok.js#L3)"
  ].join("\n");

  assert.equal(normalizeFileLinks(input), expected);

  // Verify 1-character streaming produces byte-for-byte identical output.
  const norm = createFileLinkNormalizer();
  let streamed = "";
  for (const ch of input) {
    streamed += norm.push(ch);
  }
  streamed += norm.flush();
  assert.equal(streamed, expected);
});

test("streaming normalizer handles backtick right after non-file link paren and incomplete trailing links", () => {
  const input = "Check [a](`code`) then [b](file:///Users/lucas/b.js#L2) and [c](file:///Users/lucas/unclosed";
  const expected = "Check [a](`code`) then [b](/Users/lucas/b.js#L2) and [c](file:///Users/lucas/unclosed";
  const norm = createFileLinkNormalizer();
  let out = "";
  for (const ch of input) out += norm.push(ch);
  out += norm.flush();
  assert.equal(out, expected);
});

test("streamTurn rewrites split file:// links emitted by ACP agents into DSH-native local paths", async () => {
  const chunks = [
    "参考 [README.zh-CN.md](file:",
    "///Users/lucas/dsh-workbuddy/README.zh-CN.md#L125",
    "-L128) 和 [catalog.js](file:///Users/lucas/dsh-workbuddy/lib/catalog.js)"
  ];
  const host = {
    sessionId: "acp-1",
    async prompt(_prompt, _cwd, { onEvent }) {
      for (const text of chunks) onEvent({ type: "text", text });
    }
  };
  const agent = {
    id: "s1",
    session: { id: "s1", header: { cwd: "/Users/lucas/dsh-workbuddy", agentPreset: "agy" } }
  };
  const ctx = {
    agents: { get: () => agent },
    agentPresets: { current: () => "agy" }
  };
  const director = { hostFor: () => host };
  const turnRegistry = new AcpTurnRegistry();

  const deltas = [];
  let blockEndText = "";
  for await (const chunk of streamTurn({
    provider: "agy",
    model: "gemini-3",
    sessionId: "s1",
    messages: [{ role: "user", content: "hi" }]
  }, { ctx, director, turnRegistry })) {
    if (chunk.type === "text-delta") deltas.push(chunk.text);
    if (chunk.type === "block-end" && chunk.block.type === "text") blockEndText = chunk.block.text;
  }

  const expected = "参考 [README.zh-CN.md](/Users/lucas/dsh-workbuddy/README.zh-CN.md#L125-L128) 和 [catalog.js](/Users/lucas/dsh-workbuddy/lib/catalog.js)";
  assert.equal(deltas.join(""), expected);
  assert.equal(blockEndText, expected);
});
