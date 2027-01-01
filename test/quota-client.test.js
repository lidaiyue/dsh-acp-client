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

test("QuotaChip click refreshes with pulse only, keeps details visible, and appends error row on failure", async () => {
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
  const requests = [];
  let pendingFetch = null;
  const depsChanged = (prev, next) => {
    if (!prev || !next || prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i++) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  };
  const mockReact = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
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
    },
    fetch: (url, init) => {
      requests.push({ url, init });
      return new Promise((resolve, reject) => {
        pendingFetch = { resolve, reject };
      });
    }
  });
  const { QuotaChip, quotaStore } = mod._quotaInternals;
  quotaStore.agy = {
    status: "ok",
    windows: [
      { kind: "5h", remainingPercent: 50, group: "Gemini", resetsAtMs: Date.now() + 3600_000 },
      { kind: "week", remainingPercent: 80, group: "Gemini", resetsAtMs: Date.now() + 86400_000 }
    ]
  };
  const textOf = (node) => {
    if (node == null || typeof node === "boolean") return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    return (node.children || []).map(textOf).join("");
  };
  const renderOnce = () => {
    stateIdx = 0;
    refIdx = 0;
    layoutIdx = 0;
    pendingLayout = [];
    portals.length = 0;
    dirty = false;
    const tree = QuotaChip({ id: "agy" });
    tree.props.ref.current = {
      getBoundingClientRect: () => ({ top: 10, bottom: 38, right: 200, width: 80, height: 28 }),
      blur: () => {}
    };
    if (portals.length > 0 && portals[0].node.props.ref) {
      portals[0].node.props.ref.current = {
        getBoundingClientRect: () => ({ width: 220, height: 64 })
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
  const makeEvent = () => {
    const calls = { preventDefault: 0, stopPropagation: 0 };
    return {
      calls,
      preventDefault: () => { calls.preventDefault += 1; },
      stopPropagation: () => { calls.stopPropagation += 1; }
    };
  };

  let tree = flushRender();
  assert.equal(tree.props["data-busy"], "false");
  assert.equal(portals.length, 0);

  // Mouse down prevents focus so tooltip won't stick open after mouse leave.
  const downEv = makeEvent();
  tree.props.onMouseDown(downEv);
  assert.deepEqual(downEv.calls, { preventDefault: 1, stopPropagation: 1 });

  // Clicking while unhovered starts forced refresh and pulses chip without opening tooltip.
  const clickEv = makeEvent();
  tree.props.onClick(clickEv);
  assert.deepEqual(clickEv.calls, { preventDefault: 1, stopPropagation: 1 });
  tree = flushRender();
  assert.equal(tree.props["data-busy"], "true");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].init.headers["x-dsh-acp-quota-refresh"], "1");
  assert.equal(portals.length, 0);
  assert.equal(tree.props.title, undefined);
  assert.match(tree.props["aria-label"], /点击刷新Antigravity额度/);

  // Hovering while refreshing keeps quota details visible without "刷新中…".
  tree.props.onMouseEnter();
  tree = flushRender();
  assert.equal(portals.length, 1);
  const busyTipText = textOf(portals[0].node);
  assert.match(busyTipText, /5h剩 50%/);
  assert.match(busyTipText, /周剩 80%/);
  assert.equal(busyTipText.includes("刷新中"), false);

  // Resolving refresh clears data-busy and renders updated numbers without "已刷新".
  pendingFetch.resolve({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      providers: {
        agy: {
          status: "ok",
          windows: [
            { kind: "5h", remainingPercent: 42, group: "Gemini", resetsAtMs: Date.now() + 3600_000 },
            { kind: "week", remainingPercent: 75, group: "Gemini", resetsAtMs: Date.now() + 86400_000 }
          ]
        }
      },
      meta: { agy: { fetchedAt: Date.now() } }
    })
  });
  await new Promise((r) => setTimeout(r, 0));
  tree = flushRender();
  assert.equal(tree.props["data-busy"], "false");
  assert.equal(portals.length, 1);
  const updatedTipText = textOf(portals[0].node);
  assert.match(updatedTipText, /5h剩 42%/);
  assert.match(updatedTipText, /周剩 75%/);
  assert.equal(updatedTipText.includes("已刷新"), false);

  // Failed refresh keeps cached quota rows and appends "刷新失败".
  tree.props.onClick(makeEvent());
  tree = flushRender();
  assert.equal(tree.props["data-busy"], "true");
  pendingFetch.reject(new Error("boom"));
  await new Promise((r) => setTimeout(r, 0));
  tree = flushRender();
  assert.equal(tree.props["data-busy"], "false");
  assert.equal(portals.length, 1);
  const failedTipText = textOf(portals[0].node);
  assert.match(failedTipText, /5h剩 42%/);
  assert.match(failedTipText, /周剩 75%/);
  assert.match(failedTipText, /刷新失败 · boom/);

  // formatQuotaRefreshFailure collapses generic errors and truncates long reasons.
  const { formatQuotaRefreshFailure } = mod._quotaInternals;
  assert.equal(formatQuotaRefreshFailure(""), "刷新失败");
  assert.equal(formatQuotaRefreshFailure("refresh failed"), "刷新失败");
  assert.equal(formatQuotaRefreshFailure("  REFRESH   FAILED "), "刷新失败");
  assert.equal(formatQuotaRefreshFailure("刷新失败"), "刷新失败");
  assert.equal(formatQuotaRefreshFailure("Claude usage HTTP 429"), "刷新失败 · Claude usage HTTP 429");
  const overlong = "x".repeat(60);
  assert.equal(formatQuotaRefreshFailure(overlong), "刷新失败 · " + "x".repeat(47) + "…");

  // CSS keeps busy pulse animation and no longer forces tooltip open on [data-busy=true].
  const source = readFileSync(new URL("../src/client.js", import.meta.url), "utf8");
  assert.match(source, /\.dsh-acp-quota-chip\[data-busy=true\][\s\S]*?animation:\s*dsh-acp-quota-pulse/);
  assert.equal(source.includes(".dsh-acp-quota-chip[data-busy=true] .dsh-acp-quota-tip"), false);
});

function makeMockStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)); },
    removeItem: (k) => { data.delete(k); },
    dump: () => Object.fromEntries(data.entries())
  };
}

function makeSimpleMockReact() {
  return {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
    memo: (fn) => fn,
    useState: (init) => [typeof init === "function" ? init() : init, () => {}],
    useEffect: () => {},
    useRef: (init) => ({ current: init })
  };
}

test("shouldShowQuotaChip handles auto/show/hide across statuses and active preset", () => {
  const mod = loadClient();
  const { shouldShowQuotaChip } = mod._quotaInternals;

  assert.equal(shouldShowQuotaChip("codex", "hide", { status: "ok" }, "codex"), false);
  assert.equal(shouldShowQuotaChip("codex", "show", { status: "signed-out" }, "standard"), true);
  assert.equal(shouldShowQuotaChip("codex", "show", undefined, "standard"), true);

  // Auto mode hides loading / signed-out / no-key when not active in current session.
  assert.equal(shouldShowQuotaChip("codex", "auto", undefined, "standard"), false);
  assert.equal(shouldShowQuotaChip("codex", "auto", { status: "signed-out" }, "standard"), false);
  assert.equal(shouldShowQuotaChip("glm", "auto", { status: "no-key" }, "standard"), false);
  assert.equal(shouldShowQuotaChip("codex", "auto", { status: "ok" }, "standard"), true);
  assert.equal(shouldShowQuotaChip("codex", "auto", { status: "error" }, "standard"), true);

  // Active session reveals even signed-out / loading cards so user can see sign-in guidance.
  assert.equal(shouldShowQuotaChip("codex", "auto", { status: "signed-out" }, "codex"), true);
  assert.equal(shouldShowQuotaChip("codex", "auto", undefined, "codex"), true);
});

test("quota visibility persists to localStorage, restores on reload, and skips hidden auto-refresh", () => {
  const localStorage = makeMockStorage();
  const mod1 = loadClient({ window: { localStorage } });
  const i1 = mod1._quotaInternals;

  assert.equal(i1.getQuotaVisibility("codex"), "auto");
  i1.setQuotaVisibility("codex", "hide");
  i1.setQuotaVisibility("glm", "show");
  assert.equal(i1.getQuotaVisibility("codex"), "hide");
  assert.equal(i1.getQuotaVisibility("glm"), "show");
  assert.equal(i1.quotaAutoRefreshSkip("codex"), true);
  assert.deepEqual(JSON.parse(localStorage.getItem("dsh-acp-client:quota-visibility:v1")), {
    codex: "hide",
    glm: "show"
  });

  // Reloading reads persisted overrides back.
  const mod2 = loadClient({ window: { localStorage } });
  const i2 = mod2._quotaInternals;
  assert.equal(i2.getQuotaVisibility("codex"), "hide");
  assert.equal(i2.getQuotaVisibility("glm"), "show");
  assert.equal(i2.getQuotaVisibility("agy"), "auto");

  i2.setAllQuotaVisibility("auto", ["codex", "glm"]);
  assert.equal(i2.getQuotaVisibility("codex"), "auto");
  assert.equal(i2.getQuotaVisibility("glm"), "auto");
  assert.equal(localStorage.getItem("dsh-acp-client:quota-visibility:v1"), null);

  i2.setAllQuotaVisibility("hide", ["codex", "agy"]);
  assert.equal(i2.getQuotaVisibility("codex"), "hide");
  assert.equal(i2.getQuotaVisibility("agy"), "hide");
});

test("cross-tab storage event unhide fetches missing quota provider", async () => {
  const listeners = new Map();
  const fetched = [];
  const localStorage = makeMockStorage({
    "dsh-acp-client:quota-visibility:v1": JSON.stringify({ codex: "hide" })
  });
  const mod = loadClient({
    window: {
      localStorage,
      addEventListener: (ev, fn) => listeners.set(ev, fn),
      removeEventListener: (ev) => listeners.delete(ev)
    },
    fetch: async (url) => {
      fetched.push(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          providers: { codex: { status: "ok", windows: [{ kind: "5h", remainingPercent: 90 }] } },
          meta: { codex: { fetchedAt: Date.now() } }
        })
      };
    }
  });
  const { AcpQuotaHeaderChips, setQuotaEnabledIds } = mod._quotaInternals;
  setQuotaEnabledIds(["codex"]);
  // Mount storage watcher by invoking hook helper directly via mock React effect execution.
  const mockReact = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
    memo: (fn) => fn,
    useState: (init) => [typeof init === "function" ? init() : init, () => {}],
    useEffect: (fn) => { fn(); },
    useRef: (init) => ({ current: init })
  };
  const mod2 = loadClient({
    require: (id) => (id === "react" ? mockReact : null),
    window: {
      localStorage,
      addEventListener: (ev, fn) => listeners.set(ev, fn),
      removeEventListener: (ev) => listeners.delete(ev)
    },
    fetch: async (url) => {
      fetched.push(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          providers: { codex: { status: "ok", windows: [{ kind: "5h", remainingPercent: 90 }] } },
          meta: { codex: { fetchedAt: Date.now() } }
        })
      };
    }
  });
  mod2._quotaInternals.setQuotaEnabledIds(["codex"]);
  mod2._quotaInternals.AcpQuotaHeaderChips({ sessionId: "s1", useProjection: () => "standard" });
  assert.equal(fetched.length, 0);
  // Another tab removes the hide override and fires storage event.
  localStorage.removeItem("dsh-acp-client:quota-visibility:v1");
  const onStorage = listeners.get("storage");
  assert.equal(typeof onStorage, "function");
  onStorage({ key: "dsh-acp-client:quota-visibility:v1" });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(fetched.some((u) => String(u).includes("providers=codex")), true);
  assert.equal(typeof AcpQuotaHeaderChips, "function");
  assert.equal(typeof setQuotaEnabledIds, "function");
});

test("slash-command fetch coalesces concurrent keystrokes while refreshing an expired cached entry", async () => {
  const requests = [];
  let pendingResolve = null;
  let aborted = 0;
  let registeredTrigger = null;
  const mod = loadClient({
    fetch: async (url, init) => {
      requests.push(url);
      if (init && init.signal) {
        init.signal.addEventListener("abort", () => { aborted += 1; }, { once: true });
      }
      if (requests.length === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, source: "fallback", agentName: "Claude", commands: [{ name: "help", description: "h" }] })
        };
      }
      return await new Promise((resolve) => { pendingResolve = resolve; });
    }
  });
  const ctx = {
    inputTriggers: {
      registerSource: (src) => {
        registeredTrigger = src;
        return () => {};
      }
    },
    sessions: {
      binding: (id) => (id === "s-cmd" ? {
        session: {
          header: { cwd: "/tmp" },
          projections: {
            faceOf: (k) => (k === "agentPreset" ? { getSnapshot: () => "claude", subscribe: () => () => {} } : undefined)
          }
        }
      } : undefined)
    },
    get(k) { return this[k]; },
    on() { return () => {}; },
    effect(fn) { fn(); }
  };
  mod.bindAcpSlashCommands(ctx);
  assert.ok(registeredTrigger);
  const session = { sessionId: "s-cmd" };
  // Initial call populates settled entry with short fallback TTL (3s).
  await registeredTrigger.candidates(session, { query: "h", position: 2 });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(requests.length, 1);

  // Force TTL expiry by advancing Date.now temporarily.
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 10_000;
    const p1 = registeredTrigger.candidates(session, { query: "h", position: 2 });
    const p2 = registeredTrigger.candidates(session, { query: "he", position: 3 });
    const p3 = registeredTrigger.candidates(session, { query: "hel", position: 4 });
    assert.equal(requests.length, 2, "concurrent keystrokes must reuse in-flight refresh");
    assert.equal(aborted, 0, "in-flight refresh must not abort itself on next keystroke");
    pendingResolve({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, source: "live", agentName: "Claude", commands: [{ name: "help", description: "h" }] })
    });
    await Promise.all([p1, p2, p3]);
  } finally {
    Date.now = realNow;
  }
});

test("AcpQuotaHeaderChips hides signed-out providers unless active or pinned, and returns null when empty", () => {
  const localStorage = makeMockStorage();
  const mockReact = makeSimpleMockReact();
  const mod = loadClient({
    window: { localStorage },
    require: (id) => (id === "react" ? mockReact : null)
  });
  const { AcpQuotaHeaderChips, setQuotaEnabledIds, quotaStore, setQuotaVisibility } = mod._quotaInternals;
  setQuotaEnabledIds(["codex", "claude", "glm"]);
  quotaStore.codex = { status: "signed-out" };
  quotaStore.claude = { status: "signed-out" };
  quotaStore.glm = { status: "no-key" };

  const renderFor = (preset) => AcpQuotaHeaderChips({
    sessionId: "s1",
    useProjection: () => preset
  });

  // All unconfigured on standard preset -> returns null (no empty container gap).
  assert.equal(renderFor("standard"), null);

  // Active signed-out preset temporarily shows its own chip.
  let tree = renderFor("codex");
  assert.deepEqual(Array.from(tree.children, (c) => c.props.id), ["codex"]);

  // Signed-in provider always shows in auto mode; pinned show overrides signed-out; hide overrides ok.
  quotaStore.claude = { status: "ok", windows: [{ kind: "5h", remainingPercent: 80 }] };
  setQuotaVisibility("glm", "show");
  tree = renderFor("standard");
  assert.deepEqual(Array.from(tree.children, (c) => c.props.id), ["claude", "glm"]);

  setQuotaVisibility("claude", "hide");
  tree = renderFor("claude");
  assert.deepEqual(Array.from(tree.children, (c) => c.props.id), ["glm"]);
});

test("AcpUpdatesPanel renders quota visibility controls and clicking Hide updates stored preference", () => {
  const localStorage = makeMockStorage();
  const mockReact = makeSimpleMockReact();
  const mod = loadClient({
    window: { localStorage },
    require: (id) => (id === "react" ? mockReact : null)
  });
  const { AcpUpdatesPanel, setQuotaEnabledIds, getQuotaVisibility, quotaStore } = mod._quotaInternals;
  setQuotaEnabledIds(["codex", "agy"]);
  quotaStore.codex = { status: "ok", windows: [{ kind: "5h", remainingPercent: 60 }] };
  quotaStore.agy = { status: "signed-out" };

  const tree = AcpUpdatesPanel({});
  const collect = (node, pred, out = []) => {
    if (!node || typeof node !== "object") return out;
    if (pred(node)) out.push(node);
    for (const c of node.children || []) collect(c, pred, out);
    return out;
  };
  const groups = collect(tree, (n) => n.props && n.props.role === "group");
  assert.equal(groups.length, 2);

  const codexButtons = collect(groups[0], (n) => n.type === "button");
  assert.deepEqual(codexButtons.map((b) => b.children.join("")), ["自动", "显示", "隐藏"]);
  assert.equal(codexButtons[0].props["data-active"], "true");

  codexButtons[2].props.onClick();
  assert.equal(getQuotaVisibility("codex"), "hide");
  assert.deepEqual(JSON.parse(localStorage.getItem("dsh-acp-client:quota-visibility:v1")), { codex: "hide" });
});

test("partitionUpdateAgentItems keeps installed, companion-active, logged-in, and pinned items primary", () => {
  const mod = loadClient();
  const { partitionUpdateAgentItems } = mod._quotaInternals;
  const items = [
    { id: "codebuddy", kind: "agent", agentId: "codebuddy", installed: true, status: "up-to-date" },
    { id: "claude-acp", kind: "agent", agentId: "claude", installed: false, status: "not-installed" },
    { id: "claude", kind: "companion", agentId: "claude", installed: true, status: "up-to-date" },
    { id: "agy", kind: "agent", agentId: "agy", installed: false, status: "not-installed" },
    { id: "glm", kind: "agent", agentId: "glm", installed: false, status: "not-installed" },
    { id: "kimi", kind: "agent", agentId: "kimi", installed: false, status: "not-installed" },
  ];
  const quotaStoreMap = {
    agy: { status: "ok", windows: [{ kind: "5h", remainingPercent: 80 }] },
    kimi: { status: "signed-out" },
  };
  const vis = { glm: "show" };
  const { primary, secondary } = partitionUpdateAgentItems(items, quotaStoreMap, (id) => vis[id] || "auto");
  assert.deepEqual(Array.from(primary, (i) => i.id), ["codebuddy", "claude-acp", "claude", "agy", "glm"]);
  assert.deepEqual(Array.from(secondary, (i) => i.id), ["kimi"]);
});

test("AcpUpdatesPanel merges quota controls into agent list and collapses uninstalled agents", async () => {
  const localStorage = makeMockStorage();
  const states = [];
  let stateIdx = 0;
  const mockReact = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
    memo: (fn) => fn,
    useState: (init) => {
      const idx = stateIdx++;
      if (!(idx in states)) states[idx] = typeof init === "function" ? init() : init;
      return [
        states[idx],
        (next) => { states[idx] = typeof next === "function" ? next(states[idx]) : next; }
      ];
    },
    useEffect: () => {},
    useRef: (init) => ({ current: init })
  };
  const mod = loadClient({
    window: { localStorage },
    require: (id) => (id === "react" ? mockReact : null),
    fetch: async (url) => {
      if (String(url).includes("/updates")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            checkedAt: 2000,
            availableCount: 0,
            items: [
              { id: "dsh-acp-client", kind: "plugin", agentId: null, name: "dsh-acp-client", installed: true, status: "up-to-date" },
              { id: "codebuddy", kind: "agent", agentId: "codebuddy", name: "CodeBuddy", installed: true, status: "up-to-date" },
              { id: "claude-acp", kind: "agent", agentId: "claude", name: "Claude ACP", installed: false, status: "not-installed" },
              { id: "claude", kind: "companion", agentId: "claude", name: "Claude Code CLI", installed: true, status: "up-to-date" },
              { id: "kimi", kind: "agent", agentId: "kimi", name: "Kimi Code CLI", installed: false, status: "not-installed" },
              { id: "doubao", kind: "agent", agentId: "doubao", name: "Doubao", installed: true, status: "up-to-date" },
            ]
          })
        };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, providers: {}, meta: {} }) };
    }
  });
  const { AcpUpdatesPanel, setQuotaEnabledIds, getQuotaVisibility, quotaStore } = mod._quotaInternals;
  setQuotaEnabledIds(["codebuddy", "claude", "kimi"]);
  quotaStore.codebuddy = { status: "ok", credits: { total: 100 } };
  quotaStore.claude = { status: "signed-out" };
  quotaStore.kimi = { status: "signed-out" };

  const render = () => {
    stateIdx = 0;
    return AcpUpdatesPanel({});
  };
  const collect = (node, pred, out = []) => {
    if (!node || typeof node !== "object") return out;
    if (pred(node)) out.push(node);
    for (const c of node.children || []) collect(c, pred, out);
    return out;
  };
  const textOf = (node) => {
    if (node == null || typeof node === "boolean") return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    return (node.children || []).map(textOf).join("");
  };

  // Trigger /updates load via Check Updates button.
  const firstTree = render();
  const checkBtn = collect(firstTree, (n) => n.type === "button" && textOf(n) === "检查更新")[0];
  assert.ok(checkBtn);
  checkBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 15));

  const collapsedTree = render();
  // Only one card list for agents (merged, no separate duplicate quota cards list).
  const cardLists = collect(collapsedTree, (n) => n.props && n.props.className === "dsh-acp-card-list");
  assert.equal(cardLists.length, 2, "plugin list + single unified agent/quota list");

  // Segmented controls appear inline only for quota-backed agent rows (codebuddy, claude-acp), not companion claude or doubao.
  const segGroups = collect(collapsedTree, (n) => n.props && n.props.role === "group");
  assert.equal(segGroups.length, 2);
  assert.deepEqual(segGroups.map((g) => g.props["aria-label"]), ["CodeBuddy", "Claude"]);

  // Uninstalled kimi is collapsed behind "展开未安装 (1)".
  assert.equal(textOf(cardLists[1]).includes("Kimi Code CLI"), false);
  const expandBtn = collect(collapsedTree, (n) => n.type === "button" && textOf(n) === "展开未安装 (1)")[0];
  assert.ok(expandBtn);

  // Clicking inline Hide on CodeBuddy persists hide preference.
  const cbButtons = collect(segGroups[0], (n) => n.type === "button");
  cbButtons[2].props.onClick();
  assert.equal(getQuotaVisibility("codebuddy"), "hide");

  // Expanding reveals uninstalled Kimi Code CLI and its inline quota toggle.
  expandBtn.props.onClick();
  const expandedTree = render();
  const expandedLists = collect(expandedTree, (n) => n.props && n.props.className === "dsh-acp-card-list");
  assert.equal(textOf(expandedLists[1]).includes("Kimi Code CLI"), true);
  assert.equal(collect(expandedTree, (n) => n.props && n.props.role === "group").length, 3);
});
