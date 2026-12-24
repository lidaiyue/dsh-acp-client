import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";

import { apply } from "../src/index.js";
import { AcpDirector } from "../src/dsh/director.js";
import {
  AcpCommandStore,
  createCommandCacheStore,
  normalizeAvailableCommand,
  normalizeCommandName,
  parseAvailableCommands
} from "../src/dsh/commands.js";
import { COMMANDS_PATH, createCommandsRoute } from "../src/dsh/routes.js";
import { AcpSessionRuntime } from "../src/protocol/runtime.js";
import { eventFromUpdate } from "../src/protocol/schema.js";

function createFakeRes() {
  let status = 0;
  let body = "";
  return {
    get status() { return status; },
    get json() { return body ? JSON.parse(body) : null; },
    writeHead(code) { status = code; },
    end(payload) { body = typeof payload === "string" ? payload : Buffer.from(payload || "").toString("utf8"); }
  };
}

function loopbackGet(url) {
  return {
    method: "GET",
    url,
    headers: { host: "127.0.0.1:8080", "sec-fetch-site": "same-origin" },
    socket: { remoteAddress: "127.0.0.1" }
  };
}

function loadClientModule(extraGlobals = {}) {
  let loaded = null;
  const sandbox = {
    window: { __ModuleLoader__: { load(spec) { loaded = spec.factory(); } } },
    console,
    Date,
    Map,
    Set,
    WeakMap,
    Proxy,
    Reflect,
    Promise,
    URL,
    AbortController,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout,
    clearTimeout,
    ...extraGlobals
  };
  vm.runInNewContext(readFileSync(new URL("../src/client.js", import.meta.url), "utf8"), sandbox);
  return loaded;
}

function fakeAcpScript({ timing = "after", delayMs = 20, commands = [], sendChildUpdate = false } = {}) {
  return [
    "const rl = require('node:readline').createInterface({ input: process.stdin });",
    `const timing = ${JSON.stringify(timing)};`,
    `const delayMs = ${JSON.stringify(delayMs)};`,
    `const commands = ${JSON.stringify(commands)};`,
    `const sendChildUpdate = ${JSON.stringify(sendChildUpdate)};`,
    "function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }",
    "rl.on('line', (line) => {",
    "  if (!line.trim()) return;",
    "  const msg = JSON.parse(line);",
    "  if (msg.method === 'initialize') {",
    "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });",
    "    return;",
    "  }",
    "  if (msg.method === 'session/new') {",
    "    const sid = 'acp-sess-1';",
    "    if (timing === 'before') {",
    "      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'available_commands_update', availableCommands: commands } } });",
    "    }",
    "    const result = { sessionId: sid, models: { currentModelId: 'demo-model', availableModels: [{ modelId: 'demo-model', name: 'Demo' }] } };",
    "    if (timing === 'response') result.availableCommands = commands;",
    "    send({ jsonrpc: '2.0', id: msg.id, result });",
    "    if (timing === 'after') {",
    "      setTimeout(() => {",
    "        if (sendChildUpdate) {",
    "          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'child-999', update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'child-secret', description: 'Must be ignored' }] } } });",
    "        }",
    "        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'available_commands_update', availableCommands: commands } } });",
    "      }, delayMs);",
    "    }",
    "    return;",
    "  }",
    "  if (msg.method === 'session/prompt') {",
    "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands: [...commands, { name: 'dynamic-skill', description: 'Added mid-session', type: 'skill' }] } } });",
    "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });",
    "    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });",
    "  }",
    "});"
  ].join("\n");
}

test("parseAvailableCommands normalizes v1/v2 commands, skills, namespaces, leading slashes, and empty clears", () => {
  assert.equal(normalizeCommandName("/review"), "review");
  assert.equal(normalizeCommandName("gsd:plan-phase"), "gsd:plan-phase");
  assert.equal(normalizeCommandName("bad name"), "");
  assert.equal(normalizeCommandName(""), "");

  assert.equal(parseAvailableCommands({ sessionUpdate: "agent_message_chunk" }), null);
  assert.deepEqual(parseAvailableCommands({ sessionUpdate: "available_commands_update", availableCommands: [] }), { commands: [] });

  const parsed = parseAvailableCommands({
    sessionUpdate: "available_commands_update",
    availableCommands: [
      { name: "/review", description: "Review staged changes", input: { hint: "optional scope" } },
      { name: "review", description: "Duplicate ignored" },
      { name: "gsd:plan", description: "Plan phase", type: "command" },
      { name: "db-ops", description: "Query DB safely", type: "skill" },
      { name: "verify", description: "Verify build", _meta: { kind: "project-skill" } },
      { name: "bad name", description: "Invalid whitespace" }
    ]
  });

  assert.deepEqual(parsed.commands, [
    { name: "review", description: "Review staged changes", input: { hint: "optional scope" } },
    { name: "gsd:plan", description: "Plan phase" },
    { name: "db-ops", description: "Query DB safely", kind: "skill" },
    { name: "verify", description: "Verify build", kind: "skill" }
  ]);

  assert.deepEqual(normalizeAvailableCommand({ name: "deploy", inputHint: "env", _meta: { isSkill: true } }), {
    name: "deploy",
    description: "",
    input: { hint: "env" },
    kind: "skill"
  });

  const ev = eventFromUpdate({
    sessionUpdate: "available_commands_update",
    availableCommands: [{ name: "init", description: "Initialize repo" }]
  });
  assert.deepEqual(ev, {
    type: "available_commands",
    commands: [{ name: "init", description: "Initialize repo" }]
  });
});

test("AcpCommandStore persists to disk, enforces live > workspace > fallback precedence, and deduplicates refresh", async () => {
  const dir = mkdtempSync(join(tmpdir(), "acp-cmd-cache-"));
  const cacheFile = join(dir, "commands.json");
  try {
    const cache1 = createCommandCacheStore({ path: cacheFile });
    let loads = 0;
    const loaderOpts = [];
    const store1 = new AcpCommandStore({
      cache: cache1,
      loader: async (cwd, agentId, opts) => {
        loads += 1;
        loaderOpts.push(opts);
        await new Promise((r) => setTimeout(r, 15));
        return [{ name: `cmd-${agentId}`, description: `from ${cwd}` }];
      }
    });

    // Cold single-flight refresh
    const [r1, r2] = await Promise.all([
      store1.refresh({ agentId: "claude", cwd: "/proj/a", sessionId: "sess-x" }),
      store1.refresh({ agentId: "claude", cwd: "/proj/a", sessionId: "sess-x" })
    ]);
    assert.equal(loads, 1, "concurrent refreshes for same (agent, cwd) must coalesce");
    assert.equal(loaderOpts[0].sessionId, "sess-x", "sessionId must reach the command loader for host promotion");
    assert.equal(r1.commands[0].name, "cmd-claude");
    assert.equal(r2.commands[0].name, "cmd-claude");

    // Different workspace falls back to agent-level cache marked stale
    const fallback = store1.get({ agentId: "claude", cwd: "/proj/b" });
    assert.equal(fallback.source, "fallback");
    assert.equal(fallback.stale, true);
    assert.equal(fallback.commands[0].name, "cmd-claude");

    // Live session record overrides workspace cache
    store1.record({
      sessionId: "s-1",
      agentId: "claude",
      cwd: "/proj/a",
      commands: [{ name: "live-cmd", description: "Live" }]
    });
    const live = store1.get({ sessionId: "s-1", agentId: "claude", cwd: "/proj/a" });
    assert.equal(live.source, "live");
    assert.equal(live.commands[0].name, "live-cmd");

    await cache1.flush();

    // Reload from disk in a fresh store
    const store2 = new AcpCommandStore({ cache: createCommandCacheStore({ path: cacheFile }) });
    const hydrated = store2.get({ agentId: "claude", cwd: "/proj/a" });
    assert.equal(hydrated.source, "cache");
    assert.equal(hydrated.commands[0].name, "live-cmd");

    store1.releaseSession("s-1");
    assert.equal(store1.get({ sessionId: "s-1", agentId: "claude", cwd: "/proj/a" }).source, "cache");
    store1.dispose();
    store2.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AcpSessionRuntime & AcpDirector capture available_commands_update before, after, and mid-session while isolating child sessions", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "acp-cmd-rt-"));
  try {
    const sample = [
      { name: "review", description: "Review code", input: { hint: "file or branch" } },
      { name: "verify", description: "Run verification", type: "skill" }
    ];

    // 1. Pre-response staged update
    const seenBefore = [];
    const rtBefore = new AcpSessionRuntime(
      { command: process.execPath, args: ["-e", fakeAcpScript({ timing: "before", commands: sample })], agentId: "claude" },
      { onAvailableCommands: (cmds, info) => seenBefore.push({ cmds, info }) }
    );
    try {
      await rtBefore.openSession(cwd, { waitForCommandsMs: 300 });
      assert.equal(rtBefore.availableCommands.length, 2);
      assert.equal(rtBefore.availableCommands[0].name, "review");
      assert.equal(rtBefore.availableCommands[1].kind, "skill");
      assert.equal(seenBefore[0].info.cwd, cwd);
    } finally {
      rtBefore.dispose();
    }

    // 2. Async post-response update + child session isolation via AcpDirector.fetchCommands
    const seenDirector = [];
    const director = new AcpDirector(
      {
        agents: {
          claude: {
            command: process.execPath,
            args: ["-e", fakeAcpScript({ timing: "after", delayMs: 25, commands: sample, sendChildUpdate: true })]
          }
        }
      },
      { onAvailableCommands: (cmds, info) => seenDirector.push({ cmds, info }) }
    );
    try {
      const fetched = await director.fetchCommands(cwd, "claude", { graceMs: 500 });
      assert.deepEqual(fetched.map((c) => c.name), ["review", "verify"]);
      assert.ok(!fetched.some((c) => c.name === "child-secret"), "child session updates must not leak");
      assert.equal(seenDirector.length, 1);

      // 3. Live host receives mid-session update during prompt
      const host = director.hostFor("dsh-1", "claude");
      await host.prompt("hi", cwd);
      const live = director.liveCommands("dsh-1", "claude", cwd);
      assert.deepEqual(live.map((c) => c.name), ["review", "verify", "dynamic-skill"]);
      assert.equal(live[2].kind, "skill");
    } finally {
      director.dispose();
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("createCommandsRoute enforces trust, resolves live/cache/refresh, and returns empty for non-ACP presets", async () => {
  let refreshCalls = 0;
  const store = new AcpCommandStore({
    loader: async (_cwd, agentId) => {
      refreshCalls += 1;
      return [{ name: `${agentId}-review`, description: "Review" }];
    }
  });
  let liveList = null;
  const director = {
    liveCommands: () => liveList
  };
  const ctx = {
    agents: {
      get: (sid) => (sid === "s-acp" ? { id: "s-acp", session: { header: { agentPreset: "claude", cwd: "/repo" } } } : undefined)
    }
  };
  const handler = createCommandsRoute(ctx, { director, commandStore: store, config: {} });

  // Non-loopback rejected
  const resUntrusted = createFakeRes();
  await handler({ method: "GET", url: `${COMMANDS_PATH}?agentId=claude`, headers: { host: "evil.example" }, socket: { remoteAddress: "8.8.8.8" } }, resUntrusted);
  assert.equal(resUntrusted.status, 403);

  // Non-GET rejected
  const resPost = createFakeRes();
  await handler({ ...loopbackGet(COMMANDS_PATH), method: "POST" }, resPost);
  assert.equal(resPost.status, 405);

  // Non-ACP preset returns empty cleanly
  const resStd = createFakeRes();
  await handler(loopbackGet(`${COMMANDS_PATH}?agentId=default`), resStd);
  assert.equal(resStd.status, 200);
  assert.deepEqual(resStd.json.commands, []);

  // Cold ACP preset triggers refresh
  const resCold = createFakeRes();
  await handler(loopbackGet(`${COMMANDS_PATH}?sessionId=s-acp`), resCold);
  assert.equal(resCold.status, 200);
  assert.equal(resCold.json.agentId, "claude");
  assert.equal(resCold.json.agentName, "Claude");
  assert.deepEqual(resCold.json.commands, [{ name: "claude-review", description: "Review" }]);
  assert.equal(refreshCalls, 1);

  // Subsequent hit uses cache (no extra refresh)
  const resCached = createFakeRes();
  await handler(loopbackGet(`${COMMANDS_PATH}?sessionId=s-acp`), resCached);
  assert.equal(resCached.json.source, "cache");
  assert.equal(refreshCalls, 1);

  // Live host takes precedence over cache
  liveList = [{ name: "live-only", description: "From live process" }];
  const resLive = createFakeRes();
  await handler(loopbackGet(`${COMMANDS_PATH}?sessionId=s-acp`), resLive);
  assert.equal(resLive.json.source, "live");
  assert.deepEqual(resLive.json.commands, liveList);

  // noWait=1 returns immediately on cold cache and triggers background refresh
  let bgResolve;
  let bgCalls = 0;
  const bgStore = new AcpCommandStore({
    loader: () => new Promise((resolve) => {
      bgCalls += 1;
      bgResolve = resolve;
    })
  });
  const bgHandler = createCommandsRoute(ctx, { director: { liveCommands: () => null }, commandStore: bgStore, config: {} });
  const t0 = Date.now();
  const resNoWait = createFakeRes();
  await bgHandler(loopbackGet(`${COMMANDS_PATH}?sessionId=s-acp&noWait=1`), resNoWait);
  assert.ok(Date.now() - t0 < 100, "noWait=1 must not block on cold command loader");
  assert.equal(resNoWait.status, 200);
  assert.equal(resNoWait.json.source, "none");
  assert.deepEqual(resNoWait.json.commands, []);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(bgCalls, 1, "noWait=1 must schedule background refresh");
  bgResolve([{ name: "warm-cmd", description: "Loaded in background" }]);
  await new Promise((r) => setTimeout(r, 10));
  const resAfter = createFakeRes();
  await bgHandler(loopbackGet(`${COMMANDS_PATH}?sessionId=s-acp&noWait=1`), resAfter);
  assert.equal(resAfter.json.source, "cache");
  assert.deepEqual(resAfter.json.commands.map((c) => c.name), ["warm-cmd"]);
});

test("web client registers '/' inputTrigger source, filters/ranks/sections commands & skills, and reacts to preset switch", async () => {
  const requests = [];
  const responsesByAgent = {
    claude: {
      ok: true,
      agentId: "claude",
      agentName: "Claude",
      source: "live",
      commands: [
        { name: "review", description: "Review pull request", input: { hint: "PR or path" } },
        { name: "gsd:plan", description: "Plan next phase" },
        { name: "verify", description: "Run verification loop", kind: "skill" }
      ]
    },
    codex: {
      ok: true,
      agentId: "codex",
      agentName: "Codex",
      source: "live",
      commands: [
        { name: "compact", description: "Compact context" }
      ]
    }
  };

  const client = loadClientModule({
    fetch: async (url) => {
      requests.push(String(url));
      const parsed = new URL(String(url), "http://127.0.0.1");
      const agentId = parsed.searchParams.get("agentId") || "";
      const payload = responsesByAgent[agentId] || { ok: true, commands: [], agentName: "" };
      return { ok: true, json: async () => payload };
    }
  });

  // Ranking & position filtering unit checks
  const sample = responsesByAgent.claude.commands;
  assert.deepEqual(
    Array.from(client.filterAcpCommands(sample, "plan", "leading")).map((c) => c.name),
    ["gsd:plan"],
    "segment prefix matches namespaced command"
  );
  assert.deepEqual(
    Array.from(client.filterAcpCommands(sample, "pull", "leading")).map((c) => c.name),
    [],
    "description-only text must not match (preserves DSH Enter highlight rules)"
  );
  assert.deepEqual(
    Array.from(client.filterAcpCommands(sample, "", "inline")).map((c) => c.name),
    ["gsd:plan", "verify"],
    "inline position hides hint-bearing non-skill commands while keeping skills and bare commands"
  );

  // Split sections when both commands and skills exist
  const formatted = Array.from(client.formatAcpCommandCandidates(sample, "Claude", "", "leading"));
  assert.equal(formatted[0].section, "Claude 指令");
  assert.equal(formatted[1].section, "Claude 指令");
  assert.equal(formatted[2].section, "Claude 技能");

  // Full inputTriggers source wiring
  let registered = null;
  let currentPreset = "claude";
  const presetListeners = new Set();
  const sessions = {
    list: { getSnapshot: () => ({ byId: { "s-1": { cwd: "/work/demo" }, "s-std": { cwd: "/work/demo" } } }) },
    subagentAddress: (sid) => (sid === "s-sub" ? { parent: "s-1" } : undefined),
    binding: (sid) => ({
      session: {
        projections: {
          faceOf: (key) => (key === "agentPreset"
            ? {
                getSnapshot: () => (sid === "s-1" ? currentPreset : "default"),
                subscribe: (fn) => { presetListeners.add(fn); return () => presetListeners.delete(fn); }
              }
            : undefined)
        }
      }
    })
  };
  const inputTriggers = {
    registerSource(src) {
      registered = src;
      return () => { registered = null; };
    }
  };

  const stop = client.bindAcpSlashCommands({
    get(key) {
      if (key === "inputTriggers") return inputTriggers;
      if (key === "sessions") return sessions;
      return undefined;
    }
  });
  assert.ok(registered);
  assert.equal(registered.trigger, "/");
  assert.equal(registered.name, "acp-commands");

  // Standard preset & subagent return empty without calling commands API
  assert.deepEqual(Array.from(await registered.candidates({ sessionId: "s-std" }, { query: "", position: "leading" })), []);
  assert.deepEqual(Array.from(await registered.candidates({ sessionId: "s-sub" }, { query: "", position: "leading" })), []);
  assert.equal(requests.length, 0);

  // ACP preset fetches and populates lexicon + candidates
  let lexiconNotifies = 0;
  const offLex = registered.subscribeLexicon({ sessionId: "s-1" }, () => { lexiconNotifies += 1; });
  registered.warm({ sessionId: "s-1" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(requests.length, 0, "warm must not eagerly probe commands before `/` is used");
  const cands = Array.from(await registered.candidates({ sessionId: "s-1" }, { query: "", position: "leading" }));
  assert.deepEqual(cands.map((c) => c.name), ["review", "gsd:plan", "verify"]);
  assert.deepEqual(Array.from(registered.lexicon({ sessionId: "s-1" })), ["review", "gsd:plan", "verify"]);
  assert.equal(lexiconNotifies, 1);
  assert.ok(requests[0].includes("agentId=claude"));
  assert.ok(requests[0].includes("cwd=%2Fwork%2Fdemo"));

  // Pick produces literal `/<name> ` insert (flows through normal session/prompt to ACP agent)
  assert.deepEqual({ ...registered.onPick({ candidate: cands[0] }) }, { text: "/review " });

  // Switching preset invalidates old cache, notifies lexicon, and loads new preset commands lazily
  const requestsBeforeSwitch = requests.length;
  currentPreset = "codex";
  for (const fn of presetListeners) fn();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(requests.length, requestsBeforeSwitch, "preset switch must not eagerly probe commands");
  const codexCands = Array.from(await registered.candidates({ sessionId: "s-1" }, { query: "", position: "leading" }));
  assert.deepEqual(codexCands.map((c) => c.name), ["compact"]);
  assert.equal(codexCands[0].section, "Codex 指令与技能");

  offLex();
  stop();
  assert.equal(registered, null);
});

test("Cordis apply() registers /plugins/dsh-acp-client/commands on webServer", () => {
  const routes = [];
  const disposers = [];
  const ctx = {
    effect(fn) {
      const d = fn();
      if (typeof d === "function") disposers.push(d);
    },
    inject(deps, cb) {
      if (deps.includes("webServer")) {
        cb({
          effect: (fn) => { const d = fn(); if (typeof d === "function") disposers.push(d); },
          webServer: {
            register(route) {
              routes.push(route);
              return () => {};
            }
          }
        });
      }
    }
  };
  apply(ctx, { reloadGraceMs: 0 });
  assert.ok(routes.some((r) => r.path === COMMANDS_PATH && typeof r.handler === "function"));
  for (const d of disposers) d();
});
