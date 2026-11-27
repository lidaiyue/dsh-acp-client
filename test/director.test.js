import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { processKey } from "../lib/agents.js";
import { CodeBuddyAdapter } from "../lib/adapter.js";
import { AcpDirector } from "../lib/director.js";
import { ModelCatalog } from "../lib/models.js";

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, "fake-agent.mjs");

function fakeConfig(env = {}, extras = {}) {
  return {
    command: process.execPath,
    args: [FAKE],
    env,
    ...extras
  };
}

async function withWorkspace(fn) {
  const dir = await mkdtemp(join(tmpdir(), "dsh-acp-director-"));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test("two DSH sessions and two agents never share a host or launch config", () => {
  const director = new AcpDirector(fakeConfig({}, {
    agents: {
      claude: { command: process.execPath, args: [FAKE, "--unused-claude"] },
      codex: { command: "/usr/bin/true", args: [] }
    }
  }));
  const aCode = director.hostFor("a");
  const bCode = director.hostFor("b", "codebuddy");
  const aClaude = director.hostFor("a", "claude");
  const aCodeAgain = director.hostFor("a", "codebuddy");
  assert.notEqual(aCode, bCode);
  assert.notEqual(aCode, aClaude);
  assert.equal(aCode, aCodeAgain);
  assert.equal(aCode.command, process.execPath);
  assert.equal(aClaude.command, process.execPath);
  assert.deepEqual(aClaude.args, [FAKE, "--unused-claude"]);
  assert.equal(director.hostFor("a", "codex").command, "/usr/bin/true");
  assert.equal(processKey("a", "claude"), "a::claude");
  director.dispose();
});

test("release disposes every agent process for that DSH session only", () => {
  const director = new AcpDirector(fakeConfig({}, {
    agents: { claude: { command: process.execPath, args: [FAKE] } }
  }));
  const keep = director.hostFor("keep", "codebuddy");
  const dropCode = director.hostFor("drop", "codebuddy");
  const dropClaude = director.hostFor("drop", "claude");
  director.release("drop");
  assert.notEqual(director.hostFor("drop", "codebuddy"), dropCode);
  assert.notEqual(director.hostFor("drop", "claude"), dropClaude);
  assert.equal(director.hostFor("keep", "codebuddy"), keep);
  director.dispose();
});

test("listModels is split by provider catalog", async () => {
  const claude = new ModelCatalog();
  const codebuddy = new ModelCatalog();
  claude.apply({
    models: [{ id: "claude-sonnet-4-5", name: "Sonnet" }],
    currentId: "claude-sonnet-4-5"
  });
  codebuddy.apply({
    models: [{ id: "hy4std", name: "Hy4" }, { id: "glm-5.3", name: "GLM" }],
    currentId: "hy4std"
  });
  const adapter = new CodeBuddyAdapter({
    catalogs: new Map([["claude", claude], ["codebuddy", codebuddy]])
  });
  const claudeModels = await adapter.listModels("claude");
  const buddyModels = await adapter.listModels("codebuddy");
  assert.deepEqual(claudeModels.map((model) => model.id), ["claude-sonnet-4-5"]);
  assert.equal(claudeModels[0].provider, "claude");
  assert.deepEqual(buddyModels.map((model) => model.id), ["hy4std", "glm-5.3"]);
  assert.deepEqual(await adapter.listModels("codex"), []);
  const resolved = await adapter.resolveModel("claude", "claude-sonnet-4-5");
  assert.equal(resolved.name, "Sonnet");
  assert.equal(resolved.provider, "claude");
});

test("fetchCatalog uses the requested agent's launch, not a shared host config", async () => {
  await withWorkspace(async (dir) => {
    const director = new AcpDirector(fakeConfig());
    const created = await director.fetchCatalog(dir, "codebuddy");
    assert.equal(typeof created.sessionId, "string");
    assert.notEqual(created.sessionId, "");
    director.dispose();
  });
});

test("fetchCatalog reuses an already live host sessionResult without spawning a new process", async () => {
  await withWorkspace(async (dir) => {
    const director = new AcpDirector(fakeConfig());
    try {
      const host = director.hostFor("live-sess", "codebuddy");
      const first = await host.openSession(dir);
      const pidBefore = host.child.pid;
      const fromLive = await director.fetchCatalog(dir, "codebuddy");
      assert.equal(fromLive, first);
      assert.equal(host.child.pid, pidBefore);
    } finally {
      director.dispose();
    }
  });
});

import { createAgentsRoute, createModeRoute, MODE_PATH, AGENTS_PATH } from "../lib/permission-route.js";
import { listAgents } from "../lib/agents.js";

test("hostFor passes the DSH session id and shared session store to AcpHost", () => {
  const store = { get() { return undefined; }, save() {}, markFresh() {} };
  const director = new AcpDirector({ command: process.execPath, args: ["-e", "process.exit(0)"] }, { sessionStore: store });
  const host = director.hostFor("dsh-sess", "codebuddy");
  assert.equal(host.dshSessionId, "dsh-sess");
  assert.equal(host.sessionStore, store);
  assert.equal(host.agentId, "codebuddy");
  director.dispose();
});

test("evictIdle disposes inactive hosts while keeping busy or fresh ones", () => {
  const director = new AcpDirector(fakeConfig(), { idleTtlMs: 1000 });
  const stale = director.hostFor("s-stale", "codebuddy");
  const fresh = director.hostFor("s-fresh", "codebuddy");
  const busy = director.hostFor("s-busy", "codebuddy");
  stale.lastActivityAt = 100;
  fresh.lastActivityAt = 1900;
  busy.lastActivityAt = 100;
  busy.busy = true;
  assert.equal(director.evictIdle(2000), 1);
  assert.equal(director.hosts.has(processKey("s-stale", "codebuddy")), false);
  assert.equal(director.hosts.has(processKey("s-fresh", "codebuddy")), true);
  assert.equal(director.hosts.has(processKey("s-busy", "codebuddy")), true);
  director.dispose();
});

test("mode route and agents route serve same-origin GET/POST and block cross-site", async () => {
  const catalog = new ModelCatalog();
  catalog.apply({
    models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon" }],
    currentId: "gemini-4-neon",
    mode: {
      id: "mode",
      currentValue: "default",
      options: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }]
    }
  });
  const director = new AcpDirector(fakeConfig(), { idleTtlMs: 0 });
  const catalogs = new Map([["agy", catalog]]);
  const modeHandler = createModeRoute({ director, catalogs });
  const agentsHandler = createAgentsRoute();

  function runRoute(handler, { method = "GET", url = "/", headers = {}, body = "" } = {}) {
    return new Promise((resolve) => {
      const listeners = {};
      const req = {
        method,
        url,
        headers: { host: "127.0.0.1:3080", ...headers },
        on(ev, fn) { (listeners[ev] ||= []).push(fn); },
        off(ev, fn) { listeners[ev] = (listeners[ev] || []).filter((f) => f !== fn); }
      };
      const res = {
        status: 0,
        body: "",
        writeHead(status) { this.status = status; },
        end(payload) { this.body = String(payload || ""); resolve({ status: this.status, json: JSON.parse(this.body) }); }
      };
      handler(req, res);
      if (method === "POST") {
        if (body) for (const fn of [...(listeners.data || [])]) fn(Buffer.from(body));
        for (const fn of [...(listeners.end || [])]) fn();
      }
    });
  }

  const agentsRes = await runRoute(agentsHandler, { method: "GET", url: AGENTS_PATH });
  assert.equal(agentsRes.status, 200);
  assert.deepEqual(agentsRes.json.agents.map((a) => a.id), listAgents().map((a) => a.id));

  const getRes = await runRoute(modeHandler, { method: "GET", url: `${MODE_PATH}?sessionId=s1&agentId=agy` });
  assert.equal(getRes.status, 200);
  assert.equal(getRes.json.mode.currentValue, "default");

  const crossSite = await runRoute(modeHandler, {
    method: "POST",
    url: MODE_PATH,
    headers: { "sec-fetch-site": "cross-site", "content-type": "application/json" },
    body: JSON.stringify({ sessionId: "s1", agentId: "agy", modeId: "plan" })
  });
  assert.equal(crossSite.status, 403);

  const postRes = await runRoute(modeHandler, {
    method: "POST",
    url: MODE_PATH,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: "s1", agentId: "agy", modeId: "plan" })
  });
  assert.equal(postRes.status, 200);
  assert.equal(postRes.json.mode.currentValue, "plan");
  assert.equal(director.modeFor("s1", "agy"), "plan");
  director.dispose();
  catalog.dispose();
});
