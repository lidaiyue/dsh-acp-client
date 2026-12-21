import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkTrust, loopbackRequest } from "../src/dsh/routes.js";
import { FrameDecoder, StderrRing } from "../src/protocol/framing.js";
import { answerForm, optionForDecision } from "../src/protocol/permission.js";
import { AcpSessionRuntime } from "../src/protocol/runtime.js";
import { createSessionStore } from "../src/protocol/session-store.js";
import { safeMessage } from "../src/quota/shared.js";
import { proxiedFetch } from "../src/quota/proxy.js";
import { AcpLlmAdapter } from "../src/dsh/adapter.js";
import { AcpUpdater, readNpmRegistry } from "../src/dsh/updater.js";
import { startMirroredSubagent } from "../src/dsh/subagent-mirror.js";
import { BackgroundJobs } from "../src/dsh/background-jobs.js";

function makeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: "",
    writeHead(code, headers = {}) {
      this.statusCode = code;
      this.headers = headers;
    },
    end(payload = "") {
      this.body = String(payload);
    }
  };
}

test("checkTrust fails closed on untrusted null admission and thrown admit, falls back when service uninjected", () => {
  const loopbackReq = {
    method: "GET",
    socket: { remoteAddress: "127.0.0.1" },
    headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "sec-fetch-site": "same-origin" }
  };
  const untrustedReq = {
    method: "GET",
    socket: { remoteAddress: "10.0.0.2" },
    headers: { host: "127.0.0.1:3000", origin: "http://evil.example", "sec-fetch-site": "cross-site" }
  };

  // null admission falls back to loopbackRequest: blocks untrusted, allows loopback
  const r1 = makeRes();
  assert.equal(checkTrust(untrustedReq, r1, { get: () => ({ admit: () => null }) }), false);
  assert.equal(r1.statusCode, 403);
  assert.equal(checkTrust(loopbackReq, makeRes(), { get: () => ({ admit: () => null }) }), true);
  assert.equal(checkTrust(loopbackReq, makeRes(), { get: () => ({ admit: () => ({ rejection: null }) }) }), true);

  // thrown admit() fails closed even on loopback
  const r2 = makeRes();
  assert.equal(checkTrust(loopbackReq, r2, { get: () => ({ admit: () => { throw new Error("boom"); } }) }), false);
  assert.equal(r2.statusCode, 403);

  // uninjected ctx.get("connection") throwing falls back to loopbackRequest
  assert.equal(checkTrust(loopbackReq, makeRes(), { get: () => { throw new Error("not injected"); } }), true);
  const r3 = makeRes();
  assert.equal(checkTrust(untrustedReq, r3, { get: () => { throw new Error("not injected"); } }), false);
  assert.equal(r3.statusCode, 403);

  // DSH 0.3+ live PeerScope already authenticated by webServer passes immediately
  const livePeer = { id: "peer-1", signal: new AbortController().signal };
  assert.equal(checkTrust(untrustedReq, makeRes(), { get: () => { throw new Error("boom"); } }, livePeer), true);
  // Aborted peer is NOT trusted
  const deadAc = new AbortController();
  deadAc.abort();
  const r4 = makeRes();
  assert.equal(checkTrust(untrustedReq, r4, {}, { id: "peer-2", signal: deadAc.signal }), false);
  assert.equal(r4.statusCode, 403);

  assert.equal(loopbackRequest({ method: "GET", headers: { host: "127.0.0.1:3000", "sec-fetch-site": "same-origin" } }), false);
  assert.equal(loopbackRequest({
    method: "GET",
    socket: { remoteAddress: "127.0.0.1", encrypted: false },
    headers: { host: "127.0.0.1", origin: "https://127.0.0.1", "sec-fetch-site": "same-origin" }
  }), false);
});

test("CodeBuddy permission reject sends deny instead of falling back to allow", async () => {
  const rt = new AcpSessionRuntime({ agentId: "codebuddy", command: "node", args: [] });
  const sent = [];
  rt.exited = false;
  rt.writer = {
    writableLength: 0,
    destroyed: false,
    write(line, cb) {
      const msg = JSON.parse(line);
      sent.push(msg);
      if (msg.method === "_codebuddy.ai/resolveInterruption") {
        queueMicrotask(() => {
          const p = rt.pending.get(msg.id);
          if (p) {
            rt.pending.delete(msg.id);
            p.resolve({});
          }
        });
      }
      if (typeof cb === "function") cb(null);
      return true;
    }
  };

  let settledWith;
  rt.permissions.set("p1", {
    view: {
      questionProtocol: "codebuddy",
      sessionId: "s1",
      toolCallId: "tc1",
      options: [{ id: "allow", kind: "allow_once", label: "Allow" }]
    },
    settle(outcome) { settledWith = outcome; },
    finish(outcome) { settledWith = outcome; }
  });

  const res = await rt.resolvePermission({ id: "p1", decision: "reject" });
  assert.equal(res.outcome, "cancelled");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].params.decision, "deny");
  assert.deepEqual(settledWith.outcome, { outcome: "cancelled" });
});

test("permission helpers restrict JSON optionId and harden answerForm", () => {
  const opts = [{ optionId: "allow_1", kind: "allow_once", name: "Allow" }];
  assert.equal(optionForDecision(opts, undefined, '{"q1":"x"}'), undefined);
  assert.equal(optionForDecision(opts, undefined, '{"q1":"x"}', { allowJsonOption: true }), '{"q1":"x"}');

  const missingReq = answerForm({
    fields: [{ name: "req", kind: "text", required: true }]
  }, {});
  assert.equal(missingReq.response.action, "cancel");

  const safeObj = answerForm({
    fields: [{ name: "__proto__", kind: "text" }, { name: "flag", kind: "boolean" }]
  }, JSON.parse('{"__proto__":"nope","flag":"maybe"}'));
  assert.equal(Object.getPrototypeOf(safeObj.response), Object.prototype);
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.getPrototypeOf(safeObj.response.content), Object.prototype);
  assert.equal(safeObj.response.content.flag, undefined);
});

test("framing enforces maxFrameBytes on whitespace, parses Content-Type-first LSP, and preserves UTF-8 in StderrRing", () => {
  let overflowed = false;
  const wsDecoder = new FrameDecoder(() => {}, {
    maxFrameBytes: 32,
    onOverflow: () => { overflowed = true; }
  });
  wsDecoder.push(Buffer.from(" ".repeat(100)));
  assert.equal(overflowed, true);

  const msgs = [];
  const lspDecoder = new FrameDecoder((m) => msgs.push(m));
  const body = JSON.stringify({ jsonrpc: "2.0", method: "ping" });
  const frame = `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
  lspDecoder.push(Buffer.from(frame));
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].method, "ping");

  const ring = new StderrRing();
  const emoji = Buffer.from("🚀", "utf8");
  ring.push(emoji.subarray(0, 2));
  ring.push(emoji.subarray(2));
  assert.equal(ring.snippet(), "🚀");
});

test("safeMessage redacts secrets and proxiedFetch rejects unsafe schemes/bodies", async () => {
  const redacted = safeMessage(new Error("fail https://alice:secret@proxy.local/api?access_token=abc sk-1234567890abcdef eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig"));
  assert.doesNotMatch(redacted, /alice|secret|access_token=abc|sk-1234567890|eyJhbGci/);

  const proxy = new URL("http://127.0.0.1:8080");
  await assert.rejects(() => proxiedFetch("ftp://example.com/a", {}, proxy), /protocol|scheme|unsupported/i);
  await assert.rejects(() => proxiedFetch("https://example.com", { method: "POST", body: new Blob(["x"]) }, proxy), /body|unsupported/i);
});

test("readNpmRegistry rejects cleartext remote http:// registries", () => {
  const prev = process.env.npm_config_registry;
  process.env.npm_config_registry = "http://evil.example.com/npm/";
  try {
    assert.notEqual(readNpmRegistry(), "http://evil.example.com/npm/");
  } finally {
    if (prev === undefined) delete process.env.npm_config_registry;
    else process.env.npm_config_registry = prev;
  }
});

test("updater guards updateSupported on direct applyUpdate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-upd-reg-"));
  try {
    const updater = new AcpUpdater({
      pluginRoot: dir,
      cachePath: join(dir, "cache.json"),
      hooks: {
        hasGitRepo: () => false,
        readPackageJson: () => ({ name: "dsh-acp-client", version: "0.4.6" }),
        which: () => null,
        fetch: async () => ({ ok: false, status: 404 })
      }
    });
    const res = await updater.applyUpdate("claude");
    assert.equal(res.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("aborted session-title request does not cancel an active turn on the same sessionId", async () => {
  let aborted = 0;
  let cleaned = 0;
  const activeTurn = {
    signal: new AbortController().signal,
    abort() { aborted += 1; },
    async cleanup() { cleaned += 1; }
  };
  const turnRegistry = {
    get: () => activeTurn,
    delete() {}
  };
  const adapter = new AcpLlmAdapter({
    director: {},
    turnRegistry,
    config: {}
  });
  const ac = new AbortController();
  ac.abort();
  const chunks = [];
  for await (const chunk of adapter.stream({
    agent: { id: "s-active" },
    purpose: "session-title",
    signal: ac.signal,
    messages: []
  })) {
    chunks.push(chunk);
  }
  assert.equal(aborted, 0);
  assert.equal(cleaned, 0);
  assert.ok(chunks.length > 0);
});

test("session-store preserves entries across rapid sequential writes with lockfile", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-ss-reg-"));
  try {
    const file = join(dir, "sessions.json");
    const s1 = createSessionStore({ path: file });
    const s2 = createSessionStore({ path: file });
    s1.save("d1", "codebuddy", { acpSessionId: "a1", cwd: dir });
    s2.save("d2", "codex", { acpSessionId: "a2", cwd: dir });
    assert.equal(s1.get("d2", "codex").acpSessionId, "a2");
    assert.equal(s2.get("d1", "codebuddy").acpSessionId, "a1");
    assert.equal(JSON.parse(readFileSync(file, "utf8"))["d1::codebuddy"].acpSessionId, "a1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("subagent-mirror serializes concurrent flush() and close() cleanly", async () => {
  let active = 0;
  let maxActive = 0;
  let closed = false;
  const events = [];
  const file = {
    async append(batch) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 15));
      if (closed) throw new Error("appended after close");
      events.push(...batch);
      active -= 1;
    },
    async flush() {},
    async close() {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 10));
      closed = true;
      active -= 1;
    }
  };
  const session = {
    id: "child-1",
    header: { id: "child-1", version: 4, createdAt: 1 },
    events: [],
    append(type, data) {
      const ev = { type, data };
      this.events.push(ev);
      return ev;
    }
  };
  const sessions = {
    create: () => session
  };
  const persistence = {
    create: async () => file
  };
  const mirror = startMirroredSubagent({
    parentSession: { id: "p1", append() {} },
    sessions,
    sessionPersistence: persistence,
    name: "worker",
    label: "worker"
  });
  assert.ok(mirror);
  mirror.endTurn({ text: "hello world" });
  await Promise.all([mirror.flush(), mirror.close()]);
  assert.equal(maxActive, 1);
  assert.equal(closed, true);
  assert.ok(events.length > 0);
});

test("background-jobs rejects symlinked output_file pointing outside allowed roots", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-bg-reg-"));
  try {
    const link = join(dir, "hosts-link");
    symlinkSync("/etc/hosts", link);
    const updates = [];
    const jobs = new BackgroundJobs({
      jobs: {
        start: () => ({
          setLabel() {},
          append(chunk) { updates.push(String(chunk)); },
          finish() {},
          setCancellable() {}
        })
      },
      owner: "s1",
      agentId: "grok",
      pollIntervalMs: 10
    });
    jobs.ingest({
      sessionId: "s1",
      update: {
        sessionUpdate: "_x.ai/task_backgrounded",
        task_id: "t1",
        output_file: link,
        title: "bad"
      }
    }, { rootSessionId: "s1" });
    await new Promise((r) => setTimeout(r, 40));
    jobs.close();
    assert.equal(updates.some((u) => u.includes("localhost") || u.includes("127.0.0.1")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
