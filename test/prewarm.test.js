import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AcpDirector } from "../src/dsh/director.js";
import { AcpSessionRuntime } from "../src/protocol/runtime.js";
import { streamTurn } from "../src/dsh/adapter.js";
import { TurnRegistry } from "../src/dsh/tool-executor.js";
import { PREWARM_PATH, createPrewarmRoute } from "../src/dsh/routes.js";

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-acp-warm-"));
  return Promise.resolve().then(() => fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function writeFakeAgent(dir) {
  const countFile = join(dir, "spawns.log");
  const script = join(dir, "agent.mjs");
  writeFileSync(script, `
    import readline from "node:readline";
    import { appendFileSync } from "node:fs";
    const countFile = process.argv[2];
    appendFileSync(countFile, "spawn\\n");
    const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
    const rl = readline.createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 2, info: { name: "v2-fake" }, capabilities: { session: {} } } });
      } else if (msg.method === "session/new" || msg.method === "session/resume" || msg.method === "session/load") {
        const sid = "acp-" + msg.method.split("/")[1] + "-1";
        send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "M1" }] } } });
        setTimeout(() => {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "review", description: "Review" }] } } });
        }, 5);
      } else if (msg.method === "session/prompt") {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        setTimeout(() => {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } } });
        }, 5);
      }
    });
  `, "utf8");
  return {
    countFile,
    launches: () => {
      try { return readFileSync(countFile, "utf8").split("\n").filter(Boolean).length; } catch { return 0; }
    },
    launch: { command: process.execPath, args: [script, countFile] },
    config: { agents: { claude: { command: process.execPath, args: [script, countFile] } } }
  };
}

test("prewarm is single-flight and the first prompt reuses the started host without a second spawn", async () => {
  await withTempDir(async (dir) => {
    const fake = writeFakeAgent(dir);
    const timings = [];
    const director = new AcpDirector(fake.config, { onStartupTiming: (timing, info) => timings.push({ timing, info }) });
    try {
      const warm = director.prewarm("ds-1", "claude", dir);
      const host = director.hostFor("ds-1", "claude");
      const prompt = host.prompt("hi", dir);
      await warm;
      const result = await prompt;
      assert.equal(result.stopReason, "end_turn");
      assert.equal(fake.launches(), 1, "prewarm + concurrent first prompt must share one CLI process");
      assert.equal(director.hosts.get("ds-1::claude"), host);
      assert.ok(host.startupTiming);
      assert.equal(host.startupTiming.mode, "session/new");
      assert.equal(typeof host.startupTiming.initializeMs, "number");
      assert.equal(typeof host.startupTiming.sessionMs, "number");
      assert.ok(host.startupTiming.totalMs >= host.startupTiming.initializeMs + host.startupTiming.sessionMs - 25);
      assert.equal(timings.length, 1);
      assert.equal(timings[0].info.agentId, "claude");
      assert.equal(timings[0].info.sessionId, "ds-1");

      // A repeated prewarm for the ready host is a no-op.
      await director.prewarm("ds-1", "claude", dir);
      assert.equal(fake.launches(), 1);
    } finally {
      director.dispose();
    }
  });
});

test("fetchCommands promotes a real session host and fetchCatalog reuses that warm host", async () => {
  await withTempDir(async (dir) => {
    const fake = writeFakeAgent(dir);
    const director = new AcpDirector(fake.config);
    try {
      const commands = await director.fetchCommands(dir, "claude", { sessionId: "ds-cmds", graceMs: 500 });
      assert.deepEqual(commands.map((c) => c.name), ["review"]);
      const promoted = director.hosts.get("ds-cmds::claude");
      assert.ok(promoted, "commands fetch must keep the host for this session");
      assert.equal(fake.launches(), 1);

      const catalog = await director.fetchCatalog(dir, "claude");
      assert.ok(catalog && catalog.models, "catalog reuses the warm host result");
      assert.equal(fake.launches(), 1, "catalog must not spawn a second probe process");

      await promoted.prompt("hi", dir);
      assert.equal(fake.launches(), 1, "first prompt reuses the promoted host");
    } finally {
      director.dispose();
    }
  });
});

test("session/resume skips the replay grace wait and records startup phases", async () => {
  await withTempDir(async (dir) => {
    const fake = writeFakeAgent(dir);
    const saved = new Map();
    const sessionStore = {
      get(dshSessionId, agentId) { return saved.get(`${dshSessionId}::${agentId}`); },
      save(dshSessionId, agentId, value) { saved.set(`${dshSessionId}::${agentId}`, value); },
      markFresh() {}
    };
    sessionStore.save("ds-resume", "claude", { acpSessionId: "acp-existing-1", cwd: dir });
    const timings = [];
    const runtime = new AcpSessionRuntime(fake.launch, {
      sessionStore,
      dshSessionId: "ds-resume",
      agentId: "claude",
      replayGraceMs: 300,
      onStartupTiming: (timing) => timings.push(timing)
    });
    try {
      const startedAt = Date.now();
      await runtime.warm(dir);
      const elapsed = Date.now() - startedAt;
      assert.ok(elapsed < 220, `session/resume must not wait replay grace (elapsed ${elapsed}ms)`);
      assert.equal(runtime.startupTiming.mode, "session/resume");
      assert.equal(runtime.startupTiming.replayWaitMs, 0);
      assert.equal(timings.length, 1);
      assert.equal(timings[0].mode, "session/resume");
    } finally {
      runtime.dispose();
    }
  });
});

test("streamTurn prewarms the ACP host before awaiting prompt attachment preparation", async () => {
  await withTempDir(async (dir) => {
    const calls = [];
    const session = { header: { cwd: dir, agentPreset: "claude" }, requestContext: () => ({}) };
    const agent = { id: "ds-overlap", session };
    const host = {
      sessionId: "acp-overlap",
      agentId: "claude",
      cwd: dir,
      async prompt(_input, _cwd, hooks) {
        hooks.onEvent({ type: "text", sessionId: "acp-overlap", text: "ok" });
        return { stopReason: "end_turn" };
      }
    };
    const director = {
      prewarm(sessionId, agentId, cwd) {
        calls.push(["prewarm", sessionId, agentId, cwd]);
        return Promise.resolve(null);
      },
      hostFor() { return host; }
    };
    const ctx = {
      agents: { get: () => agent },
      attachments: {
        async readImage() {
          calls.push(["readImage"]);
          return { ref: { mediaType: "image/png" }, data: Buffer.from([1, 2, 3]) };
        }
      }
    };
    const messages = [{ role: "user", content: [
      { type: "text", text: "describe" },
      { type: "image", attachment: { attachmentId: "sha256:x", mediaType: "image/png", bytes: 3 } }
    ] }];
    for await (const _chunk of streamTurn({ provider: "claude", sessionId: "ds-overlap", messages }, {
      director, ctx, turnRegistry: new TurnRegistry(), config: {}
    })) {}
    assert.deepEqual(calls[0], ["prewarm", "ds-overlap", "claude", dir]);
    assert.equal(calls[1][0], "readImage");
  });
});

test("fetchCommands avoids killing a busy host on a different cwd and fetchCatalog ignores hosts without a workspace", async () => {
  await withTempDir(async (dirA) => {
    await withTempDir(async (dirB) => {
      const fake = writeFakeAgent(dirA);
      const director = new AcpDirector(fake.config);
      try {
        // Host with no cwd/prewarmCwd yet must not be hijacked by fetchCatalog fallback cwd.
        const blankHost = director.hostFor("ds-blank", "claude");
        let blankOpenCalls = 0;
        blankHost.openSession = async () => { blankOpenCalls += 1; return { sessionId: "bad" }; };
        const cat = await director.fetchCatalog(dirB, "claude");
        assert.ok(cat && cat.models);
        assert.equal(blankOpenCalls, 0, "fetchCatalog must not persist a fallback cwd onto a host without a workspace");

        // Busy host on dirA must not be killed/reused when fetchCommands queries dirB.
        const busyHost = director.hostFor("ds-busy", "claude");
        busyHost.cwd = dirA;
        busyHost.busy = true;
        let busyOpenCalls = 0;
        busyHost.openSession = async () => { busyOpenCalls += 1; return { sessionId: "bad" }; };
        const cmds = await director.fetchCommands(dirB, "claude", { sessionId: "ds-busy", graceMs: 200 });
        assert.deepEqual(cmds.map((c) => c.name), ["review"]);
        assert.equal(busyOpenCalls, 0, "fetchCommands must not call openSession on a busy host");
        busyHost.busy = false;
      } finally {
        director.dispose();
      }
    });
  });
});

test("release clears warmPromises and concurrent prompt aborts immediately while warm is in flight", async () => {
  await withTempDir(async (dir) => {
    const script = join(dir, "slow-init-agent.mjs");
    writeFileSync(script, `
      import readline from "node:readline";
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          setTimeout(() => {
            send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 2, info: { name: "slow" }, capabilities: { session: {} } } });
          }, 250);
        } else if (msg.method === "session/new") {
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-slow-1" } });
        }
      });
    `, "utf8");
    const director = new AcpDirector({ agents: { claude: { command: process.execPath, args: [script] } } });
    try {
      const oldWarm = director.prewarm("ds-rel", "claude", dir);
      director.release("ds-rel");
      assert.equal(director.warmPromises.size, 0, "release must drop in-flight warmPromises for the released session");
      await oldWarm.catch(() => {});

      const host = director.hostFor("ds-rel", "claude");
      const warm = host.warm(dir);
      const ac = new AbortController();
      const t0 = Date.now();
      const promptPromise = host.prompt("hi", dir, { signal: ac.signal });
      setTimeout(() => ac.abort(), 30);
      await assert.rejects(promptPromise, (err) => err && err.code === "cancelled");
      assert.ok(Date.now() - t0 < 180, "prompt abort must reject immediately instead of waiting for slow warm");
      await warm.catch(() => {});
    } finally {
      director.dispose();
    }
  });
});

test("POST /plugins/dsh-acp-client/prewarm validates trust/method/subagent/workspace and fires non-blocking prewarm", async () => {
  const { Readable } = await import("node:stream");
  const makeReq = (method, body, headers = { host: "127.0.0.1:3080", origin: "http://127.0.0.1:3080" }, remoteAddress = "127.0.0.1") => {
    const req = Readable.from(body !== undefined ? [Buffer.from(JSON.stringify(body), "utf8")] : []);
    req.method = method;
    req.url = PREWARM_PATH;
    req.headers = { "content-type": "application/json", ...headers };
    req.socket = { remoteAddress };
    return req;
  };
  const makeRes = () => ({
    status: 0,
    headers: {},
    body: "",
    writeHead(code, h) { this.status = code; this.headers = h || {}; },
    end(chunk) { this.body = String(chunk || ""); },
    get json() { return this.body ? JSON.parse(this.body) : null; }
  });

  const prewarmCalls = [];
  const director = {
    hosts: new Map(),
    prewarm(sid, aid, cwd) {
      prewarmCalls.push([sid, aid, cwd]);
      return new Promise(() => {}); // Intentionally never resolves to prove non-blocking
    }
  };
  const agents = new Map([
    ["s-sub", { id: "s-sub", session: { header: { origin: "subagent", agentPreset: "agy", cwd: "/repo" } } }],
    ["s-nocwd", { id: "s-nocwd", session: { header: { agentPreset: "agy" } } }],
    ["s-agy", { id: "s-agy", session: { header: { agentPreset: "agy", cwd: "/repo" } } }]
  ]);
  const handler = createPrewarmRoute({ agents: { get: (id) => agents.get(id), list: () => [...agents.values()] } }, { director, config: {} });

  // Rejects non-POST and untrusted
  const rGet = makeRes();
  await handler(makeReq("GET"), rGet);
  assert.equal(rGet.status, 405);

  const rBad = makeRes();
  await handler(makeReq("POST", { sessionId: "s-agy" }, { host: "evil.example" }, "8.8.8.8"), rBad);
  assert.equal(rBad.status, 403);

  // Rejects unverified sessionId even if cwd matches a known workspace
  const rUnverified = makeRes();
  await handler(makeReq("POST", { sessionId: "s-forged", agentId: "agy", cwd: "/repo" }), rUnverified);
  assert.equal(rUnverified.status, 404);
  assert.equal(rUnverified.json.ok, false);
  assert.equal(rUnverified.json.started, false);
  assert.equal(rUnverified.json.reason, "unknown-session");
  assert.equal(prewarmCalls.length, 0);

  // Skips subagent
  const rSub = makeRes();
  await handler(makeReq("POST", { sessionId: "s-sub", agentId: "agy" }), rSub);
  assert.equal(rSub.status, 200);
  assert.equal(rSub.json.started, false);
  assert.equal(rSub.json.reason, "subagent");

  // Live session with unknown workspace rejected without starting
  const rUnknown = makeRes();
  await handler(makeReq("POST", { sessionId: "s-nocwd", agentId: "agy", cwd: "/not/known/workspace" }), rUnknown);
  assert.equal(rUnknown.status, 200);
  assert.equal(rUnknown.json.started, false);
  assert.equal(rUnknown.json.reason, "no-workspace");

  // Live ACP agent returns immediately while prewarm runs in background
  const t0 = Date.now();
  const rOk = makeRes();
  await handler(makeReq("POST", { sessionId: "s-agy", agentId: "agy" }), rOk);
  assert.ok(Date.now() - t0 < 100, "prewarm route must return immediately");
  assert.equal(rOk.status, 200);
  assert.deepEqual(rOk.json, { ok: true, started: true, agentId: "agy" });
  assert.deepEqual(prewarmCalls, [["s-agy", "agy", "/repo"]]);
});

test("AcpDirector maxHosts evicts oldest idle host and rejects when all hosts are active", async () => {
  await withTempDir(async (dir) => {
    const director = new AcpDirector({ maxHosts: 2 });
    try {
      const h1 = director.hostFor("s1", "claude");
      h1.lastActivityAt = 1000;
      const h2 = director.hostFor("s2", "claude");
      h2.lastActivityAt = 2000;
      assert.equal(director.hosts.size, 2);

      // Adding s3 evicts the oldest idle host (s1)
      const h3 = director.hostFor("s3", "claude");
      h3.lastActivityAt = 3000;
      assert.equal(director.hosts.size, 2);
      assert.equal(h1.disposed, true);
      assert.equal(director.hosts.has("s1::claude"), false);
      assert.equal(director.hosts.has("s2::claude"), true);
      assert.equal(director.hosts.has("s3::claude"), true);

      // Mark both remaining hosts active -> creating s4 must fail without evicting active hosts
      h2.busy = true;
      h3.busy = true;
      assert.throws(() => director.hostFor("s4", "claude"), (err) => err && err.code === "host-limit");
      await assert.rejects(() => director.prewarm("s4", "claude", dir), (err) => err && err.code === "host-limit");
      assert.equal(director.hosts.size, 2);
      assert.equal(h2.disposed, false);
      assert.equal(h3.disposed, false);
      h2.busy = false;
      h3.busy = false;
    } finally {
      director.dispose();
    }
  });
});
