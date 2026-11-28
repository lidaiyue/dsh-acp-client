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
    URL,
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

test("parseFileUri and fileAddressFor resolve local file:// links with workspace and line anchors", () => {
  const { mod } = loadClientModule();
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  assert.deepEqual(
    clone(mod.parseFileUri("file:///Users/lucas/Documents/Projects/Personal/dsh/plugins/dsh-workbuddy/README.zh-CN.md#L125-L128")),
    { path: "/Users/lucas/Documents/Projects/Personal/dsh/plugins/dsh-workbuddy/README.zh-CN.md", line: 125 }
  );
  assert.deepEqual(
    clone(mod.parseFileUri("file:///Users/lucas/My%20Docs/catalog.js")),
    { path: "/Users/lucas/My Docs/catalog.js" }
  );
  assert.deepEqual(
    clone(mod.parseFileUri("file:///C:/Users/lucas/app.ts#L42")),
    { path: "C:/Users/lucas/app.ts", line: 42 }
  );
  assert.deepEqual(
    clone(mod.parseFileUri("file://localhost/Users/lucas/app.js:18:4")),
    { path: "/Users/lucas/app.js", line: 18 }
  );
  assert.equal(mod.parseFileUri("https://example.com/a.md"), undefined);

  assert.equal(
    mod.fileAddressFor("sess-1", "/Users/lucas/proj", "/Users/lucas/proj/lib/catalog.js"),
    "dsh-resource://file/session/sess-1/lib/catalog.js"
  );
  assert.equal(
    mod.fileAddressFor("sess-1", "/Users/lucas/proj", "/Users/lucas/other/a.md"),
    "dsh-resource://file/session/sess-1//Users/lucas/other/a.md"
  );
  assert.equal(
    mod.fileAddressFor(undefined, undefined, "/Users/lucas/other/a.md"),
    "dsh-resource://file/absolute/Users/lucas/other/a.md"
  );
});

test("bindFileLinkClicks intercepts file:// anchor clicks and opens them via sidebarRight.openResource", () => {
  const { mod } = loadClientModule();
  const opened = [];
  const listeners = new Map();
  const doc = {
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); }
  };
  const ctx = {
    get(key) {
      if (key === "sidebarRight") {
        return {
          mounted: { getSnapshot: () => "sess-1" },
          openResource(address, options) { opened.push({ address, options: options === undefined ? undefined : JSON.parse(JSON.stringify(options)) }); }
        };
      }
      if (key === "sessions") {
        return {
          list: {
            getSnapshot: () => ({
              byId: {
                "sess-1": { id: "sess-1", cwd: "/Users/lucas/Documents/Projects/Personal/dsh/plugins" }
              }
            })
          }
        };
      }
      return undefined;
    }
  };

  const dispose = mod.bindFileLinkClicks(ctx, doc);
  const click = listeners.get("click");
  assert.equal(typeof click, "function");

  const makeAnchor = (href) => ({
    tagName: "A",
    getAttribute(name) { return name === "href" ? href : null; },
    closest(sel) { return sel === "a[href]" ? this : null; }
  });

  // Clicking a nested child inside a file:// anchor with line range
  let prevented = false;
  const readmeAnchor = makeAnchor("file:///Users/lucas/Documents/Projects/Personal/dsh/plugins/dsh-workbuddy/README.zh-CN.md#L125-L128");
  click({
    button: 0,
    altKey: false,
    shiftKey: false,
    defaultPrevented: false,
    target: { parentElement: readmeAnchor },
    preventDefault() { prevented = true; }
  });
  assert.equal(prevented, true);
  assert.deepEqual(opened, [{
    address: "dsh-resource://file/session/sess-1/dsh-workbuddy/README.zh-CN.md",
    options: { params: { line: 125 } }
  }]);

  // Clicking a file:// anchor without line range
  prevented = false;
  const catalogAnchor = makeAnchor("file:///Users/lucas/Documents/Projects/Personal/dsh/plugins/dsh-workbuddy/lib/catalog.js");
  click({
    button: 0,
    altKey: false,
    shiftKey: false,
    defaultPrevented: false,
    target: catalogAnchor,
    preventDefault() { prevented = true; }
  });
  assert.equal(prevented, true);
  assert.equal(opened.length, 2);
  assert.deepEqual(opened[1], {
    address: "dsh-resource://file/session/sess-1/dsh-workbuddy/lib/catalog.js",
    options: undefined
  });

  // External https:// links and Shift+Click are left untouched
  prevented = false;
  click({
    button: 0,
    altKey: false,
    shiftKey: false,
    defaultPrevented: false,
    target: makeAnchor("https://example.com"),
    preventDefault() { prevented = true; }
  });
  assert.equal(prevented, false);
  assert.equal(opened.length, 2);

  prevented = false;
  click({
    button: 0,
    altKey: false,
    shiftKey: true,
    defaultPrevented: false,
    target: catalogAnchor,
    preventDefault() { prevented = true; }
  });
  assert.equal(prevented, false);
  assert.equal(opened.length, 2);

  dispose();
  assert.equal(listeners.has("click"), false);
});
