import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

function loadClient(overrides = {}) {
  const source = readFileSync(new URL("../src/client.js", import.meta.url), "utf8");
  let loaded;
  const noop = () => {};
  const defaultDocument = {
    visibilityState: "visible",
    body: {},
    head: { appendChild: noop },
    createElement: () => ({ dataset: {}, isConnected: false, remove: noop }),
    addEventListener: noop,
    removeEventListener: noop
  };
  const defaultWindow = {
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: noop,
    removeEventListener: noop
  };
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
    document: overrides.document ? { ...defaultDocument, ...overrides.document } : defaultDocument,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    window: {
      ...(overrides.window ? { ...defaultWindow, ...overrides.window } : defaultWindow),
      __ModuleLoader__: {
        load(definition) {
          loaded = definition.factory(overrides.require ?? (() => null));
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

test("client loads complete agy quota in a single shot without pending polling", async () => {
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
          providers: {
            agy: {
              status: "ok",
              windows: [
                { kind: "week", remainingPercent: 45, group: "Gemini" },
                { kind: "5h", remainingPercent: 53, group: "Gemini" }
              ]
            }
          },
          meta: { agy: { fetchedAt: Date.now() } }
        })
      };
    }
  });
  const { loadQuotaOne, quotaStore, quotaRefreshError } = mod._quotaInternals;
  assert.equal("quotaPending" in mod._quotaInternals, false);
  assert.equal("pendingQuotaIds" in mod._quotaInternals, false);

  await loadQuotaOne("agy", true);
  assert.equal(requests[0].init.headers["x-dsh-acp-quota-refresh"], "1");
  assert.equal(quotaStore.agy.status, "ok");
  assert.deepEqual(Array.from(quotaStore.agy.windows, (w) => [w.kind, w.remainingPercent]), [
    ["week", 45],
    ["5h", 53]
  ]);

  fail = true;
  await loadQuotaOne("agy", true);
  assert.equal(quotaStore.agy.status, "ok");
  assert.equal(quotaStore.agy.windows[0].remainingPercent, 45);
  assert.equal(quotaRefreshError.agy, "network down");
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
        meta: { claude: { fetchedAt: Date.now() } }
      })
    })
  });
  const internals = signedOutMod._quotaInternals;
  await internals.loadQuotaOne("claude", false);
  assert.equal(internals.quotaStore.claude.status, "signed-out");
  assert.equal(internals.quotaAutoRefreshSkip("claude"), true);
});

test("computeQuotaTipPosition aligns under chip and clamps to viewport edges", () => {
  const mod = loadClient();
  const { computeQuotaTipPosition } = mod._quotaInternals;

  assert.deepEqual(
    { ...computeQuotaTipPosition({ top: 10, bottom: 38, right: 1252 }, { width: 220, height: 64 }, 1280, 800) },
    { top: 44, right: 28 }
  );
  // Right edge clamp when chip extends past viewport
  assert.deepEqual(
    { ...computeQuotaTipPosition({ top: 10, bottom: 38, right: 1278 }, { width: 220, height: 64 }, 1280, 800) },
    { top: 44, right: 8 }
  );
  // Left edge clamp on narrow viewport
  assert.deepEqual(
    { ...computeQuotaTipPosition({ top: 10, bottom: 38, right: 100 }, { width: 220, height: 64 }, 300, 800) },
    { top: 44, right: 72 }
  );
  // Bottom edge flips above chip when there is room above
  assert.deepEqual(
    { ...computeQuotaTipPosition({ top: 750, bottom: 778, right: 1252 }, { width: 220, height: 64 }, 1280, 800) },
    { top: 680, right: 28 }
  );
});

test("QuotaChip portals tooltip to document.body above code blocks on hover and closes on leave", async () => {
  const body = { tag: "BODY" };
  const portals = [];
  const states = [];
  const refs = [];
  const layoutEntries = [];
  let pendingLayout = [];
  let stateIdx = 0;
  let refIdx = 0;
  let layoutIdx = 0;
  let dirty = false;
  let tipRect = { width: 220, height: 64 };
  const depsChanged = (prev, next) => {
    if (!prev || !next || prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i++) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  };
  const mockReact = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    memo: (fn) => fn,
    useState: (init) => {
      const idx = stateIdx++;
      if (!(idx in states)) states[idx] = typeof init === "function" ? init() : init;
      return [
        states[idx],
        (next) => {
          const val = typeof next === "function" ? next(states[idx]) : next;
          if (!Object.is(states[idx], val)) {
            states[idx] = val;
            dirty = true;
          }
        }
      ];
    },
    useRef: (init) => {
      const idx = refIdx++;
      if (!(idx in refs)) refs[idx] = { current: init };
      return refs[idx];
    },
    useEffect: () => {},
    useLayoutEffect: (fn, deps) => {
      const idx = layoutIdx++;
      const prev = layoutEntries[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        pendingLayout.push({ idx, fn, deps });
      }
    }
  };
  const mockReactDOM = {
    createPortal: (node, container) => {
      const entry = { __portal: true, node, container };
      portals.push(entry);
      return entry;
    }
  };
  const mod = loadClient({
    document: { body },
    window: { innerWidth: 1280, innerHeight: 800 },
    require: (id) => {
      if (id === "react") return mockReact;
      if (id === "react-dom") return mockReactDOM;
      return null;
    }
  });
  const { QuotaChip, quotaStore } = mod._quotaInternals;
  quotaStore.agy = {
    status: "ok",
    windows: [
      { kind: "5h", remainingPercent: 36.8, group: "Gemini", resetsAtMs: Date.now() + 3600_000 },
      { kind: "week", remainingPercent: 41.5, group: "Gemini", resetsAtMs: Date.now() + 86400_000 }
    ]
  };
  const chipRect = { top: 10, bottom: 38, right: 100, width: 80, height: 28 };
  const renderOnce = () => {
    stateIdx = 0;
    refIdx = 0;
    layoutIdx = 0;
    pendingLayout = [];
    portals.length = 0;
    dirty = false;
    const tree = QuotaChip({ id: "agy" });
    tree.props.ref.current = {
      getBoundingClientRect: () => chipRect,
      blur: () => {}
    };
    if (portals.length > 0 && portals[0].node.props.ref) {
      portals[0].node.props.ref.current = {
        getBoundingClientRect: () => tipRect
      };
    }
    return tree;
  };
  const flushRender = () => {
    let tree;
    for (let i = 0; i < 4; i++) {
      tree = renderOnce();
      const batch = pendingLayout;
      for (const item of batch) {
        const prev = layoutEntries[item.idx];
        if (prev && typeof prev.cleanup === "function") prev.cleanup();
        const cleanup = item.fn();
        layoutEntries[item.idx] = { deps: item.deps, cleanup };
      }
      if (!dirty) break;
    }
    return tree;
  };

  let tree = flushRender();
  assert.equal(portals.length, 0);

  // First render on hover before layout effect starts hidden without unmeasured coords.
  tree.props.onMouseEnter();
  renderOnce();
  assert.equal(portals.length, 1);
  assert.equal(portals[0].node.props.style.visibility, "hidden");

  // Layout effect measures tipRect (220px wide near left edge) and clamps right edge.
  tree = flushRender();
  assert.equal(portals.length, 1);
  assert.equal(portals[0].container, body);
  assert.equal(portals[0].node.props.className, "dsh-acp-quota-tip");
  assert.equal(portals[0].node.props["data-portal"], "true");
  assert.equal(portals[0].node.props.style.top, "44px");
  assert.equal(portals[0].node.props.style.right, "1052px");
  assert.equal(portals[0].node.props.style.visibility, undefined);

  // Updating data while hovered re-runs layout effect and re-clamps for wider tooltip.
  tipRect = { width: 320, height: 64 };
  quotaStore.agy = {
    status: "ok",
    windows: [
      { kind: "5h", remainingPercent: 12.3, group: "Gemini", resetsAtMs: Date.now() + 3600_000 },
      { kind: "week", remainingPercent: 41.5, group: "Gemini", resetsAtMs: Date.now() + 86400_000 }
    ]
  };
  tree = flushRender();
  assert.equal(portals[0].node.props.style.right, "952px");

  // Leaving closes portal and resets tipPos so reopening starts hidden again.
  tree.props.onMouseLeave();
  tree = flushRender();
  assert.equal(portals.length, 0);

  tree.props.onMouseEnter();
  renderOnce();
  assert.equal(portals.length, 1);
  assert.equal(portals[0].node.props.style.visibility, "hidden");
});

test("quota tooltip portal CSS uses fixed positioning with high z-index", () => {
  const source = readFileSync(new URL("../src/client.js", import.meta.url), "utf8");
  assert.match(source, /\.dsh-acp-quota-tip\[data-portal=true\][\s\S]*?position:\s*fixed/);
  assert.match(source, /\.dsh-acp-quota-tip\[data-portal=true\][\s\S]*?z-index:\s*1200/);
});
