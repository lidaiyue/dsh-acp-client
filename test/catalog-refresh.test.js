import test from "node:test";
import assert from "node:assert/strict";

import { bindPresetModelWatch } from "../src/dsh/preset.js";
import { ModelCatalog } from "../src/dsh/models.js";

test("entering an ACP preset forces one catalog refresh", () => {
  const calls = [];
  const catalog = {
    refresh: (opts) => { calls.push(opts); return Promise.resolve(); },
    onChange: () => () => {},
    snapshot: () => ({ currentId: "" })
  };
  const agent = { id: "s1", model: { current: () => undefined, select: () => {} } };
  const stop = bindPresetModelWatch(agent, "codebuddy", {
    catalogs: new Map([["codebuddy", catalog]]),
    watches: new Map(),
    config: {}
  });

  assert.deepEqual(calls, [{ force: true }]);
  stop();
});

test("ModelCatalog force refresh bypasses the stale window", async () => {
  let loads = 0;
  const catalog = new ModelCatalog({
    loader: async () => {
      loads += 1;
      return { models: [{ id: "m1", name: "M1" }], currentId: "m1" };
    }
  });

  await catalog.refresh();
  assert.equal(loads, 1);

  await catalog.refresh();
  assert.equal(loads, 1, "a fresh snapshot is not re-fetched without force");

  await catalog.refresh({ force: true });
  assert.equal(loads, 2);

  catalog.dispose();
});

test("a forced refresh that finds a new model notifies list listeners", async () => {
  let size = 1;
  const seen = [];
  const catalog = new ModelCatalog({
    loader: async () => ({
      models: Array.from({ length: size }, (_, i) => ({ id: `m${i}`, name: `M${i}` })),
      currentId: "m0"
    }),
    onListChange: (snap) => seen.push(snap.models.length)
  });

  await catalog.refresh({ force: true });
  assert.deepEqual(seen, [1]);

  size = 2;
  await catalog.refresh({ force: true });
  assert.deepEqual(seen, [1, 2]);

  catalog.dispose();
});
