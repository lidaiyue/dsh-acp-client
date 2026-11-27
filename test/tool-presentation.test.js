import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import {
  FENCE_LANG,
  formatToolFence,
  latestToolsFromText,
  parseToolFences,
  snapshotOf,
  toolTitles,
  truncateDetail,
  planSnapshot,
  noticeSnapshot,
  diffsFromContent,
  outputFromEntry,
  FENCE_LANGS
} from "../lib/tool-presentation.js";
import {
  answerPermission,
  pendingPermissionIds,
  resetPermissionBridge,
  waitForPermissionAnswer
} from "../lib/permission-bridge.js";
import { handlePermissionRoute, isSameOrigin } from "../lib/permission-route.js";

test("the same toolCallId rebuilds to one card and keeps the latest status", () => {
  const first = formatToolFence(snapshotOf({
    toolCallId: "t1",
    title: "WebSearch",
    status: "in_progress",
    seq: 1
  }));
  const second = formatToolFence(snapshotOf({
    toolCallId: "t1",
    title: "WebSearch：「今日A股」",
    status: "completed",
    seq: 2
  }));
  const other = formatToolFence(snapshotOf({
    toolCallId: "t2",
    title: "Edit a.ts",
    status: "failed",
    seq: 1
  }));
  const text = first + "assistant text\n" + second + other;
  const snapshots = parseToolFences(text);
  assert.equal(snapshots.length, 3);
  const cards = latestToolsFromText(text);
  assert.equal(cards.length, 2);
  assert.deepEqual(toolTitles(cards), [
    "WebSearch：「今日A股」（已完成）",
    "Edit a.ts（失败）"
  ]);
  assert.equal(cards[0].status, "completed");
  assert.equal(text.includes("```" + FENCE_LANG), true);
});

test("a cancelled snapshot rebuilds as 已取消, not a stuck in-progress card", () => {
  const text = formatToolFence(snapshotOf({
    toolCallId: "held",
    title: "WebSearch",
    status: "in_progress",
    seq: 1
  })) + formatToolFence(snapshotOf({
    toolCallId: "held",
    title: "WebSearch",
    status: "cancelled",
    seq: 2
  }));
  const cards = latestToolsFromText(text);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].status, "cancelled");
  assert.deepEqual(toolTitles(cards), ["WebSearch（已取消）"]);
});

test("restrained diff summaries stay on the snapshot and permission options are kept", () => {
  const snapshot = snapshotOf({
    toolCallId: "edit1",
    title: "Edit a.ts",
    status: "in_progress",
    seq: 3,
    content: [{ type: "diff", path: "src/a.ts" }],
    permission: {
      id: "req-1",
      title: "Allow edit?",
      description: "Agent wants to edit a.ts",
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "allow-always", name: "Always", kind: "allow_always" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" }
      ]
    }
  });
  assert.equal(snapshot.summary, "含差异：src/a.ts");
  assert.equal(snapshot.permission.options.length, 3);
  assert.equal(snapshot.permission.options[1].optionId, "allow-always");
  const cards = latestToolsFromText(formatToolFence(snapshot));
  assert.equal(cards[0].permission.id, "req-1");
});

test("a second wait on the same permission id observes the first answer", async () => {
  const first = waitForPermissionAnswer({ id: "req-shared" });
  const second = waitForPermissionAnswer({ id: "req-shared" });
  assert.deepEqual(pendingPermissionIds(), ["req-shared"]);
  assert.equal(answerPermission("req-shared", { optionId: "allow-once" }).ok, true);
  assert.deepEqual(await first, { optionId: "allow-once" });
  assert.deepEqual(await second, { optionId: "allow-once" });
  assert.deepEqual(pendingPermissionIds(), []);
});

test("the permission bridge returns the chosen optionId and ignores late answers", async () => {
  const pending = waitForPermissionAnswer({ id: "req-9", toolCallId: "t1" });
  assert.deepEqual(pendingPermissionIds(), ["req-9"]);
  const first = answerPermission("req-9", { optionId: "allow-always", decision: "allow-always" });
  assert.equal(first.ok, true);
  assert.deepEqual(await pending, { optionId: "allow-always", decision: "allow-always" });
  assert.deepEqual(pendingPermissionIds(), []);
  assert.deepEqual(answerPermission("req-9", { optionId: "allow-once" }), { ok: false, reason: "missing" });
});

test("the permission route accepts a same-origin optionId post", async () => {
  const pending = waitForPermissionAnswer({ id: "req-route" });
  const http = mockHttp({
    method: "POST",
    headers: { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787" },
    body: JSON.stringify({ id: "req-route", optionId: "allow-once" })
  });
  const handled = handlePermissionRoute(http.req, http.res);
  http.flush();
  await handled;
  const payload = await http.result;
  assert.equal(payload.status, 200);
  assert.deepEqual(payload.body, { ok: true });
  assert.deepEqual(await pending, { optionId: "allow-once" });
});

test("the permission route rejects a cross-origin post without settling the waiter", async () => {
  const pending = waitForPermissionAnswer({ id: "req-csrf" });
  const http = mockHttp({
    method: "POST",
    headers: { host: "127.0.0.1:8787", origin: "http://evil.example" },
    body: JSON.stringify({ id: "req-csrf", optionId: "allow-once" })
  });
  const handled = handlePermissionRoute(http.req, http.res);
  http.flush();
  await handled;
  const payload = await http.result;
  assert.equal(payload.status, 403);
  assert.deepEqual(pendingPermissionIds(), ["req-csrf"]);
  assert.equal(isSameOrigin(http.req), false);
  answerPermission("req-csrf", { decision: "cancelled" });
  assert.deepEqual(await pending, { decision: "cancelled" });
});

function mockHttp({ method, headers, body }) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = headers;
  let resolve;
  const result = new Promise((r) => { resolve = r; });
  const res = {
    status: 0,
    headers: undefined,
    writeHead(status, hdrs) {
      this.status = status;
      this.headers = hdrs;
    },
    end(payload) {
      resolve({ status: this.status, body: JSON.parse(String(payload)) });
    }
  };
  return {
    req,
    res,
    result,
    flush() {
      queueMicrotask(() => {
        if (body) req.emit("data", Buffer.from(String(body)));
        req.emit("end");
      });
    }
  };
}

test("truncateDetail keeps the command prefix and the path tail", () => {
  const full = "ls -la /Users/dev/Documents/Projects/Personal/dsh/plugins";
  const clipped = truncateDetail(full, 48);
  assert.ok(clipped.startsWith("ls -la"));
  assert.ok(clipped.includes("…"));
  assert.ok(clipped.endsWith("dsh/plugins") || clipped.endsWith("/plugins") || /plugins$/.test(clipped));
  assert.equal(clipped.includes("Documents/Projects/Personal") && clipped.endsWith("Personal…"), false);
  assert.ok(clipped.length <= 48);
  assert.equal(truncateDetail("short", 48), "short");
});

test("snapshot titles for long shell paths keep the trailing directory", () => {
  const snapshot = snapshotOf({
    toolCallId: "t-path",
    name: "Bash",
    kind: "execute",
    status: "completed",
    seq: 2,
    rawInput: { command: "find /Users/dev/Documents/Projects/Personal/dsh/plugins -name package.json" }
  });
  assert.equal(snapshot.title.startsWith("Bash：「find "), true);
  assert.ok(snapshot.title.includes("…"));
  assert.ok(/plugins|package\.json/.test(snapshot.title));
  assert.equal(/Personal…」$/.test(snapshot.title), false);
});

test("diffsFromContent includes a unified preview and line counts", () => {
  const diffs = diffsFromContent([{ type: "diff", path: "src/a.ts", oldText: "a\nb", newText: "a\nc" }]);
  assert.equal(diffs[0].added, 1);
  assert.equal(diffs[0].removed, 1);
  assert.match(diffs[0].preview, /--- src\/a\.ts/);
  assert.match(diffs[0].preview, /\+ c/);
});

test("plan and notice snapshots use process-summary style titles", () => {
  const plan = planSnapshot({
    entries: [
      { content: "one", status: "completed" },
      { content: "two", status: "completed" }
    ]
  }, { planId: "p1" });
  assert.equal(plan.type, "plan");
  assert.equal(plan.title, "完成了 2 步计划");
  const live = planSnapshot({ entries: [{ content: "one", status: "in_progress" }] }, { planId: "p1" });
  assert.equal(live.title, "正在执行 1 步计划");
  const notice = noticeSnapshot({ type: "compaction", status: "completed" });
  assert.equal(notice.type, "compaction");
  assert.equal(notice.title, "已压缩上下文");
  assert.equal(notice.id, "compaction");
  assert.equal(FENCE_LANGS.plan, "dsh-acp-plan");
});

test("outputFromEntry keeps a 64KiB tail", () => {
  const long = "z".repeat(70 * 1024);
  const text = outputFromEntry({ rawOutput: long });
  assert.equal(text.startsWith("…"), true);
  assert.ok(Buffer.byteLength(text, "utf8") <= 64 * 1024);
});

test("a backtick in the payload does not close the fence early", () => {
  const snapshot = { type: "tool", toolCallId: "t1", text: "x ``` y" };
  const fence = formatToolFence(snapshot);
  const parsed = parseToolFences(fence);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].toolCallId, "t1");
  // The escape is only on the wire; the parsed value is the original text.
  assert.equal(parsed[0].text, "x ``` y");
});

test("the permission route refuses a cross-site label even without an Origin", async () => {
  const http = mockHttp({
    method: "POST",
    headers: { host: "127.0.0.1:8787", "sec-fetch-site": "cross-site", "content-type": "application/json" },
    body: JSON.stringify({ id: "req-site", optionId: "allow-once" })
  });
  const handled = handlePermissionRoute(http.req, http.res);
  http.flush();
  await handled;
  const payload = await http.result;
  assert.equal(payload.status, 403);
  assert.equal(payload.body.reason, "origin");
});

test("the permission route refuses a body a cross-site form could send", async () => {
  const http = mockHttp({
    method: "POST",
    headers: { host: "127.0.0.1:8787", "content-type": "text/plain;charset=UTF-8" },
    body: JSON.stringify({ id: "req-plain", optionId: "allow-once" })
  });
  const handled = handlePermissionRoute(http.req, http.res);
  http.flush();
  await handled;
  const payload = await http.result;
  assert.equal(payload.status, 415);
  assert.equal(payload.body.reason, "media-type");
});
