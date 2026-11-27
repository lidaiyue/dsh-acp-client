import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const CLIENT_PATH = join(here, "..", "lib", "client.js");

function loadClientModule({ fetchImpl } = {}) {
  let loaded;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(spec) {
          loaded = spec.factory(() => {
            throw new Error("client should not require external modules");
          });
        }
      }
    },
    console,
    fetch: fetchImpl
  };
  vm.runInNewContext(readFileSync(CLIENT_PATH, "utf8"), sandbox, { filename: CLIENT_PATH });
  return { mod: loaded };
}

test("client registers no UI slots or styles, only model directory scoping", () => {
  const { mod } = loadClientModule();
  const slotNames = [];
  const ctx = {
    slots: {
      inject(name, fn) {
        slotNames.push(name);
        return fn();
      },
      register() {
        return () => {};
      }
    },
    sessions: { binding() { return undefined; } },
    modelDirectories: {
      directoryFor() {
        return {
          store: { getSnapshot: () => ({ status: "ready", groups: [], failures: [], current: null }), subscribe: () => () => {} },
          load: async () => ({ status: "ready", groups: [], failures: [], current: null }),
          select: async () => ({ ok: true })
        };
      }
    },
    effect() {}
  };

  mod.apply(ctx);
  assert.deepEqual(slotNames, []);
  assert.equal(ctx.modelDirectories.__dshAcpCatalogScoped, true);
});

test("bindScopedModelDirectories scopes ACP presets to their own provider and hides ACP from standard", async () => {
  const { mod } = loadClientModule();
  const presets = new Map([["s-agy", "agy"], ["s-std", "standard"]]);
  const listeners = new Set();
  const baseState = {
    status: "ready",
    groups: [
      { id: "openai", models: [{ id: "gpt-5" }] },
      { id: "agy", models: [{ id: "gemini-3" }] },
      { id: "claude", models: [{ id: "claude-sonnet" }] }
    ],
    failures: [
      { id: "agy", message: "err" },
      { id: "openai", message: "err2" }
    ],
    current: { provider: "agy", model: "gemini-3" }
  };

  const selectedCalls = [];
  const ctx = {
    sessions: {
      binding(id) {
        return {
          session: {
            projections: {
              faceOf(name) {
                if (name !== "agentPreset") return undefined;
                return {
                  getSnapshot: () => presets.get(id),
                  subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); }
                };
              }
            }
          }
        };
      }
    },
    modelDirectories: {
      directoryFor() {
        return {
          store: { getSnapshot: () => baseState, subscribe: () => () => {} },
          load: async () => baseState,
          select: async (sel) => { selectedCalls.push(sel); return { ok: true }; }
        };
      }
    }
  };

  const undo = mod.bindScopedModelDirectories(ctx);
  const agyDir = ctx.modelDirectories.directoryFor("s-agy");
  const agySnap = agyDir.store.getSnapshot();
  assert.deepEqual(Array.from(agySnap.groups, (g) => g.id), ["agy"]);
  assert.deepEqual(Array.from(agySnap.failures, (f) => f.id), ["agy"]);
  assert.equal(agySnap.routable, true);
  assert.equal(agyDir.store.getSnapshot(), agySnap);

  const rejected = await agyDir.select({ provider: "openai", model: "gpt-5" });
  assert.equal(rejected.ok, false);
  const allowed = await agyDir.select({ provider: "agy", model: "gemini-3" });
  assert.equal(allowed.ok, true);
  assert.equal(selectedCalls.length, 1);

  const stdDir = ctx.modelDirectories.directoryFor("s-std");
  const stdSnap = stdDir.store.getSnapshot();
  assert.deepEqual(Array.from(stdSnap.groups, (g) => g.id), ["openai"]);
  assert.equal(stdSnap.routable, false);

  undo();
  assert.equal(ctx.modelDirectories.__dshAcpCatalogScoped, undefined);
});
