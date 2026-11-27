import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { listAgents } from "../lib/agents.js";
import { ACP_PRESET_PROVIDERS } from "../lib/catalog-scope.js";
import { formatToolFence } from "../lib/tool-presentation.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLIENT_PATH = join(ROOT, "lib/client.js");
const PATCH_PATH = join(ROOT, "cordis.patch.yml");

function loadClient(extraContext = {}) {
  const source = fs.readFileSync(CLIENT_PATH, "utf8");
  let factory;
  const context = {
    console,
    window: { __ModuleLoader__: { load(handoff) { factory = handoff.factory; } } },
    ...extraContext
  };
  vm.runInNewContext(source, context, { filename: "client.js" });
  return factory(() => { throw new Error("no externals needed"); });
}

test("latestSnapshotFromCode skips fences that cannot be snapshots", () => {
  const client = loadClient();
  assert.equal(client.latestSnapshotFromCode("console.log(1)"), null);
  assert.equal(client.latestSnapshotFromCode("const x = 1;\nreturn x;"), null);
  const snapshot = { toolCallId: "c1", type: "tool", title: "Bash", status: "completed", seq: 1 };
  const code = formatToolFence(snapshot);
  assert.equal(JSON.stringify(client.latestSnapshotFromCode(code)), JSON.stringify(snapshot));
});

test("forwardingProxy overrides named members and forwards the rest bound to the target", () => {
  const client = loadClient();
  const target = {
    calls: 0,
    get current() { return this.calls; },
    update() { this.calls += 1; return this.calls; },
    dispose() { return "disposed"; }
  };
  const proxy = client.forwardingProxy(target, { update: () => "overridden" });
  assert.equal(proxy.update(), "overridden");
  assert.equal(proxy.dispose(), "disposed");
  assert.equal(proxy.current, 0, "getters read from the target");
  target.refresh = function () { return this.calls; };
  assert.equal(proxy.refresh(), 0, "members added later stay visible and bound");
  assert.equal(client.forwardingProxy(null, {}), null);
});

test("client does not install a global MutationObserver and clears stores on dispose", () => {
  let observerConstructed = 0;
  const styleNode = { dataset: {}, textContent: "", isConnected: true, remove() { this.isConnected = false; } };
  const fakeDocument = {
    head: { appendChild() {} },
    createElement() { return styleNode; },
    querySelectorAll() { return []; }
  };
  const client = loadClient({
    document: fakeDocument,
    MutationObserver: class {
      constructor() { observerConstructed += 1; }
      observe() {}
      disconnect() {}
    }
  });
  let disposer;
  client.apply({
    effect(fn) { disposer = fn(); },
    inject() {},
    get() { return undefined; }
  });
  assert.equal(observerConstructed, 0, "legacy DOM MutationObserver must stay removed");
  assert.equal(typeof disposer, "function");
  client.resolveAcpFence(JSON.stringify({ type: "plan", planId: "default", title: "P", seq: 2 }), "turn:1");
  disposer();
  assert.equal(styleNode.isConnected, false);
  const afterDispose = client.resolveAcpFence(JSON.stringify({ type: "plan", planId: "default", title: "P", seq: 1 }), "turn:1");
  assert.equal(afterDispose.kind, "card", "clearing stores on dispose resets seq history");
});

test("built-in agent ids stay in sync across agents.js, catalog-scope.js, client.js, and cordis.patch.yml", () => {
  const client = loadClient();
  const expected = Object.fromEntries(listAgents().map((agent) => [agent.id, agent.provider]));
  assert.deepEqual(ACP_PRESET_PROVIDERS, expected);
  assert.deepEqual(JSON.parse(JSON.stringify(client.DEFAULT_ACP_PROVIDERS)), expected);

  const patch = fs.readFileSync(PATCH_PATH, "utf8");
  const presetIds = [...patch.matchAll(/^\s*-\s*id:\s*preset-([a-z0-9_-]+)/gm)].map((m) => m[1]);
  assert.deepEqual(presetIds, listAgents().map((agent) => agent.id));
});
