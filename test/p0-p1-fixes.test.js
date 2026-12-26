import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AcpSessionRuntime } from "../src/protocol/runtime.js";
import { pickAllowOptionId } from "../src/protocol/permission.js";
import { StderrRing } from "../src/protocol/framing.js";
import { mergeToolContent } from "../src/protocol/schema.js";
import { redact } from "../src/util.js";
import { decisionFromApproval } from "../src/state/turn-helpers.js";
import { bindPresetModelWatch } from "../src/dsh/preset.js";
import { createPrewarmRoute } from "../src/dsh/routes.js";
import { AcpDirector } from "../src/dsh/director.js";
import { AcpUpdater, PLUGIN_TARGET_ID } from "../src/dsh/updater.js";
import { streamTurn } from "../src/dsh/adapter.js";
import { createSnapshotStore } from "../src/quota/index.js";
import { withPathLock } from "../src/quota/shared.js";
import { refreshAccess } from "../src/quota/providers/agy.js";
import { loadCodebuddy } from "../src/quota/providers/codebuddy.js";
import { apply as applyPlugin } from "../src/index.js";

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-acp-p0p1-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function makeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: "",
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(code, headers = {}) {
      this.statusCode = code;
      this.headers = headers;
      this.headersSent = true;
    },
    end(payload = "") {
      this.body = String(payload);
      this.writableEnded = true;
    }
  };
}

test("P0 preset.js: non-ACP deferSelect guards agent.disposed and catches select() throws", async () => {
  let selectCalls = 0;
  const throwingAgent = {
    disposed: false,
    model: {
      current: () => ({ provider: "codebuddy", model: "m1" }),
      select: () => {
        selectCalls += 1;
        throw new Error("stale agent");
      }
    }
  };
  bindPresetModelWatch(throwingAgent, "default", {
    ordinaryPicker: async () => ({ provider: "openai", model: "gpt-4o" })
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(selectCalls, 1);

  let disposedSelectCalls = 0;
  const disposedAgent = {
    disposed: false,
    model: {
      current: () => ({ provider: "codebuddy", model: "m1" }),
      select: () => { disposedSelectCalls += 1; }
    }
  };
  bindPresetModelWatch(disposedAgent, "default", {
    ordinaryPicker: async () => ({ provider: "openai", model: "gpt-4o" })
  });
  disposedAgent.disposed = true;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(disposedSelectCalls, 0);
});

test("P0 index.js: all webServer routes receive webCtx and tools re-injection disposes previous listeners", async () => {
  const routes = new Map();
  let reinjectChecked = false;
  const rootCtx = {
    logger: { info() {}, warn() {}, error() {} },
    emit() {},
    effect(fn) { return fn(); },
    reflect: { provide() {} },
    get(name) {
      if (name === "connection") throw new Error("rootCtx has no connection");
      return undefined;
    },
    inject(deps, cb) {
      if (deps.includes("webServer")) {
        const webCtx = {
          logger: rootCtx.logger,
          effect(fn) { return fn(); },
          get(name) {
            if (name === "connection") {
              return { admit: () => ({ rejection: 401 }) };
            }
            return undefined;
          },
          webServer: {
            register(entry) {
              routes.set(entry.path, entry.handler);
              return () => routes.delete(entry.path);
            }
          }
        };
        cb(webCtx);
      }
      if (deps.includes("agents")) {
        let toolsCb;
        const listeners = [];
        const agentCtx = {
          inject(d, c) {
            if (d.includes("tools")) toolsCb = c;
            return () => {};
          },
          on(ev, fn) {
            const entry = { ev, fn, removed: false };
            listeners.push(entry);
            return () => { entry.removed = true; };
          }
        };
        const fakeAgent = { id: "a1", ctx: agentCtx, session: { header: { agentPreset: "codebuddy" } } };
        let onCreated;
        const child = {
          effect(fn) { return fn(); },
          on(ev, fn) {
            if (ev === "agent/created") onCreated = fn;
            return () => {};
          },
          agents: { list: () => [] }
        };
        cb(child);
        if (onCreated) onCreated({ agent: fakeAgent });
        const tools = { setRoot() {} };
        if (toolsCb) {
          toolsCb({ tools, on: agentCtx.on });
          assert.equal(listeners.filter((l) => !l.removed).length, 4);
          toolsCb({ tools, on: agentCtx.on });
          assert.equal(listeners.filter((l) => !l.removed).length, 4, "re-injection must dispose previous listeners");
          reinjectChecked = true;
        }
      }
    }
  };

  applyPlugin(rootCtx, { reloadGraceMs: 0 });
  assert.equal(reinjectChecked, true);
  const expectedRoutes = [
    ["GET", "/plugins/dsh-acp-client/agents"],
    ["GET", "/plugins/dsh-acp-client/commands"],
    ["POST", "/plugins/dsh-acp-client/prewarm"],
    ["POST", "/plugins/dsh-acp-client/models/refresh"],
    ["GET", "/plugins/dsh-acp-client/live-stats"],
    ["GET", "/plugins/dsh-acp-client/updates"],
    ["POST", "/plugins/dsh-acp-client/updates/check"],
    ["POST", "/plugins/dsh-acp-client/updates/apply"]
  ];
  for (const [method, path] of expectedRoutes) {
    const handler = routes.get(path);
    assert.equal(typeof handler, "function", `missing route ${path}`);
    const res = makeRes();
    await handler({ method, headers: { host: "127.0.0.1:3000" }, socket: { remoteAddress: "127.0.0.1" } }, res);
    // 401 proves the handler used webCtx's connection service, NOT rootCtx (which would return 403 on throw).
    assert.equal(res.statusCode, 401, `route ${path} did not receive webCtx`);
  }
});

test("P0 runtime.js: v2Idle records early idle before turnStarted and falls back to RPC stopReason on grace timeout", async () => {
  await withTempDir(async (dir) => {
    const earlyIdleScript = join(dir, "early-idle.mjs");
    writeFileSync(earlyIdleScript, `
      import readline from "node:readline";
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 2, info: { name: "v2-early" }, capabilities: { session: {} } } });
        } else if (msg.method === "session/new") {
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "early-1" } });
        } else if (msg.method === "session/prompt") {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "early-1", update: { sessionUpdate: "state_update", state: "idle" } } });
          setTimeout(() => {
            send({ jsonrpc: "2.0", id: msg.id, result: { messageId: "u1" } });
          }, 15);
        }
      });
    `);
    const rt1 = new AcpSessionRuntime({ command: process.execPath, args: [earlyIdleScript], idleQuietMs: 5 });
    try {
      const res = await rt1.prompt("hi", dir);
      assert.equal(res.stopReason, "end_turn");
    } finally {
      rt1.dispose();
    }

    const noIdleScript = join(dir, "no-idle.mjs");
    writeFileSync(noIdleScript, `
      import readline from "node:readline";
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 2, info: { name: "v2-no-idle" }, capabilities: { session: {} } } });
        } else if (msg.method === "session/new") {
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "no-idle-1" } });
        } else if (msg.method === "session/prompt") {
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "max_tokens" } });
        }
      });
    `);
    const rt2 = new AcpSessionRuntime({ command: process.execPath, args: [noIdleScript], v2IdleGraceMs: 40 });
    try {
      const res = await rt2.prompt("hi", dir);
      assert.equal(res.stopReason, "max_tokens");
    } finally {
      rt2.dispose();
    }
  });
});

test("P1 permission: allowed-once never silently upgrades to allow-always", async () => {
  const onlyAlways = [{ optionId: "always-1", kind: "allow_always" }, { optionId: "rej-1", kind: "reject_once" }];
  assert.equal(pickAllowOptionId(onlyAlways, { allowAlways: false }), undefined);
  assert.equal(pickAllowOptionId(onlyAlways, { allowAlways: true }), "always-1");

  const decision = await decisionFromApproval(
    { approval: { request: async () => "allowed-once" } },
    { session: { id: "s1" } },
    { title: "Run cmd", options: onlyAlways },
    undefined,
    "bash"
  );
  assert.equal(decision, "reject");
});

test("P1 runtime: cross-cwd openSession/warm fail with busy, terminalOutputOf never falls back to root, permissions capped at 128", async () => {
  await withTempDir(async (dirA) => {
    await withTempDir(async (dirB) => {
      const rt = new AcpSessionRuntime({ command: "node", args: [] });
      rt.cwd = dirA;
      rt.sessionId = "root-1";
      rt.exited = false;
      rt.busy = true;
      await assert.rejects(() => rt.openSession(dirB), (err) => err && err.code === "busy");
      await assert.rejects(() => rt.warm(dirB), (err) => err && err.code === "busy");

      rt.terminals.set("root-1::t1", { output: "root secret" });
      assert.equal(rt.terminalOutputOf("child-1", "t1"), "");
      assert.equal(rt.terminalOutputOf("root-1", "t1"), "root secret");
      rt.dispose();

      const floodScript = join(dirA, "perm-flood.mjs");
      writeFileSync(floodScript, `
        import readline from "node:readline";
        const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
        const rl = readline.createInterface({ input: process.stdin });
        let cancelled = 0;
        let promptId;
        rl.on("line", (line) => {
          const msg = JSON.parse(line);
          if (msg.method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (msg.method === "session/new") {
            send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "flood-1" } });
          } else if (msg.method === "session/prompt") {
            promptId = msg.id;
            for (let i = 1; i <= 135; i += 1) {
              send({ jsonrpc: "2.0", id: 1000 + i, method: "session/request_permission", params: { sessionId: "flood-1", options: [{ optionId: "a", kind: "allow_once" }] } });
            }
            setTimeout(() => {
              send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "flood-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "cancelled=" + cancelled } } } });
              send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
            }, 60);
          } else if (msg.result && msg.result.outcome && msg.result.outcome.outcome === "cancelled") {
            cancelled += 1;
          }
        });
      `);
      const rtFlood = new AcpSessionRuntime({ command: process.execPath, args: [floodScript], permissionTimeoutMs: 5000 });
      const events = [];
      try {
        await rtFlood.prompt("go", dirA, {
          onEvent(ev) {
            events.push(ev);
          }
        });
        const text = events.filter((e) => e.type === "text").map((e) => e.text).join("");
        assert.equal(text, "cancelled=7", "7 overflow permission requests beyond 128 must be immediately cancelled");
      } finally {
        rtFlood.dispose();
      }
    });
  });
});

test("P1 StderrRing.snippet keeps trailing error text while redacting secrets", () => {
  const ring = new StderrRing(redact);
  ring.push("x".repeat(600) + "\n");
  ring.push("FAIL token=sk-1234567890abcdef REAL_END_ERROR\n");
  const out = ring.snippet();
  assert.match(out, /REAL_END_ERROR/);
  assert.doesNotMatch(out, /sk-1234567890abcdef/);
});

test("P1 schema mergeToolContent accepts single-object event.content", () => {
  const target = { content: [] };
  assert.equal(mergeToolContent(target, { content: { type: "content", content: { type: "text", text: "one" } } }), true);
  assert.equal(target.content.length, 1);
  assert.equal(mergeToolContent(target, { contentAppend: true, content: { type: "content", content: { type: "text", text: "two" } } }), true);
  assert.equal(target.content.length, 2);
});

test("P1 routes readJsonBody checks Content-Type before reading body and pauses stream on 413", async () => {
  const route = createPrewarmRoute({}, { director: { prewarm: async () => null }, config: {} });

  let readStarted = false;
  const req415 = {
    method: "POST",
    headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "content-type": "text/plain" },
    socket: { remoteAddress: "127.0.0.1" },
    async *[Symbol.asyncIterator]() {
      readStarted = true;
      yield Buffer.from("{}");
    }
  };
  const res415 = makeRes();
  await route(req415, res415);
  assert.equal(res415.statusCode, 415);
  assert.equal(readStarted, false);

  let destroyed = false;
  let paused = false;
  const req413 = {
    method: "POST",
    headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "content-type": "application/json" },
    socket: { remoteAddress: "127.0.0.1" },
    destroy() { destroyed = true; },
    pause() { paused = true; },
    async *[Symbol.asyncIterator]() {
      yield Buffer.alloc(20 * 1024, "a");
    }
  };
  const res413 = makeRes();
  await route(req413, res413);
  assert.equal(res413.statusCode, 413);
  assert.equal(paused, true);
  assert.equal(destroyed, false);
});

test("P1 director: liveCommands empty cwd only matches exact sessionId, prewarm protects microtask window", () => {
  const director = new AcpDirector({});
  try {
    director.hosts.set("s1::claude", {
      agentId: "claude",
      child: {},
      exited: false,
      disposed: false,
      busy: false,
      cwd: "/repo-a",
      permissions: new Map(),
    elicitations: new Map(),
      elicitations: new Map(),
      availableCommands: [{ name: "help" }],
      isStarting: () => false,
      lastActivityAt: 0
    });
    assert.equal(director.liveCommands("s2", "claude", ""), null);
    assert.deepEqual(director.liveCommands("s1", "claude", ""), [{ name: "help" }]);

    const host = director.hosts.get("s1::claude");
    director.warmPromises.set("s1::claude", { cwd: "/repo-a", promise: Promise.resolve() });
    assert.equal(director._isHostActive("s1::claude", host), true);
  } finally {
    director.dispose();
  }
});

test("P1 updater: SSRF redirect check blocks IPv4-mapped IPv6 and private ranges; single-target fallback is partial", async () => {
  await withTempDir(async (dir) => {
    const origFetch = globalThis.fetch;
    try {
      for (const target of [
        "https://localhost./x",
        "https://[::ffff:127.0.0.1]/x",
        "https://[::ffff:7f00:1]/x",
        "https://169.254.169.254/latest",
        "https://10.0.0.5/x",
        "https://192.168.1.1/x",
        "https://[fc00::1]/x",
        "https://[fe80::1]/x",
        "https://0.0.0.0/x"
      ]) {
        let fetchCalls = 0;
        globalThis.fetch = async () => {
          fetchCalls += 1;
          return {
            status: 302,
            ok: false,
            headers: { get: (k) => (k.toLowerCase() === "location" ? target : null) },
            body: { cancel() {} }
          };
        };
        const updater = new AcpUpdater({
          config: {},
          pluginRoot: dir,
          cachePath: join(dir, "cache.json"),
          hooks: {
            exec: async () => ({ status: 1, stdout: "", stderr: "" }),
            fetch: globalThis.fetch
          }
        });
        const report = await updater.getReport({ force: true, targetId: PLUGIN_TARGET_ID });
        assert.equal(report.partial, true);
        assert.equal(report.items.length, 1);
        assert.equal(fetchCalls, 2, `redirect target ${target} must be blocked without following (npm + github fallback)`);
        assert.match(report.items[0].error || "", /disallowed redirect to private or loopback host/i);
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

test("P1 adapter agentOf prefers options.sessionId over currentInitiator", async () => {
  const seen = [];
  const host = {
    agentId: "codebuddy",
    busy: false,
    sessionId: "acp-1",
    async openSession() {},
    async setModel() {},
    async prompt() {
      return { stopReason: "end_turn" };
    }
  };
  const agentA = { id: "a", session: { id: "a", header: { agentPreset: "codebuddy", cwd: process.cwd() }, append() {} } };
  const agentB = { id: "b", session: { id: "b", header: { agentPreset: "codebuddy", cwd: process.cwd() }, append() {} } };
  const ctx = {
    agents: {
      get: (sid) => (sid === "a" ? agentA : undefined),
      currentInitiator: () => agentB
    }
  };
  for await (const _ of streamTurn(
    { provider: "codebuddy", sessionId: "a", messages: [{ role: "user", content: "hi" }] },
    { director: { hostFor: (sid) => { seen.push(sid); return host; } }, ctx }
  )) {
    // drain
  }
  assert.equal(seen[0], "a");
});

test("P1 quota: queued forced refresh re-checks effectiveCooldownUntil after inflight finishes", async () => {
  let calls = 0;
  let releaseFirst;
  const store = createSnapshotStore(
    async () => {
      calls += 1;
      if (calls === 1) {
        await new Promise((resolve) => { releaseFirst = resolve; });
        return { status: "error", message: "HTTP 429", statusCode: 429, retryAfterMs: 60_000 };
      }
      return { status: "ok", windows: [] };
    },
    () => 1_000_000
  );
  const p1 = store.snapshot("claude", undefined, false);
  const p2 = store.snapshot("claude", undefined, true);
  await Promise.resolve();
  releaseFirst();
  await Promise.all([p1, p2]);
  assert.equal(calls, 1, "queued forced refresh must respect cooldown set by completed inflight request");
});

test("review fixes: withPathLock rejection does not emit unhandledRejection", async () => {
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  try {
    await assert.rejects(
      () => withPathLock("lock-test-file", async () => { throw new Error("boom"); }),
      /boom/
    );
    const val = await withPathLock("lock-test-file", async () => "ok");
    assert.equal(val, "ok");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(unhandled.length, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("review fixes: agy refreshAccess uses injected now() clock", async () => {
  const fixedNow = 1_700_000_000_000;
  const next = await refreshAccess(
    { accessToken: "old", refreshToken: "rt" },
    async () => ({
      ok: true,
      status: 200,
      json: async () => ({ access_token: "new-tok", expires_in: 3600 })
    }),
    { ANTIGRAVITY_OAUTH_CLIENT_SECRET: "secret" },
    () => fixedNow
  );
  assert.equal(next.expiresAtMs, fixedNow + 3600 * 1000);
});

test("review fixes: director prewarm skips updating lastActivityAt after eviction", async () => {
  const director = new AcpDirector({});
  let postSetAt = 0;
  const host = {
    agentId: "claude",
    child: null,
    exited: false,
    disposed: false,
    busy: false,
    cwd: "",
    prewarmCwd: "",
    lastActivityAt: 0,
    permissions: new Map(),
    elicitations: new Map(),
    isStarting: () => false,
    async warm() {
      postSetAt = host.lastActivityAt;
      await new Promise((r) => setTimeout(r, 15));
      director.hosts.delete("s2::claude");
      return { sessionId: "y" };
    }
  };
  director.hosts.set("s2::claude", host);
  const res = await director.prewarm("s2", "claude", "/repo");
  assert.equal(res, null);
  assert.equal(host.lastActivityAt, postSetAt);
});

test("review fixes: codebuddy loadCodebuddy treats HTTP 200 refresh payload errors as transient", async () => {
  await withTempDir(async (dir) => {
    const authFile = join(dir, "workbuddy-desktop.info");
    writeFileSync(authFile, JSON.stringify({
      auth: {
        accessToken: "tok",
        refreshToken: "rt",
        domain: "www.codebuddy.cn",
        expiresAt: Date.now() + 3600_000
      }
    }), "utf8");
    const prevAuth = process.env.CODEBUDDY_AUTH_FILE;
    const prevFetch = globalThis.fetch;
    process.env.CODEBUDDY_AUTH_FILE = authFile;
    try {
      globalThis.fetch = async (url) => {
        if (String(url).includes("/token/refresh")) {
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({ code: 50001, msg: "gateway glitch", data: {} })
          };
        }
        return {
          ok: false,
          status: 401,
          headers: new Headers(),
          json: async () => ({ code: 401, msg: "unauthorized" })
        };
      };
      await assert.rejects(() => loadCodebuddy(), /WorkBuddy token refresh failed \(HTTP 200, code 50001\)/);

      globalThis.fetch = async (url) => {
        if (String(url).includes("/token/refresh")) {
          return {
            ok: false,
            status: 401,
            headers: new Headers(),
            json: async () => ({ code: 401, msg: "revoked" })
          };
        }
        return {
          ok: false,
          status: 401,
          headers: new Headers(),
          json: async () => ({ code: 401, msg: "unauthorized" })
        };
      };
      assert.deepEqual(await loadCodebuddy(), { status: "signed-out" });
    } finally {
      globalThis.fetch = prevFetch;
      if (prevAuth === undefined) delete process.env.CODEBUDDY_AUTH_FILE;
      else process.env.CODEBUDDY_AUTH_FILE = prevAuth;
    }
  });
});

test("review fixes: ACP v2 waits for rootOpenTools beyond v2IdleGraceMs when RPC stopReason arrives early", async () => {
  const rt = new AcpSessionRuntime({
    agentId: "codebuddy",
    command: "node",
    args: [],
    v2IdleGraceMs: 30,
    idleQuietMs: 0,
    idleToolGraceMs: 120,
    idleToolFallbackMs: 250
  });
  const cwd = process.cwd();
  rt.generation = 2;
  rt.sessionId = "s1";
  rt.cwd = cwd;
  rt.child = {};
  rt.exited = false;
  rt.writer = {
    writableLength: 0,
    destroyed: false,
    write(line, cb) {
      const msg = JSON.parse(line);
      if (msg.method === "session/prompt") {
        // Emit open root tool, then immediately return RPC stopReason before tool completes.
        queueMicrotask(() => {
          rt._updateHandler?.({
            sessionId: "s1",
            update: { sessionUpdate: "tool_call", toolCallId: "t1", status: "in_progress", title: "run" }
          });
          const p = rt.pending.get(msg.id);
          if (p) {
            rt.pending.delete(msg.id);
            p.resolve({ stopReason: "end_turn" });
          }
          // Complete tool after v2IdleGraceMs (30ms) has passed, well before idleToolGraceMs (120ms).
          setTimeout(() => {
            rt._updateHandler?.({
              sessionId: "s1",
              update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" }
            });
          }, 70);
        });
      }
      if (typeof cb === "function") cb(null);
      return true;
    }
  };
  const startedAt = Date.now();
  const res = await rt.prompt("hi", cwd, { onEvent: () => {} });
  const elapsed = Date.now() - startedAt;
  assert.equal(res.stopReason, "end_turn");
  assert.ok(elapsed >= 60, `expected turn to wait for open tool past v2IdleGraceMs, got ${elapsed}ms`);
});
