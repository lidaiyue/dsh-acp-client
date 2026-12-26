import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

function loadClient(overrides = {}) {
  const source = readFileSync(new URL("../src/client.js", import.meta.url), "utf8");
  let loaded;
  const noop = () => {};
  const sandbox = {
    console,
    Date,
    Math,
    Number,
    Object,
    Array,
    Set,
    Promise,
    Error,
    Intl,
    JSON,
    encodeURIComponent,
    decodeURIComponent,
    isFinite,
    fetch: overrides.fetch ?? (async () => ({ ok: true, status: 200, json: async () => ({ ok: true, providers: {}, meta: {} }) })),
    document: {
      visibilityState: "visible",
      head: { appendChild: noop },
      createElement: () => ({ dataset: {}, isConnected: false, remove: noop }),
      addEventListener: noop,
      removeEventListener: noop
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    window: {
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      __ModuleLoader__: {
        load(definition) {
          loaded = definition.factory(() => null);
        }
      }
    }
  };
  vm.runInNewContext(source, sandbox, { filename: "client.js" });
  return loaded;
}

test("quota chips only show enabled, healthy ACP presets", async () => {
  const mod = loadClient({
    fetch: async (url) => {
      assert.equal(url, "/plugins/dsh-acp-client/presets");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          available: true,
          presets: [
            { id: "standard" },
            { id: "codex" },
            { id: "claude", broken: "missing command" },
            { id: "grok" },
            { id: "qianwen" },
            { id: "custom-agent" }
          ]
        })
      };
    }
  });
  await mod._quotaInternals.refreshQuotaEnabledIds();
  assert.deepEqual(Array.from(mod._quotaInternals.quotaEnabledIds()), ["codex", "grok", "qianwen"]);
});

test("quota chips fall back to all mapped agents when host preset roster is unavailable", async () => {
  const mod = loadClient({
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, available: false, presets: [] })
    })
  });
  await mod._quotaInternals.refreshQuotaEnabledIds();
  assert.deepEqual(Array.from(mod._quotaInternals.quotaEnabledIds()), [
    "codebuddy", "claude", "codex", "grok", "agy", "kimi", "glm", "minimax", "qianwen"
  ]);
});

test("client quota loading uses the ACP route, force header, and preserves ok data on failure", async () => {
  const requests = [];
  let fail = false;
  const mod = loadClient({
    fetch: async (url, init) => {
      requests.push({ url, init });
      if (fail) throw new Error("network down");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          providers: { codex: { status: "ok", windows: [{ kind: "week", remainingPercent: 50 }] } },
          meta: { codex: { fetchedAt: Date.now() } }
        })
      };
    }
  });
  const { loadQuotaOne, quotaStore, quotaRefreshError, formatQuotaRemain } = mod._quotaInternals;
  await loadQuotaOne("codex", false);
  assert.equal(requests[0].url.startsWith("/plugins/dsh-acp-client/quota/status?providers=codex"), true);
  assert.equal(quotaStore.codex.status, "ok");
  assert.equal(quotaStore.codex.windows[0].remainingPercent, 50);

  fail = true;
  await loadQuotaOne("codex", true);
  assert.equal(requests[1].init.headers["x-dsh-acp-quota-refresh"], "1");
  assert.equal(quotaStore.codex.status, "ok");
  assert.equal(quotaStore.codex.windows[0].remainingPercent, 50);
  assert.equal(quotaRefreshError.codex, "network down");
  assert.equal(formatQuotaRemain(500), "即将重置");
});

test("agy quota display drops the Claude third-party group and matches codex/glm rows", () => {
  const mod = loadClient();
  const { displayQuotaWindows } = mod._quotaInternals;
  const agy = displayQuotaWindows([
    { kind: "week", remainingPercent: 95.3, group: "Gemini" },
    { kind: "5h", remainingPercent: 83, group: "Gemini" },
    { kind: "week", remainingPercent: 100, group: "Claude and GPT" },
    { kind: "5h", remainingPercent: 100, group: "Claude and GPT" },
  ], "agy");
  assert.deepEqual(Array.from(agy, (item) => [item.kind, item.remainingPercent, "group" in item]), [
    ["5h", 83, false],
    ["week", 95.3, false],
  ]);
  // 仅剩 Claude 组时不展示任何行；其他 provider 保持原样。
  assert.deepEqual(displayQuotaWindows([
    { kind: "week", remainingPercent: 100, group: "Claude and GPT" },
  ], "agy"), []);
  const codex = [
    { kind: "5h", remainingPercent: 60 },
    { kind: "week", remainingPercent: 87.5 },
  ];
  assert.deepEqual(displayQuotaWindows(codex, "codex"), codex);

  const { primaryQuotaWindow } = mod._quotaInternals;
  assert.equal(primaryQuotaWindow([
    { kind: "week", remainingPercent: 10, group: "Other" },
    { kind: "week", remainingPercent: 60, group: "Gemini" },
    { kind: "5h", remainingPercent: 80, group: "Gemini" },
  ], "agy").remainingPercent, 60);
  assert.equal(primaryQuotaWindow([
    { kind: "week", remainingPercent: 10, group: "Claude and GPT" },
  ], "agy"), undefined);
});

test("running-session tracking refreshes every stopped session provider even while others keep running", () => {
  const mod = loadClient();
  const { buildRunningSessionsSignature, parseRunningSessions, quotaRefreshTargets } = mod._quotaInternals;
  const signature = buildRunningSessionsSignature({
    ids: ["s2", "s1"],
    byId: {
      s1: { running: true, projectionValues: { agentPreset: "codebuddy" } },
      s2: { running: true, projectionValues: {} },
      s3: { running: false, projectionValues: { agentPreset: "codex" } },
      s4: { running: true, projectionValues: { agentPreset: "agy" } }
    }
  });
  assert.equal(signature, "s1\tcodebuddy\ns2\t\ns4\tagy");
  const parsed = parseRunningSessions(signature);
  assert.deepEqual(Array.from(parsed.entries, (entry) => entry.id), ["s1", "s2", "s4"]);
  assert.deepEqual(Array.from(parsed.presets), ["codebuddy", "agy"]);
  assert.equal(parsed.unknown, 1);
  assert.equal(buildRunningSessionsSignature({ ids: [], byId: {} }), "");
  assert.deepEqual(Array.from(parseRunningSessions("").entries), []);

  const ids = ["codebuddy", "codex", "agy"];
  assert.deepEqual(Array.from(quotaRefreshTargets(["codebuddy"], ids, () => false)), ["codebuddy"]);
  assert.deepEqual(Array.from(quotaRefreshTargets(["codex"], ids, (id) => id === "codex")), []);
  assert.deepEqual(Array.from(quotaRefreshTargets(["", "codebuddy"], ids, (id) => id === "codex")), ["codebuddy", "agy"]);
});

test("client keeps polling pending providers until CLI fills in", async () => {
  let calls = 0;
  const mod = loadClient({
    fetch: async () => {
      calls++;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          providers: { agy: { status: "ok", windows: [{ kind: "week", remainingPercent: 50 }] } },
          meta: { agy: { fetchedAt: Date.now(), pending: calls === 1 } }
        })
      };
    }
  });
  const { loadQuotaOne, pendingQuotaIds, quotaPending, quotaStore } = mod._quotaInternals;
  await loadQuotaOne("agy", false);
  assert.equal(quotaStore.agy.windows[0].remainingPercent, 50);
  assert.equal(quotaPending.agy, true);
  assert.deepEqual(Array.from(pendingQuotaIds(["agy", "codex"])), ["agy"]);

  await loadQuotaOne("agy", false);
  assert.equal(quotaPending.agy, false);
  assert.deepEqual(Array.from(pendingQuotaIds(["agy", "codex"])), []);
});

test("client picks active running providers for turn-end refresh and skips stable signed-out", async () => {
  const mod = loadClient();
  const { resolveActiveQuotaIds } = mod._quotaInternals;
  const ids = ["codex", "claude", "agy"];
  const activeIdsFor = (state) => Array.from(resolveActiveQuotaIds(ids, state));
  assert.deepEqual(activeIdsFor({
    hasRunningSignal: true, runningFromSessions: true, sessionRunning: false,
    unknownRunning: 0, runningPresets: ["codex"], currentPreset: null,
  }), ["codex"]);
  assert.deepEqual(activeIdsFor({
    hasRunningSignal: true, runningFromSessions: false, sessionRunning: true,
    unknownRunning: 0, runningPresets: [], currentPreset: "claude",
  }), ["claude"]);
  assert.deepEqual(activeIdsFor({
    hasRunningSignal: true, runningFromSessions: false, sessionRunning: true,
    unknownRunning: 0, runningPresets: [], currentPreset: null,
  }), ids);
  assert.deepEqual(activeIdsFor({
    hasRunningSignal: true, runningFromSessions: true, sessionRunning: false,
    unknownRunning: 1, runningPresets: ["codex"], currentPreset: null,
  }), ids);
  assert.deepEqual(activeIdsFor({
    hasRunningSignal: true, runningFromSessions: true, sessionRunning: false,
    unknownRunning: 0, runningPresets: ["standard"], currentPreset: null,
  }), []);
  assert.deepEqual(activeIdsFor({
    hasRunningSignal: false, runningFromSessions: false, sessionRunning: false,
    unknownRunning: 0, runningPresets: [], currentPreset: null,
  }), ids);

  const signedOutMod = loadClient({
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        providers: { claude: { status: "signed-out" } },
        meta: { claude: { fetchedAt: Date.now(), pending: false } }
      })
    })
  });
  const internals = signedOutMod._quotaInternals;
  await internals.loadQuotaOne("claude", false);
  assert.equal(internals.quotaStore.claude.status, "signed-out");
  assert.equal(internals.quotaAutoRefreshSkip("claude"), true);
});
