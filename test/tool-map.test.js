import assert from "node:assert/strict";
import test from "node:test";

import {
  extractOfficialDiffs,
  isToolReady,
  mapToolCall,
  mapToolResult,
  normalizeTodos
} from "../lib/tool-map.js";

test("mapToolCall maps bash/execute tools with command and non-empty description", () => {
  const mapped = mapToolCall({
    toolCallId: "c-bash",
    name: "run_command",
    kind: "execute",
    title: "Run unit tests",
    rawInput: { command: "npm test", cwd: "/repo" }
  });
  assert.equal(mapped.id, "c-bash");
  assert.equal(mapped.name, "bash");
  assert.deepEqual(JSON.parse(mapped.arguments), {
    command: "npm test",
    description: "Run unit tests",
    workdir: "/repo"
  });
});

test("mapToolCall maps read, write, edit, grep, glob, web_search, web_fetch, and todo_write", () => {
  assert.deepEqual(
    mapToolCall({ toolCallId: "1", name: "read_file", rawInput: { path: "/repo/a.js", start_line: 10, limit: 20 } }),
    { id: "1", name: "read", arguments: JSON.stringify({ file_path: "/repo/a.js", offset: 10, limit: 20 }) }
  );
  assert.deepEqual(
    mapToolCall({ toolCallId: "2", name: "write_to_file", rawInput: { filePath: "/repo/b.js", content: "hi" } }),
    { id: "2", name: "write", arguments: JSON.stringify({ file_path: "/repo/b.js", content: "hi" }) }
  );
  assert.deepEqual(
    mapToolCall({ toolCallId: "3", kind: "edit", locations: [{ path: "/repo/c.js" }], rawInput: { old_str: "a", new_str: "b" } }),
    { id: "3", name: "edit", arguments: JSON.stringify({ file_path: "/repo/c.js", old_string: "a", new_string: "b" }) }
  );
  assert.deepEqual(
    mapToolCall({ toolCallId: "4", name: "grep_search", rawInput: { pattern: "foo", path: "src", glob: "*.js" } }),
    { id: "4", name: "grep", arguments: JSON.stringify({ pattern: "foo", path: "src", include: "*.js" }) }
  );
  assert.deepEqual(
    mapToolCall({ toolCallId: "5", name: "find_by_name", rawInput: { pattern: "**/*.ts", path: "src" } }),
    { id: "5", name: "glob", arguments: JSON.stringify({ pattern: "**/*.ts", path: "src" }) }
  );
  assert.deepEqual(
    mapToolCall({ toolCallId: "6", name: "WebSearch", rawInput: { query: "DSH ACP" } }),
    { id: "6", name: "web_search", arguments: JSON.stringify({ queries: ["DSH ACP"] }) }
  );
  assert.deepEqual(
    mapToolCall({ toolCallId: "7", kind: "fetch", rawInput: { url: "https://example.com" } }),
    { id: "7", name: "web_fetch", arguments: JSON.stringify({ url: "https://example.com" }) }
  );
  assert.deepEqual(
    mapToolCall({ toolCallId: "8", name: "update_plan", rawInput: { entries: [{ content: "step 1", status: "done" }] } }),
    { id: "8", name: "todo_write", arguments: JSON.stringify({ todos: [{ content: "step 1", status: "completed" }] }) }
  );
});

test("mapToolCall preserves custom MCP tool names and rawInput", () => {
  const mapped = mapToolCall({
    toolCallId: "c-mcp",
    name: "mcp__github__list_issues",
    rawInput: { repo: "dsh", state: "open" }
  });
  assert.equal(mapped.name, "mcp__github__list_issues");
  assert.deepEqual(JSON.parse(mapped.arguments), { repo: "dsh", state: "open" });
});

test("extractOfficialDiffs handles ACP v1 and v2 diff items", () => {
  const diffs = extractOfficialDiffs([
    { type: "diff", path: "/repo/a.js", oldText: "old", newText: "new" },
    { type: "diff", changes: [{ path: "/repo/b.js", oldText: null, newText: "created" }] }
  ]);
  assert.deepEqual(diffs, [
    { path: "/repo/a.js", oldText: "old", newText: "new" },
    { path: "/repo/b.js", oldText: null, newText: "created" }
  ]);
});

test("mapToolResult produces official meta.diffs, failed errors, and interrupted errors", () => {
  const ok = mapToolResult({
    status: "completed",
    content: [{ type: "diff", path: "/repo/a.js", oldText: "a", newText: "b" }]
  }, { id: "c1", name: "edit", arguments: "{}" });
  assert.equal(ok.isError, false);
  assert.deepEqual(ok.meta, {
    path: "/repo/a.js",
    diffs: [{ path: "/repo/a.js", oldText: "a", newText: "b" }]
  });

  const failed = mapToolResult({ status: "failed", rawOutput: "exit 1" });
  assert.equal(failed.isError, true);
  assert.equal(failed.error.info.code, "TOOL_FAILED");
  assert.equal(failed.content[0].text, "exit 1");

  const cancelled = mapToolResult({ status: "cancelled" });
  assert.equal(cancelled.isError, true);
  assert.equal(cancelled.error.info.code, "interrupted");
});

test("isToolReady waits for meaningful details unless terminal", () => {
  assert.equal(isToolReady({ title: "tool", status: "in_progress" }), false);
  assert.equal(isToolReady({ title: "tool", status: "completed" }), true);
  assert.equal(isToolReady({ title: "Read package.json", status: "in_progress" }), true);
  assert.equal(isToolReady({ title: "execute", rawInput: { command: "ls" }, status: "in_progress" }), true);
});

test("normalizeTodos maps ACP plan statuses onto official todo_write vocabulary", () => {
  assert.deepEqual(normalizeTodos([
    { content: "a", status: "pending" },
    { content: "b", status: "running" },
    { content: "c", status: "done", priority: "high" }
  ]), [
    { content: "a", status: "pending" },
    { content: "b", status: "in_progress" },
    { content: "c", status: "completed", priority: "high" }
  ]);
});
