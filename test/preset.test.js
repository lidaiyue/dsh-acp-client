import assert from "node:assert/strict";
import test from "node:test";

import {
  DUMMY_MODEL,
  PRESET_ID,
  PROVIDER,
  hasCodeBuddySelection,
  onAgentPresetSelected,
  presetOf,
  selectAcpModel,
  selectCodeBuddyModel,
  selectStandardModel,
  shouldSelectAcpModel,
  shouldSelectCodeBuddy,
  shouldSelectStandardModel,
  workspaceOf
} from "../lib/preset.js";

/** Let async pickers settle, then run the deferred model selections. */
async function flush() {
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

function claudeAgent(selections, current = () => ({ provider: "deepseek-official", model: "deepseek-flash" })) {
  return {
    id: "session-1",
    session: { header: { agentPreset: "standard" } },
    model: {
      current,
      select: (value) => selections.push(value)
    }
  };
}

test("shouldSelectCodeBuddy when the session is on the CodeBuddy preset without a real CodeBuddy model", () => {
  assert.equal(shouldSelectCodeBuddy("startup", PRESET_ID, undefined), true);
  assert.equal(shouldSelectCodeBuddy("clear", PRESET_ID, { provider: "deepseek", model: "deepseek-chat" }), true);
  assert.equal(shouldSelectCodeBuddy("preset", PRESET_ID, { provider: "deepseek", model: "deepseek-flash" }), true);
  assert.equal(shouldSelectCodeBuddy("resume", PRESET_ID, { provider: "deepseek", model: "deepseek-chat" }), true);
  assert.equal(shouldSelectCodeBuddy("startup", PRESET_ID, { provider: PROVIDER, model: "hy4std" }), false);
  assert.equal(shouldSelectCodeBuddy("startup", PRESET_ID, { provider: PROVIDER, model: DUMMY_MODEL }), true);
  assert.equal(shouldSelectCodeBuddy("startup", "standard", undefined), false);
  assert.equal(shouldSelectCodeBuddy("preset", "standard", { provider: "deepseek", model: "deepseek-flash" }), false);
  assert.equal(hasCodeBuddySelection({ provider: PROVIDER, model: "glm-5.3" }), true);
  assert.equal(hasCodeBuddySelection({ provider: PROVIDER, model: DUMMY_MODEL }), false);
});

test("selectCodeBuddyModel records the official current model on startup", () => {
  const selections = [];
  const agent = {
    session: { header: { agentPreset: PRESET_ID, cwd: "/tmp/project" } },
    model: {
      current: () => ({ provider: "deepseek", model: "deepseek-chat" }),
      select: (value) => selections.push(value)
    }
  };
  assert.equal(selectCodeBuddyModel(agent, "startup", presetOf(agent), { currentId: "deepseek-v4.1-flash" }), true);
  assert.deepEqual(selections, [{ provider: PROVIDER, model: "deepseek-v4.1-flash" }]);
  assert.equal(workspaceOf(agent), "/tmp/project");
});

test("selectCodeBuddyModel does not overwrite an already picked CodeBuddy model", () => {
  const selections = [];
  const agent = {
    session: { header: { agentPreset: PRESET_ID } },
    model: {
      current: () => ({ provider: PROVIDER, model: "hy4std" }),
      select: (value) => selections.push(value)
    }
  };
  assert.equal(selectCodeBuddyModel(agent, "resume", PRESET_ID, { currentId: "hy4std-other" }), false);
  assert.equal(selectCodeBuddyModel(agent, "preset", PRESET_ID, { currentId: "hy4std-other" }), false);
  assert.deepEqual(selections, []);
});

test("presetOf prefers the live composed preset and session projection over the header", () => {
  const agent = {
    ctx: { id: 1 },
    session: { header: { agentPreset: "standard" } }
  };
  const composed = {
    composedPreset: (ctx) => ctx === agent.ctx ? "claude" : undefined,
    presetForSession: () => "codebuddy"
  };
  assert.equal(presetOf(agent, composed), "claude");

  const projectionOnly = {
    ctx: { id: 2 },
    session: { header: { agentPreset: "standard" } }
  };
  const projection = {
    presetForSession: (session) => session === projectionOnly.session ? "claude" : null
  };
  assert.equal(presetOf(projectionOnly, projection), "claude");

  const headerOnly = { session: { header: { agentPreset: "standard" } } };
  assert.equal(presetOf(headerOnly), "standard");
});

test("presetOf falls back to the composed preset when the header has none", () => {
  const agent = { ctx: { id: 1 }, session: { header: {} } };
  const presets = { composedPreset: (ctx) => ctx === agent.ctx ? PRESET_ID : undefined };
  assert.equal(presetOf(agent, presets), PRESET_ID);
  assert.equal(workspaceOf({ session: { header: {} } }), "");
});

test("presetOf reads agentPresets from the agent context when the service is not passed in", () => {
  const agent = {
    ctx: {
      agentPresets: {
        composedPreset: () => "claude",
        presetForSession: () => "standard"
      }
    },
    session: { header: { agentPreset: "standard" } }
  };
  assert.equal(presetOf(agent), "claude");
});

test("selectAcpModel auto-selects the Claude catalog current model when the preset is Claude", () => {
  const selections = [];
  const agent = {
    model: {
      current: () => undefined,
      select: (value) => selections.push(value)
    }
  };
  assert.equal(shouldSelectAcpModel("startup", "claude", undefined, "claude"), true);
  assert.equal(
    shouldSelectAcpModel("preset", "claude", { provider: "deepseek-official", model: "deepseek-flash" }, "claude"),
    true
  );
  assert.equal(shouldSelectAcpModel("resume", "claude", undefined, "claude"), true);
  assert.equal(shouldSelectAcpModel("startup", "codebuddy", undefined, "claude"), false);
  assert.equal(
    shouldSelectAcpModel("preset", "standard", { provider: "deepseek-official", model: "deepseek-flash" }, "claude"),
    false
  );
  assert.equal(selectAcpModel(agent, "preset", "claude", { currentId: "claude-sonnet-4-5" }), true);
  assert.deepEqual(selections, [{ provider: "claude", model: "claude-sonnet-4-5" }]);
  assert.equal(selectAcpModel(agent, "startup", "codebuddy", { currentId: "hy4std" }), true);
});

test("selectAcpModel does not overwrite an already picked Claude model", () => {
  const selections = [];
  const agent = {
    session: { header: { agentPreset: "claude" } },
    model: {
      current: () => ({ provider: "claude", model: "claude-opus-4-5" }),
      select: (value) => selections.push(value)
    }
  };
  assert.equal(selectAcpModel(agent, "resume", "claude", { currentId: "claude-sonnet-4-5" }), false);
  assert.equal(selectAcpModel(agent, "startup", "claude", { currentId: "claude-sonnet-4-5" }), false);
  assert.equal(selectAcpModel(agent, "preset", "claude", { currentId: "claude-sonnet-4-5" }), false);
  assert.deepEqual(selections, []);
});

test("onAgentPresetSelected auto-selects the catalog model after a blank-session switch to Claude", async () => {
  const selections = [];
  const agent = claudeAgent(selections);
  const watches = new Map();
  onAgentPresetSelected("session-1", "claude", {
    agents: { get: (id) => id === "session-1" ? agent : undefined },
    catalogs: new Map([["claude", { currentId: "claude-sonnet-4-5" }]]),
    watches
  });
  // The Session refuses a nested append while it publishes the preset change,
  // so the selection must not run synchronously inside that dispatch.
  assert.deepEqual(selections, []);
  await flush();
  assert.deepEqual(selections, [{ provider: "claude", model: "claude-sonnet-4-5" }]);
  assert.equal(typeof watches.get("session-1"), "function");
});

test("a Session that refuses a nested append does not swallow the auto-selection", async () => {
  const selections = [];
  let dispatching = false;
  const agent = claudeAgent(selections);
  agent.model.select = (value) => {
    if (dispatching) throw new Error("session append cannot reenter while another append is being published");
    selections.push(value);
  };
  dispatching = true;
  assert.doesNotThrow(() => onAgentPresetSelected("session-1", "claude", {
    agents: { get: () => agent },
    catalogs: new Map([["claude", { currentId: "claude-sonnet-4-5" }]])
  }));
  assert.deepEqual(selections, []);
  dispatching = false;
  await flush();
  assert.deepEqual(selections, [{ provider: "claude", model: "claude-sonnet-4-5" }]);
});

test("a newer preset switch cancels the pending deferred selection", async () => {
  const selections = [];
  const agent = claudeAgent(selections);
  const deps = {
    agents: { get: () => agent },
    watches: new Map(),
    catalogs: new Map([
      ["claude", { currentId: "claude-sonnet-4-5" }],
      ["codex", { currentId: "gpt-5-codex" }]
    ])
  };
  onAgentPresetSelected("session-1", "claude", deps);
  onAgentPresetSelected("session-1", "codex", deps);
  await flush();
  assert.deepEqual(selections, [{ provider: "codex", model: "gpt-5-codex" }]);
});

test("onAgentPresetSelected does not switch the model for a non-ACP preset", () => {
  const selections = [];
  const agent = {
    id: "session-1",
    session: { header: { agentPreset: "standard" } },
    model: {
      current: () => ({ provider: "deepseek-official", model: "deepseek-flash" }),
      select: (value) => selections.push(value)
    }
  };
  onAgentPresetSelected("session-1", "standard", {
    agents: { get: (id) => id === "session-1" ? agent : undefined },
    catalogs: new Map([["claude", { currentId: "claude-sonnet-4-5" }]])
  });
  assert.deepEqual(selections, []);
});

test("onAgentPresetSelected is a no-op when the agent is not live", () => {
  const catalogs = new Map([["claude", { currentId: "claude-sonnet-4-5" }]]);
  const stop = onAgentPresetSelected("missing", "claude", {
    agents: { get: () => undefined },
    catalogs
  });
  assert.equal(typeof stop, "function");
});

test("onAgentPresetSelected waits for the Claude catalog when it is still empty and refreshes it", async () => {
  const selections = [];
  const listeners = [];
  const refreshes = [];
  const catalog = {
    currentId: "",
    snapshot() { return { models: [], currentId: this.currentId }; },
    onChange(fn) { listeners.push(fn); return () => {}; },
    scheduleRefresh() { refreshes.push(true); }
  };
  const agent = claudeAgent(selections);
  onAgentPresetSelected("session-1", "claude", {
    agents: { get: () => agent },
    catalogs: new Map([["claude", catalog]])
  });
  assert.deepEqual(selections, []);
  // An empty catalog is loaded without waiting for the model picker to open.
  assert.deepEqual(refreshes, [true]);
  catalog.currentId = "claude-sonnet-4-5";
  listeners[0]();
  assert.deepEqual(selections, []);
  await flush();
  assert.deepEqual(selections, [{ provider: "claude", model: "claude-sonnet-4-5" }]);
});


test("shouldSelectStandardModel is true only when a non-ACP preset is still on an ACP model", () => {
  assert.equal(shouldSelectStandardModel("standard", { provider: "claude", model: "sonnet" }), true);
  assert.equal(shouldSelectStandardModel("ptc", { provider: "codex", model: "gpt-5" }), true);
  assert.equal(shouldSelectStandardModel("standard", { provider: "deepseek-official", model: "flash" }), false);
  assert.equal(shouldSelectStandardModel("claude", { provider: "claude", model: "sonnet" }), false);
  assert.equal(shouldSelectStandardModel("standard", undefined), false);
});

test("onAgentPresetSelected auto-selects an ordinary model when switching back to standard", async () => {
  const selections = [];
  let current = { provider: "claude", model: "sonnet" };
  const agent = {
    id: "session-1",
    session: { header: { agentPreset: "claude" } },
    model: {
      current: () => current,
      select: (value) => { current = value; selections.push(value); }
    }
  };
  onAgentPresetSelected("session-1", "standard", {
    agents: { get: (id) => id === "session-1" ? agent : undefined },
    ordinaryPicker: () => ({ provider: "deepseek-official", model: "deepseek-flash", reasoningEffort: "high" })
  });
  // A synchronous picker still selects on a later macrotask, outside the
  // preset dispatch.
  assert.deepEqual(selections, []);
  await flush();
  assert.deepEqual(selections, [{ provider: "deepseek-official", model: "deepseek-flash", reasoningEffort: "high" }]);
});

test("onAgentPresetSelected auto-selects an ordinary model for other official presets and waits for an async picker", async () => {
  const selections = [];
  let current = { provider: "codebuddy", model: "hy4std" };
  const agent = {
    id: "session-1",
    model: {
      current: () => current,
      select: (value) => { current = value; selections.push(value); }
    }
  };
  onAgentPresetSelected("session-1", "ptc", {
    agents: { get: () => agent },
    ordinaryPicker: async () => ({ provider: "zai", model: "glm-5.4" })
  });
  assert.deepEqual(selections, []);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(selections, []);
  await flush();
  assert.deepEqual(selections, [{ provider: "zai", model: "glm-5.4" }]);
  assert.equal(selectStandardModel(agent, "preset", "ptc", { provider: "zai", model: "glm-5.4" }), false);
});
