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

test("hostFor passes the DSH session id and shared session store to AcpHost", () => {
  const store = { get() { return undefined; }, save() {}, markFresh() {} };
  const director = new AcpDirector({ command: process.execPath, args: ["-e", "process.exit(0)"] }, { sessionStore: store });
  const host = director.hostFor("dsh-sess", "codebuddy");
  assert.equal(host.dshSessionId, "dsh-sess");
  assert.equal(host.sessionStore, store);
  assert.equal(host.agentId, "codebuddy");
  director.dispose();
});
