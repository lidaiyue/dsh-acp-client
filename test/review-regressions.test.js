import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { apply } from "../src/index.js";
import { redact, tailText } from "../src/util.js";
import { FrameDecoder } from "../src/protocol/framing.js";
import { createUpdateNormalizer, negotiateInitialize } from "../src/protocol/dialect.js";
import { AcpSessionRuntime } from "../src/protocol/runtime.js";
import { createSessionStore } from "../src/protocol/session-store.js";
import { TurnMachine, drainTurnStep } from "../src/state/turn-machine.js";
import { SubagentRouter } from "../src/state/subagent-router.js";
import { TurnRegistry, createAcpToolRegistry } from "../src/dsh/tool-executor.js";
import { AcpDirector } from "../src/dsh/director.js";
import { upstreamFailureNotice } from "../src/dsh/prompt.js";
import { createFileLinkNormalizer } from "../src/dsh/file-links.js";
import { createCommandsRoute, checkTrust, loopbackRequest } from "../src/dsh/routes.js";
import { AcpCommandStore } from "../src/dsh/commands.js";
import { BackgroundJobs } from "../src/dsh/background-jobs.js";
import { AcpUpdater } from "../src/dsh/updater.js";
import { settleUsage } from "../src/dsh/usage.js";
import { startMirroredSubagent } from "../src/dsh/subagent-mirror.js";
import { safeMessage, parseInstant } from "../src/quota/shared.js";
import { loadClaude } from "../src/quota/providers/claude.js";
import { loadGrok } from "../src/quota/providers/grok.js";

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

test("P0: DSH 0.3 per-tool timeout does not deadlock or tear down live turn", async () => {
  const turnAc = new AbortController();
  const toolAc = new AbortController();
  let cleanupCalled = 0;
  let abortCalled = 0;

  const fakeTurn = {
    signal: turnAc.signal,
    settled: false,
    endError: null,
    hasPendingOutput: () => false,
    async awaitTool(_callId, sig) {
      return await new Promise((resolve) => {
        if (sig.aborted) { resolve({ status: "cancelled" }); return; }
        sig.addEventListener("abort", () => resolve({ status: "cancelled" }), { once: true });
      });
    },
    abort() { abortCalled += 1; },
    async cleanup() { cleanupCalled += 1; }
  };

  const turnRegistry = new TurnRegistry();
  turnRegistry.set("s1", fakeTurn);
  const agent = { id: "s1", ctx: {} };
  const failedOutcomes = new WeakMap();
  const registry = createAcpToolRegistry({
    agent,
    turnRegistry,
    agentPresets: () => ({ get: () => "claude" }),
    config: {},
    failedOutcomes
  });

  const def = registry.get("bash");
  setTimeout(() => toolAc.abort(new Error("tool timeout")), 10);

  const token = {};
  await assert.rejects(
    () => def.execute({ command: "sleep 10" }, { agent, callId: "c1", signal: toolAc.signal, token }),
    /cancelled|failed/i
  );

  assert.equal(cleanupCalled, 0, "per-tool timeout must not call turn.cleanup()");
  assert.equal(abortCalled, 0, "per-tool timeout must not abort whole turn");
  assert.equal(turnRegistry.get("s1"), fakeTurn, "turn must remain registered");
  assert.equal(failedOutcomes.has(token), true, "exact failure outcome recorded");
});

test("P0: TurnMachine syncs rootAcpSessionId after host respawn so root events stay on root", async () => {
  const router = new SubagentRouter();
  const host = {
    agentId: "claude",
    command: "claude",
    sessionId: "sess-1",
    prompt(_input, _cwd, hooks) {
      // Simulate #ensureSession respawning into sess-2
      host.sessionId = "sess-2";
      hooks.onEvent({ type: "text", sessionId: "sess-2", text: "Hello from respawned root" });
      return Promise.resolve({ stopReason: "end_turn" });
    }
  };

  const turn = new TurnMachine({
    host,
    ctx: {},
    agent: { id: "s-respawn" },
    sessionId: "s-respawn",
    subagentRouter: router,
    promptInput: [{ type: "text", text: "hi" }]
  });

  const chunks = [];
  for await (const ev of drainTurnStep(turn, undefined, "Claude")) {
    chunks.push(ev);
  }
  const combined = chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
  assert.equal(combined, "Hello from respawned root");
  assert.equal(router.nodes.size, 0, "root events must not spawn a phantom subagent");
  assert.equal(turn.rootAcpSessionId, "sess-2");
});

test("P0: drainTurnStep early .return() aborts unsettled turn instead of deadlocking", async () => {
  let resolvePrompt;
  let aborted = false;
  const host = {
    agentId: "claude",
    command: "claude",
    sessionId: "sess-early",
    prompt(_input, _cwd, hooks) {
      hooks.signal.addEventListener("abort", () => {
        aborted = true;
        resolvePrompt({ stopReason: "cancelled" });
      }, { once: true });
      hooks.onEvent({ type: "text", sessionId: "sess-early", text: "first chunk" });
      return new Promise((resolve) => { resolvePrompt = resolve; });
    }
  };

  const turn = new TurnMachine({
    host,
    ctx: {},
    agent: { id: "s-early" },
    sessionId: "s-early",
    subagentRouter: new SubagentRouter(),
    promptInput: [{ type: "text", text: "hi" }]
  });

  const gen = drainTurnStep(turn, undefined, "Claude");
  const first = await gen.next();
  assert.equal(first.done, false);
  // Early consumer return must abort and resolve promptly without hanging
  const closed = await Promise.race([
    gen.return(),
    new Promise((_, rej) => setTimeout(() => rej(new Error("deadlock")), 1000))
  ]);
  assert.equal(closed.done, true);
  assert.equal(aborted, true);
});

test("P0: AcpUpdater blocks Windows quote and NUL injection in command args", async () => {
  const origPlatform = process.platform;
  const dir = mkdtempSync(join(tmpdir(), "upd-win-"));
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  try {
    const updater = new AcpUpdater({
      config: { agents: { claude: { command: 'evil"&echo 9.9.9&.cmd', args: [] } } },
      cachePath: join(dir, "cache.json"),
      hooks: {
        fetch: async () => new Response(JSON.stringify({ version: "1.0.0" }), { status: 200 }),
        npmRegistry: () => "https://registry.example.test"
      }
    });
    const report = await updater.getReport({ force: true, targetId: "claude-acp" });
    const item = report.items.find((i) => i.id === "claude-acp");
    assert.ok(item);
    assert.equal(item.currentVersion, null, "unsafe Windows cmd argument must be rejected before spawn");
    updater.dispose();
  } finally {
    Object.defineProperty(process, "platform", { value: origPlatform, configurable: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1: Hot-reload preserves live AcpUpdater and rebinds existing ACP agents", async () => {
  const root = {};
  const handlers = new Map();
  let setRootCalls = 0;
  const existingAgent = {
    id: "agent-existing",
    ctx: {
      tools: { setRoot() { setRootCalls += 1; } },
      on() { return () => {}; }
    }
  };
  const agentsService = {
    list: () => [existingAgent],
    get: (id) => (id === existingAgent.id ? existingAgent : undefined)
  };
  const presetsService = {
    composedPreset: () => "claude",
    defaultId: "default"
  };

  function makeCtx() {
    const cleanups = [];
    const routes = new Map();
    const ctx = {
      [Symbol.for("cordis.root")]: root,
      agents: agentsService,
      agentPresets: presetsService,
      llm: { registerAdapter: () => () => {} },
      compaction: {},
      webServer: {
        register({ path, handler }) {
          routes.set(path, handler);
          return () => routes.delete(path);
        }
      },
      get(key) { return this[key]; },
      on(ev, fn) {
        handlers.set(ev, fn);
        return () => { if (handlers.get(ev) === fn) handlers.delete(ev); };
      },
      effect(fn) {
        const stop = fn();
        if (typeof stop === "function") cleanups.push(stop);
      },
      inject(deps, fn) { fn(ctx); },
      dispose() {
        for (const fn of cleanups.splice(0).reverse()) fn();
      },
      routes
    };
    return ctx;
  }

  const ctx1 = makeCtx();
  apply(ctx1, { reloadGraceMs: 5000 });
  assert.equal(setRootCalls, 1, "existing ACP agent bound on mount");

  // Simulate hot-reload: unload ctx1, then immediately load ctx2
  ctx1.dispose();
  const ctx2 = makeCtx();
  apply(ctx2, { reloadGraceMs: 5000 });
  assert.equal(setRootCalls, 2, "existing ACP agent rebound after hot-reload");

  const rt = root[Symbol.for("dsh-acp-client.runtime.v1")];
  assert.equal(rt.updater._disposed, false, "shared updater must remain alive across hot-reload");
  ctx2.dispose();
});

test("P1: AcpDirector skips evicting active TurnRegistry sessions and disposed runtime rejects prompt", async () => {
  let active = true;
  const director = new AcpDirector({ idleTtlMs: 10 }, {
    isSessionActive: (sid) => active && sid === "sess-active"
  });
  const host = director.hostFor("sess-active", "claude");
  host.lastActivityAt = Date.now() - 60_000;
  director.evictIdle();
  assert.equal(host.disposed, false, "active turn session must not be evicted");

  active = false;
  director.evictIdle();
  assert.equal(host.disposed, true, "idle inactive session should be evicted");
  await assert.rejects(() => host.prompt([{ type: "text", text: "hi" }]), /disposed/i);
  director.dispose();
});

test("P1: Claude quota does not burn macOS Keychain single-use refresh token", async () => {
  let refreshCalled = 0;
  const result = await loadClaude(undefined, {
    platform: "darwin",
    env: { CLAUDE_CONFIG_DIR: join(tmpdir(), "nonexistent-claude-dir-" + Date.now()) },
    runSecurity: async () => JSON.stringify({
      claudeAiOauth: {
        accessToken: "expired-access",
        refreshToken: "single-use-refresh",
        expiresAt: Date.now() - 60_000
      }
    }),
    fetcher: async (url) => {
      if (String(url).includes("/oauth/token")) refreshCalled += 1;
      return new Response("{}", { status: 401 });
    }
  });
  assert.equal(refreshCalled, 0, "must not POST single-use refresh token for non-writable Keychain");
  assert.equal(result.status, "signed-out");
});

test("P1: file-links rejects UNC/SMB hosts and handles column-0 inline triple backticks", () => {
  const norm = createFileLinkNormalizer();
  const unc = norm.push("[evil](file://attacker.example/share/secret.txt)");
  assert.equal(unc, "[evil](file://attacker.example/share/secret.txt)", "remote host must not become UNC //attacker");

  const norm2 = createFileLinkNormalizer();
  const inlineTicks = norm2.push("```foo``` [ok](file:///tmp/a.js)") + norm2.flush();
  assert.equal(inlineTicks, "```foo``` [ok](/tmp/a.js)", "inline triple-backtick span must not disable later links");
});

test("P1: createCommandsRoute fails closed on unknown cwd and AcpCommandStore bounds bySession", async () => {
  const store = new AcpCommandStore({ maxEntries: 3 });
  for (let i = 0; i < 6; i++) {
    store.record({ sessionId: `s-${i}`, agentId: "claude", cwd: "/w", commands: [{ name: `cmd${i}` }] });
  }
  assert.ok(store.bySession.size <= 3, "bySession must be bounded");

  let refreshedCwd = null;
  const route = createCommandsRoute({}, {
    director: { liveCommands: () => null, hosts: new Map() },
    commandStore: {
      get: () => ({ commands: null, stale: true, source: "none", updatedAt: 0 }),
      refresh: async ({ cwd }) => { refreshedCwd = cwd; return { commands: [], source: "none", updatedAt: 0 }; }
    }
  });
  const req = {
    method: "GET",
    url: "/plugins/dsh-acp-client/commands?agentId=claude&force=1&cwd=/tmp/untrusted-dir",
    socket: { remoteAddress: "127.0.0.1" },
    headers: { host: "127.0.0.1:3080", origin: "http://127.0.0.1:3080", "sec-fetch-site": "same-origin" }
  };
  const res = makeRes();
  await route(req, res);
  assert.equal(res.statusCode, 200);
  assert.equal(refreshedCwd, "", "untrusted queryCwd must not be forwarded when knownWorkspaces is unavailable");
});

test("P1: upstreamFailureNotice ignores legitimate HTTP prose replies", () => {
  assert.equal(upstreamFailureNotice("HTTP 200 OK"), undefined);
  assert.equal(upstreamFailureNotice("HTTP 404 means not found."), undefined);
  const real = upstreamFailureNotice("HTTP 503: Service Unavailable");
  assert.equal(real?.status, "503");
  const prefixed = upstreamFailureNotice("⚠ HTTP 429 Too Many Requests");
  assert.equal(prefixed?.status, "429");
});

test("P1: BackgroundJobs teardown settles after user killRequested and kill timeout does not respawn", async () => {
  let jobHooks;
  const bridge = new BackgroundJobs({
    owner: "owner-1",
    killSettleTimeoutMs: 20,
    cancel: () => true,
    jobs: {
      start(spec) {
        jobHooks = spec.run({ id: "j1", append() {}, updateProgress() {} });
        return "j1";
      }
    }
  });
  bridge.ingest({
    sessionId: "root",
    update: {
      sessionUpdate: "terminal_update",
      terminalId: "t1",
      command: "long build",
      capabilities: { cancel: {} }
    }
  }, { rootSessionId: "root" });
  bridge.ingest({
    sessionId: "root",
    update: {
      sessionUpdate: "state_update",
      state: "running",
      background: [{ type: "terminal", terminalId: "t1" }]
    }
  }, { rootSessionId: "root" });
  assert.ok(jobHooks);
  // User clicks stop
  jobHooks.cancel("user");
  // Then teardown occurs before agent ack
  jobHooks.cancel("owner disposed");
  const res = await Promise.race([
    jobHooks.done,
    new Promise((_, rej) => setTimeout(() => rej(new Error("teardown hung")), 200))
  ]);
  assert.equal(res.status, "killed");

  // Kill timeout path: should NOT respawn when snapshot re-lists same task
  let registrations = 0;
  let job2;
  const bridge2 = new BackgroundJobs({
    owner: "owner-2",
    killSettleTimeoutMs: 15,
    cancel: () => true,
    jobs: {
      start(spec) {
        registrations += 1;
        job2 = spec.run({ id: `j-${registrations}`, append() {}, updateProgress() {} });
        return `j-${registrations}`;
      }
    }
  });
  bridge2.ingest({
    sessionId: "root",
    update: {
      sessionUpdate: "terminal_update",
      terminalId: "t2",
      command: "stuck",
      capabilities: { cancel: {} }
    }
  }, { rootSessionId: "root" });
  bridge2.ingest({
    sessionId: "root",
    update: {
      sessionUpdate: "state_update",
      state: "running",
      background: [{ type: "terminal", terminalId: "t2" }]
    }
  }, { rootSessionId: "root" });
  job2.cancel("user");
  const timedOut = await job2.done;
  assert.equal(timedOut.status, "killed");
  bridge2.ingest({
    sessionId: "root",
    update: {
      sessionUpdate: "state_update",
      state: "running",
      background: [{ type: "terminal", terminalId: "t2" }]
    }
  }, { rootSessionId: "root" });
  assert.equal(registrations, 1, "timed-out killed job must not respawn as zombie");
});

test("P1: AcpUpdater single-target getReport does not corrupt cold cache", async () => {
  const dir = mkdtempSync(join(tmpdir(), "upd-cache-"));
  try {
    const updater = new AcpUpdater({
      cachePath: join(dir, "cache.json"),
      hooks: {
        which: () => undefined,
        fetch: async () => new Response(JSON.stringify({ version: "1.0.0" }), { status: 200 }),
        npmRegistry: () => "https://registry.example.test"
      }
    });
    const r1 = await updater.getReport({ force: true, targetId: "claude" });
    assert.equal(r1.items.length, 1);
    const r2 = await updater.getReport({ force: false, targetId: "codex" });
    assert.ok(r2.items.some((i) => i.id === "codex"), "second target must not miss due to 1-item cold cache");
    updater.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1: settleUsage preserves future usage when optional bucket is omitted", () => {
  const t1 = settleUsage(null, { inputTokens: 100, outputTokens: 20, reasoningTokens: 10 });
  assert.equal(t1.sample.inputTokens, 100);
  const t2 = settleUsage(t1.baseline, { inputTokens: 180, outputTokens: 50 });
  assert.ok(t2.sample, "omitting optional reasoningTokens must not drop Turn 2 usage");
  assert.equal(t2.sample.inputTokens, 80);
  assert.equal(t2.sample.outputTokens, 30);
});

test("P1: redact(), tailText(), safeMessage(), parseInstant(), FrameDecoder, dialect normalizer", () => {
  // Hyphenated JWT-like token redacted
  const tok = "abcd-efgh-ijkl-mnop-qrst-uvwx.1234-5678-90.abcd-efgh-ij";
  assert.equal(redact(`err ${tok}`), "err [redacted-token]");

  // tailText respects max <= 3
  assert.equal(Buffer.byteLength(tailText("hello", 2), "utf8") <= 2, true);
  assert.equal(tailText("hello", 3), "…");

  // safeMessage redacts Basic + user-only URL + refresh_token
  const msg = safeMessage("Basic dXNlcjpwYXNz http://secret@proxy:7890?refresh_token=abc&client_secret=xyz");
  assert.ok(!msg.includes("dXNlcjpwYXNz"));
  assert.ok(!msg.includes("secret@"));
  assert.ok(!msg.includes("abc"));
  assert.ok(!msg.includes("xyz"));

  // parseInstant handles ms numeric string when allowSeconds=false
  assert.equal(parseInstant("1770000000000", { allowSeconds: false }), 1770000000000);
  assert.equal(parseInstant("1770000000", { allowSeconds: false }), undefined);

  // FrameDecoder does not stall on "Warning: ...\n" before NDJSON
  const frames = [];
  const dec = new FrameDecoder((msg) => frames.push(msg));
  dec.push('Warning: experimental flag\n{"jsonrpc":"2.0","id":1,"result":{}}\n');
  assert.equal(frames.length, 1);
  assert.equal(frames[0].id, 1);

  // createUpdateNormalizer >64KiB chunk + snapshot deduplication
  const norm = createUpdateNormalizer();
  const big = "x".repeat(70_000);
  const [c1] = norm.normalize("s1", { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: big } });
  const [c2] = norm.normalize("s1", { sessionUpdate: "agent_message", messageId: "m1", content: { type: "text", text: big + "TAIL" } });
  assert.equal(c1.content.text.length, 70_000);
  assert.equal(c2.content.text, "TAIL");

  // negotiateInitialize respects resume: false and routes session.resume to session/resume
  const capsFalse = negotiateInitialize({ agentCapabilities: { session: { resume: false, load: false } } });
  assert.equal(capsFalse.loadSession, false);
  const capsResume = negotiateInitialize({ agentCapabilities: { session: { resume: true } } });
  assert.equal(capsResume.loadSession, true);
  assert.equal(capsResume.resumeMethod, "session/resume");

  // loopbackRequest checks protocol even with explicit port
  assert.equal(loopbackRequest({
    method: "GET",
    socket: { remoteAddress: "127.0.0.1", encrypted: false },
    headers: { host: "127.0.0.1:3080", origin: "https://127.0.0.1:3080", "sec-fetch-site": "same-origin" }
  }), false);

  // checkTrust fails closed on truthy non-integer requestRejection
  const r = makeRes();
  assert.equal(checkTrust({
    method: "GET",
    socket: { remoteAddress: "127.0.0.1" },
    headers: { host: "127.0.0.1:3080", origin: "http://127.0.0.1:3080", "sec-fetch-site": "same-origin" }
  }, r, { get: () => ({ requestRejection: () => ({ reason: "blocked" }) }) }), false);
  assert.equal(r.statusCode, 403);
});

test("P1: SubagentMirror endTurn does not duplicate flushed text or drop pendingText", async () => {
  const childEvents = [];
  const sessions = {
    create(id, opts) {
      return {
        id: id || "child-1",
        header: { version: 4, id: id || "child-1", createdAt: Date.now(), isSeeded: false, ...(opts && opts.meta ? opts.meta : {}) },
        events: childEvents,
        snapshotEvents: () => childEvents,
        append(type, data) {
          const ev = { seq: childEvents.length + 1, type, data };
          childEvents.push(ev);
          return ev;
        }
      };
    }
  };
  const mirror = startMirroredSubagent({
    ctx: { sessions, emit() {} },
    sessions,
    name: "worker",
    label: "worker",
    prompt: "do task"
  });
  assert.ok(mirror);
  mirror.appendAssistantChunk("Part A ");
  // Force flush Part A via tool call
  mirror.recordTool({ id: "t1", name: "read", arguments: "{}" }, { content: [{ type: "text", text: "ok" }] }, true);
  // Queue Part B in pendingText
  mirror.appendAssistantChunk("Part B");
  // endTurn passes full combined text "Part A Part B"
  mirror.endTurn({ text: "Part A Part B" });
  await mirror.close();

  const childTexts = childEvents
    .filter((e) => e.type === "assistant/message")
    .flatMap((e) => e.data.message.content.filter((b) => b.type === "text").map((b) => b.text));
  const joined = childTexts.join("");
  assert.equal(joined.split("Part A").length - 1, 1, "Part A must not be duplicated");
  assert.ok(joined.includes("Part B"), "pendingText Part B must not be dropped");
});

test("P1: corrupt sessions.json is quarantined once instead of flooding .corrupt-* files", () => {
  const dir = mkdtempSync(join(tmpdir(), "sess-corrupt-"));
  const file = join(dir, "sessions.json");
  try {
    writeFileSync(file, "{bad json", "utf8");
    const store = createSessionStore({ path: file });
    assert.equal(store.get("k1"), undefined);
    assert.equal(store.get("k2"), undefined);
    assert.equal(store.get("k3"), undefined);
    const quarantined = readdirSync(dir).filter((f) => f.includes(".corrupt-"));
    assert.equal(quarantined.length, 1, "corrupt sessions.json must be quarantined only once");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0: rotating OAuth refresh persists across mtime bump and preserves newer disk refresh token (Claude & Grok)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oauth-rot-"));
  try {
    // 1. Claude: mtime bump with unrelated field while refresh is in-flight MUST still persist rotated refresh token
    const claudeDir = join(dir, "claude-home", ".claude");
    mkdirSync(claudeDir, { recursive: true });
    const claudePath = join(claudeDir, ".credentials.json");
    writeFileSync(claudePath, JSON.stringify({
      claudeAiOauth: { accessToken: "old-a", refreshToken: "burned-r1", expiresAt: 1000 }
    }), "utf8");
    const c1 = await loadClaude(undefined, {
      home: join(dir, "claude-home"),
      env: {},
      platform: "linux",
      fetcher: async (url) => {
        if (String(url).includes("/oauth/token")) {
          // Simulate unrelated touch bumping mtime while disk still has burned-r1
          writeFileSync(claudePath, JSON.stringify({
            unrelatedMeta: "keep-me",
            claudeAiOauth: { accessToken: "old-a", refreshToken: "burned-r1", expiresAt: 1000 }
          }), "utf8");
          return { ok: true, status: 200, json: async () => ({ access_token: "new-a", refresh_token: "rotated-r2", expires_in: 3600 }) };
        }
        return { ok: true, status: 200, json: async () => ({ five_hour: { utilization: 10 } }) };
      }
    });
    assert.equal(c1.status, "ok");
    const savedClaude1 = JSON.parse(readFileSync(claudePath, "utf8"));
    assert.equal(savedClaude1.unrelatedMeta, "keep-me");
    assert.equal(savedClaude1.claudeAiOauth.refreshToken, "rotated-r2");

    // 2. Claude: concurrent CLI rotation writes a DIFFERENT refreshToken on disk -> must NOT overwrite it
    writeFileSync(claudePath, JSON.stringify({
      claudeAiOauth: { accessToken: "old-b", refreshToken: "burned-r3", expiresAt: 1000 }
    }), "utf8");
    const c2 = await loadClaude(undefined, {
      home: join(dir, "claude-home"),
      env: {},
      platform: "linux",
      fetcher: async (url) => {
        if (String(url).includes("/oauth/token")) {
          writeFileSync(claudePath, JSON.stringify({
            claudeAiOauth: { accessToken: "cli-a", refreshToken: "cli-newer-r4", expiresAt: Date.now() + 7200_000 }
          }), "utf8");
          return { ok: true, status: 200, json: async () => ({ access_token: "our-a", refresh_token: "our-r4", expires_in: 3600 }) };
        }
        return { ok: true, status: 200, json: async () => ({ five_hour: { utilization: 15 } }) };
      }
    });
    assert.equal(c2.status, "ok");
    const savedClaude2 = JSON.parse(readFileSync(claudePath, "utf8"));
    assert.equal(savedClaude2.claudeAiOauth.refreshToken, "cli-newer-r4");

    // 3. Grok: mtime bump with unrelated field still persists rotated refresh_token
    const grokDir = join(dir, "grok-home", ".grok");
    mkdirSync(grokDir, { recursive: true });
    const grokPath = join(grokDir, "auth.json");
    writeFileSync(grokPath, JSON.stringify({
      "https://auth.x.ai": { key: "old-gk", refresh_token: "g-burned-1", expires_at: "2020-01-01T00:00:00.000Z" }
    }), "utf8");
    const g1 = await loadGrok({
      home: join(dir, "grok-home"),
      env: {},
      fetcher: async (url) => {
        if (String(url).includes("/oauth2/token")) {
          writeFileSync(grokPath, JSON.stringify({
            otherProvider: { kept: true },
            "https://auth.x.ai": { key: "old-gk", refresh_token: "g-burned-1", expires_at: "2020-01-01T00:00:00.000Z" }
          }), "utf8");
          return { ok: true, status: 200, json: async () => ({ access_token: "new-gk", refresh_token: "g-rotated-2", expires_in: 3600 }) };
        }
        return { ok: true, status: 200, json: async () => ({ config: { creditUsagePercent: 20, currentPeriod: { type: "weekly" } } }) };
      }
    });
    assert.equal(g1.status, "ok");
    const savedGrok1 = JSON.parse(readFileSync(grokPath, "utf8"));
    assert.deepEqual(savedGrok1.otherProvider, { kept: true });
    assert.equal(savedGrok1["https://auth.x.ai"].refresh_token, "g-rotated-2");

    // 4. Grok: concurrent CLI rotation writes a different refresh_token -> must NOT overwrite
    writeFileSync(grokPath, JSON.stringify({
      "https://auth.x.ai": { key: "old-gk2", refresh_token: "g-burned-3", expires_at: "2020-01-01T00:00:00.000Z" }
    }), "utf8");
    const g2 = await loadGrok({
      home: join(dir, "grok-home"),
      env: {},
      fetcher: async (url) => {
        if (String(url).includes("/oauth2/token")) {
          writeFileSync(grokPath, JSON.stringify({
            "https://auth.x.ai": { key: "cli-gk", refresh_token: "g-cli-newer-4", expires_at: "2099-01-01T00:00:00.000Z" }
          }), "utf8");
          return { ok: true, status: 200, json: async () => ({ access_token: "our-gk", refresh_token: "g-our-4", expires_in: 3600 }) };
        }
        return { ok: true, status: 200, json: async () => ({ config: { creditUsagePercent: 30, currentPeriod: { type: "weekly" } } }) };
      }
    });
    assert.equal(g2.status, "ok");
    const savedGrok2 = JSON.parse(readFileSync(grokPath, "utf8"));
    assert.equal(savedGrok2["https://auth.x.ai"].refresh_token, "g-cli-newer-4");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1: setModel and setThoughtLevel time out instead of hanging forever", async () => {
  const rt = new AcpSessionRuntime({ command: "node", args: [], configTimeoutMs: 40 });
  rt.exited = false;
  rt.sessionId = "s-timeout";
  rt.generation = 1;
  rt.writer = {
    writableLength: 0,
    destroyed: false,
    writableEnded: false,
    write(_line, cb) { if (typeof cb === "function") cb(null); return true; }
  };
  await assert.rejects(() => rt.setModel("claude-sonnet-4"), /timed out/i);
  await assert.rejects(() => rt.setThoughtLevel("high"), /timed out/i);
  rt.dispose();
});

test("P1: #ensureSession serializes cross-workspace starts and checks resume/persist compatibility", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "acp-ser-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "acp-ser-b-"));
  try {
    const script = join(dirA, "agent.mjs");
    writeFileSync(script, `
      import readline from "node:readline";
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          setTimeout(() => {
            send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 2, info: { name: "ser" }, capabilities: { session: {} } } });
          }, 60);
        } else if (msg.method === "session/new") {
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sid-" + process.cwd() } });
        }
      });
    `, "utf8");

    const saved = new Map();
    const sessionStore = {
      get: (sid, aid) => saved.get(`${sid}::${aid}`),
      save: (sid, aid, val) => saved.set(`${sid}::${aid}`, val),
      markFresh() {}
    };
    const rt = new AcpSessionRuntime(
      { command: process.execPath, args: [script] },
      { sessionStore, dshSessionId: "d1", agentId: "claude" }
    );
    try {
      // Concurrent starts across different workspaces must serialize and finish on dirB
      const pA = rt.openSession(dirA, { resume: false, persist: false }).catch((err) => ({ err }));
      await new Promise((r) => setTimeout(r, 15));
      const pB = rt.openSession(dirB, { resume: false, persist: false });
      const [resA, resB] = await Promise.all([pA, pB]);
      assert.ok(resA && resA.err, "superseded dirA start must reject cleanly");
      assert.ok(resB && resB.sessionId);
      assert.equal(rt.cwd, dirB);

      // Incompatible persist flag must not silently skip persisting
      const rt2 = new AcpSessionRuntime(
        { command: process.execPath, args: [script] },
        { sessionStore, dshSessionId: "d2", agentId: "claude" }
      );
      try {
        const noPersist = rt2.openSession(dirA, { resume: true, persist: false });
        const withPersist = rt2.openSession(dirA, { resume: true, persist: true });
        await Promise.all([noPersist, withPersist]);
        assert.ok(saved.get("d2::claude"), "persist:true caller must persist even if coalescing after persist:false");
      } finally {
        rt2.dispose();
      }
    } finally {
      rt.dispose();
    }
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test("P1: dispose({ immediate: true }) SIGKILLs a child that ignores SIGTERM immediately", async () => {
  const dir = mkdtempSync(join(tmpdir(), "acp-kill-"));
  try {
    const script = join(dir, "stubborn.mjs");
    writeFileSync(script, `
      import readline from "node:readline";
      process.on("SIGTERM", () => {});
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 2, info: { name: "stubborn" }, capabilities: {} } });
        } else if (msg.method === "session/new") {
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-stubborn" } });
        }
      });
      setInterval(() => {}, 1000);
    `, "utf8");
    const rt = new AcpSessionRuntime({ command: process.execPath, args: [script] });
    await rt.openSession(dir);
    const child = rt.child;
    assert.ok(child && child.pid > 0);
    const t0 = Date.now();
    rt.dispose({ immediate: true });
    // Attach exit listener after dispose (dispose removes internal exit listeners).
    const sig = child.signalCode || await new Promise((resolve, reject) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve(child.signalCode);
        return;
      }
      const timer = setTimeout(() => reject(new Error("child did not exit promptly")), 700);
      child.once("exit", (_code, signal) => { clearTimeout(timer); resolve(signal); });
    });
    assert.equal(sig, "SIGKILL");
    assert.ok(Date.now() - t0 < 500, "immediate dispose must SIGKILL without waiting 1000ms SIGTERM grace");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
