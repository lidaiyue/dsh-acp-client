import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { formatToolFence, formatFence, snapshotOf, planSnapshot, elicitationSnapshot, FENCE_LANGS } from "../lib/tool-presentation.js";

const CLIENT_PATH = join(dirname(fileURLToPath(import.meta.url)), "../lib/client.js");

function mockReact() {
  return {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children };
    },
    useState(init) {
      return [typeof init === "function" ? init() : init, () => {}];
    },
    useEffect() {},
    useLayoutEffect() {},
    useRef(init) {
      return { current: init === undefined ? null : init };
    }
  };
}

function loadFactory() {
  const source = fs.readFileSync(CLIENT_PATH, "utf8");
  let factory;
  const context = {
    console,
    window: {
      __ModuleLoader__: {
        load(handoff) {
          factory = handoff.factory;
        }
      }
    }
  };
  vm.runInNewContext(source, context, { filename: "client.js" });
  if (typeof factory !== "function") throw new Error("client.js did not register a module factory");
  return factory;
}

const factory = loadFactory();

function loadClient({ react = mockReact(), reactDom = null, primitives = null } = {}) {
  return factory((spec) => {
    if (spec === "react") {
      if (react === null) throw new Error("react is not available");
      return react;
    }
    if (spec === "react-dom" || spec === "react-dom/client") {
      if (reactDom === null) throw new Error("react-dom is not available");
      return reactDom;
    }
    if (spec === "@deepseek-ai/dsh-client-ui-primitives") {
      if (primitives === null) throw new Error("primitives is not available");
      return primitives;
    }
    throw new Error(`unexpected require: ${spec}`);
  });
}

function snapshotCode(entry) {
  const fence = formatToolFence(snapshotOf(entry));
  const match = fence.match(/```dsh-acp-tool[ \t]*\r?\n([\s\S]*?)```/);
  return match ? match[1].trim() : fence;
}

function invokeIfElement(node) {
  if (node && typeof node === "object" && typeof node.type === "function") {
    return node.type(node.props);
  }
  return node;
}

function renderFence(mod, props) {
  return mod.AcpToolFence(Object.assign({ lang: "zh" }, props));
}

function fenceRole(element) {
  return element && element.props ? element.props["data-dsh-acp-fence"] : undefined;
}

function flatten(value, out = []) {
  if (value == null || value === false) return out;
  if (Array.isArray(value)) {
    for (const item of value) flatten(item, out);
    return out;
  }
  out.push(value);
  return out;
}

function childList(node) {
  if (!node || typeof node !== "object") return [];
  const out = [];
  flatten(node.children, out);
  if (node.props && node.props.children !== undefined && node.props.children !== node.children) {
    flatten(node.props.children, out);
  }
  return out;
}

function walk(node, visit) {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit);
    return;
  }
  const el = invokeIfElement(node);
  if (el == null || el === false) return;
  if (visit(el) === false) return;
  if (typeof el !== "object") return;
  for (const child of childList(el)) walk(child, visit);
}

function findByClass(node, className) {
  let found = null;
  walk(node, (el) => {
    if (el && el.props && el.props.className === className) {
      found = el;
      return false;
    }
    return undefined;
  });
  return found;
}

function textOf(node) {
  if (node == null || node === false) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  const el = invokeIfElement(node);
  if (el == null || el === false) return "";
  if (typeof el === "string" || typeof el === "number") return String(el);
  return childList(el).map(textOf).join("");
}

function processTitle(node) {
  const title = findByClass(node, "dsh-acp-process-title");
  return title ? textOf(title) : "";
}

function findProcessSummaryNode(element) {
  let found = null;
  function scan(node) {
    if (node == null || node === false || found) return;
    if (Array.isArray(node)) {
      for (const item of node) scan(item);
      return;
    }
    if (typeof node !== "object") return;
    if (typeof node.type === "function" && node.type.name === "AcpProcessSummary") {
      found = node;
      return;
    }
    for (const child of childList(node)) scan(child);
  }
  scan(element);
  return found;
}

function isProcessSummary(element, toolCallId) {
  const summaryNode = findProcessSummaryNode(element);
  const process = findByClass(element, "dsh-acp-process");
  if (!process) return false;
  if (!toolCallId) return true;
  if (summaryNode && summaryNode.props && Array.isArray(summaryNode.props.tools)) {
    return summaryNode.props.tools.some((t) => t && t.toolCallId === toolCallId);
  }
  let found = false;
  walk(process, (el) => {
    if (el && el.props && el.props["data-tool-id"] === toolCallId) found = true;
  });
  return found;
}

function processToolIds(element) {
  const ids = [];
  walk(element, (el) => {
    if (el && el.props && el.props.className === "dsh-acp-process-row" && el.props["data-tool-id"]) {
      ids.push(el.props["data-tool-id"]);
    }
  });
  if (ids.length > 0) return ids;
  const summaryNode = findProcessSummaryNode(element);
  if (summaryNode && summaryNode.props && Array.isArray(summaryNode.props.tools)) {
    for (const t of summaryNode.props.tools) {
      if (t && t.toolCallId) ids.push(t.toolCallId);
    }
  }
  return ids;
}

function expandProcessSummary(element) {
  const toggleBtn = findByClass(element, "dsh-acp-process-toggle");
  assert.ok(toggleBtn && typeof toggleBtn.props.onClick === "function", "expected toggle button");
  toggleBtn.props.onClick();
}

function isHiddenFence(element, role) {
  const expected = role || "stale";
  return fenceRole(element) === expected;
}

function mockSlots() {
  const registrations = [];
  return {
    registrations,
    inject(name, callback) {
      this.injectName = name;
      const dispose = callback();
      this.injectDispose = dispose;
      return dispose;
    },
    register(options, component) {
      registrations.push({ options, component });
      return () => {
        options.disposed = true;
      };
    }
  };
}

test("a dsh-acp-tool fence renders a compact process summary", () => {
  const mod = loadClient();
  const code = snapshotCode({
    toolCallId: "call_lang",
    title: "Bash：「ls」",
    status: "completed",
    seq: 4,
    name: "Bash",
    kind: "execute"
  });
  const decision = mod.resolveAcpFence(code);
  assert.equal(decision.kind, "card");
  assert.equal(decision.snapshot.toolCallId, "call_lang");
  const children = { type: "default-code-block" };
  const element = renderFence(mod, { code, lang: mod.FENCE_LANG, children, clusterKey: "turn:lang" });
  assert.equal(fenceRole(element), "host");
  assert.equal(isProcessSummary(element, "call_lang"), true);
  assert.equal(processTitle(element), "执行了 1 条命令");
  assert.equal(findByClass(element, "dsh-acp-tool"), null);
});

test("empty, json, or stripped lang still renders a card for a valid ACP snapshot", () => {
  const mod = loadClient();
  const code = snapshotCode({
    toolCallId: "call_stripped",
    title: "Bash：「ls -la /Users/dev/Documents/Projects/Personal…」",
    status: "completed",
    seq: 1,
    name: "Bash",
    kind: "execute"
  });
  for (const lang of ["", "json", undefined]) {
    const decision = mod.resolveAcpFence(code);
    assert.equal(decision.kind, "card", `lang=${lang}`);
    const children = { type: "default-code-block", lang };
    const element = renderFence(mod, { code, lang, children, clusterKey: "turn:stripped" });
    assert.equal(isProcessSummary(element, "call_stripped"), true);
    assert.notEqual(element, children);
    assert.equal(findByClass(element, "dsh-acp-tool"), null);
  }
});

test("ordinary code fences and directory listings pass through to the default layer", () => {
  const mod = loadClient();
  const listing = "dsh-acp-client/  dsh-ai-news/\ndsh-keyboard-shortcuts/  dsh-idea/\n";
  const children = { type: "default-code-block", label: "代码块" };
  for (const sample of [
    { lang: "", code: listing },
    { lang: "json", code: "{\"foo\":1,\"bar\":[2]}" },
    { lang: "js", code: "console.log('hello')" },
    { lang: "text", code: "not a tool snapshot" },
    { lang: "dsh-acp-tool", code: "not-json" }
  ]) {
    const decision = mod.resolveAcpFence(sample.code);
    assert.equal(decision.kind, "passthrough", sample.code.slice(0, 40));
    assert.equal(decision.snapshot, null);
    const element = renderFence(mod, { code: sample.code, lang: sample.lang, children });
    assert.equal(element, children);
  }
});

test("isWinningSnapshot still shows only the latest fence for one toolCallId", () => {
  const mod = loadClient();
  const pending = snapshotCode({
    toolCallId: "call_00_hD0KL6bjsuefC6KSMvfZ7424",
    title: "Terminal",
    status: "pending",
    seq: 1,
    name: "Bash",
    kind: "execute"
  });
  const completed = snapshotCode({
    toolCallId: "call_00_hD0KL6bjsuefC6KSMvfZ7424",
    title: "Bash：「ls -la /Users/dev/Documents/Projects/Personal…」",
    status: "completed",
    seq: 4,
    name: "Bash",
    kind: "execute"
  });
  const other = snapshotCode({
    toolCallId: "call_other",
    title: "Read README.md",
    status: "completed",
    seq: 1
  });
  const first = renderFence(mod, { code: pending, children: "pending-default", clusterKey: "turn:win" });
  assert.equal(isProcessSummary(first, "call_00_hD0KL6bjsuefC6KSMvfZ7424"), true);
  assert.equal(processTitle(first), "正在运行命令");

  const latest = renderFence(mod, { code: completed, children: "completed-default", clusterKey: "turn:win" });
  assert.equal(isProcessSummary(latest, "call_00_hD0KL6bjsuefC6KSMvfZ7424"), true);
  assert.equal(processTitle(latest), "执行了 1 条命令");

  const stale = renderFence(mod, { code: pending, children: "pending-default", clusterKey: "turn:win" });
  assert.equal(isHiddenFence(stale, "stale"), true);
  assert.equal(findByClass(stale, "dsh-acp-process"), null);

  const sibling = renderFence(mod, { code: other, children: "other-default", clusterKey: "turn:win-other" });
  assert.equal(isProcessSummary(sibling, "call_other"), true);
});

test("a same-pass layout flush bumps stale fences so only the latest card remains", () => {
  const bumps = [];
  const layouts = [];
  const react = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children };
    },
    useState(init) {
      const value = typeof init === "function" ? init() : init;
      return [value, (updater) => { bumps.push(updater); }];
    },
    useEffect() {},
    useLayoutEffect(fn) { layouts.push(fn); },
    useRef(init) {
      return { current: init === undefined ? null : init };
    }
  };
  const mod = loadClient({ react });
  const pending = snapshotCode({
    toolCallId: "call_layout",
    title: "Terminal",
    status: "pending",
    seq: 1,
    name: "Bash",
    kind: "execute"
  });
  const completed = snapshotCode({
    toolCallId: "call_layout",
    title: "Bash：「ls」",
    status: "completed",
    seq: 4,
    name: "Bash",
    kind: "execute"
  });
  const first = renderFence(mod, { code: pending, children: "pending-default", clusterKey: "turn:layout" });
  const latest = renderFence(mod, { code: completed, children: "completed-default", clusterKey: "turn:layout" });
  assert.equal(isProcessSummary(first, "call_layout"), true);
  assert.equal(isProcessSummary(latest, "call_layout"), true);
  assert.ok(layouts.length >= 2, "each fence should register a layout effect");

  bumps.length = 0;
  const staleDispose = layouts[0]();
  assert.ok(bumps.length >= 1, "stale fence should bump during layout after a later sibling published");
  bumps.length = 0;
  const winDispose = layouts[1]();
  assert.equal(bumps.length, 0, "winning fence should not bump during layout");

  const stale = renderFence(mod, { code: pending, children: "pending-default", clusterKey: "turn:layout" });
  assert.equal(isHiddenFence(stale, "stale"), true);
  const stillLatest = renderFence(mod, { code: completed, children: "completed-default", clusterKey: "turn:layout" });
  assert.equal(isProcessSummary(stillLatest, "call_layout"), true);
  assert.equal(processTitle(stillLatest), "执行了 1 条命令");
  if (typeof staleDispose === "function") staleDispose();
  if (typeof winDispose === "function") winDispose();
});


test("missing React or slots logs a [dsh-acp-client] warning", () => {
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => { warnings.push(args); };
  try {
    const noReact = loadClient({ react: null });
    const slots = mockSlots();
    const loggerMessages = [];
    assert.equal(noReact.registerToolFence({ slots, logger: { warn: (msg) => loggerMessages.push(msg) } }, () => "zh"), undefined);
    assert.equal(slots.registrations.length, 0);
    assert.equal(warnings.some((args) => String(args[0]).startsWith("[dsh-acp-client]") && String(args[0]).includes("React is not available")), true);
    assert.equal(loggerMessages.some((msg) => msg.startsWith("[dsh-acp-client]") && msg.includes("React is not available")), true);

    warnings.length = 0;
    const withReact = loadClient();
    assert.equal(withReact.registerToolFence({}, () => "zh"), undefined);
    assert.equal(warnings.some((args) => String(args[0]).startsWith("[dsh-acp-client]") && String(args[0]).includes("slots service is missing")), true);

    warnings.length = 0;
    const failing = {
      inject() { throw new Error("inject boom"); },
      register() {}
    };
    assert.equal(withReact.registerToolFence({ slots: failing }, () => "zh"), undefined);
    assert.equal(warnings.some((args) => String(args[0]).startsWith("[dsh-acp-client]") && String(args[0]).includes("tool fence slot failed") && args[1] instanceof Error), true);
  } finally {
    console.warn = original;
  }
});

test("registers a wildcard layer and a same-id keyed layer without double cards", () => {
  const mod = loadClient();
  const slots = mockSlots();
  const dispose = mod.registerToolFence({ slots }, () => "zh");
  assert.equal(slots.injectName, mod.FENCE_SLOT);
  assert.equal(typeof dispose, "function");
  assert.equal(slots.registrations.length, 1 + mod.FENCE_LANGS.length);
  const keys = slots.registrations.map((row) => row.options.key);
  assert.deepEqual(keys, [undefined, ...mod.FENCE_LANGS]);
  assert.equal(slots.registrations[0].options.id, mod.FENCE_LAYER_ID);
  assert.equal(slots.registrations[1].options.id, mod.FENCE_LAYER_ID);
  assert.equal(slots.registrations[0].options.name, "conversation.chat.markdown.fence");
  assert.equal(slots.registrations[0].component, slots.registrations[1].component);

  const code = snapshotCode({
    toolCallId: "call_dual",
    title: "Bash",
    status: "completed",
    seq: 1
  });
  const children = { type: "default-code-block" };
  const wildcard = invokeIfElement(slots.registrations[0].component({ code, lang: "", children, clusterKey: "turn:dual" }));
  const keyed = invokeIfElement(slots.registrations[1].component({ code, lang: "dsh-acp-tool", children, clusterKey: "turn:dual" }));
  assert.equal(isProcessSummary(wildcard, "call_dual"), true);
  assert.equal(isProcessSummary(keyed, "call_dual"), true);
  // Official hoc dispatch: same id means the exact-key layer replaces the
  // wildcard for dsh-acp-tool, so only one of these components is mounted.
  assert.equal(slots.registrations[0].options.id === slots.registrations[1].options.id, true);
});

test("three Bash fences in the same turn fold into one process summary", () => {
  const mod = loadClient();
  const codes = [
    snapshotCode({
      toolCallId: "call_00_vEUfJBCLF8qAe69IiiDi0259",
      title: "Bash：「ls -la /Users/dev/Documents/Projects/Personal…」",
      status: "completed",
      seq: 4,
      name: "Bash",
      kind: "execute"
    }),
    snapshotCode({
      toolCallId: "call_01_JeZlU6WI4LBqzseaUqUF1054",
      title: "Bash：「ls -la /Users/dev/.claude/projects/…」",
      status: "completed",
      seq: 4,
      name: "Bash",
      kind: "execute"
    }),
    snapshotCode({
      toolCallId: "call_00_Vqc3DTkrKSkuydOk1wuW7004",
      title: "Bash：「find /Users/dev/Documents/Projects/Personal/d…」",
      status: "completed",
      seq: 4,
      name: "Bash",
      kind: "execute"
    })
  ];
  const clusterKey = "turn:session-4e0f5206";
  for (const code of codes) renderFence(mod, { code, clusterKey, children: "x" });
  const pass = codes.map((code) => renderFence(mod, { code, clusterKey, children: "x" }));
  const hosts = pass.filter((node) => fenceRole(node) === "host");
  const members = pass.filter((node) => fenceRole(node) === "member");
  assert.equal(hosts.length, 1);
  assert.equal(members.length, 2);
  assert.equal(processTitle(hosts[0]), "执行了 3 条命令");
  assert.deepEqual(processToolIds(hosts[0]), [
    "call_00_vEUfJBCLF8qAe69IiiDi0259",
    "call_01_JeZlU6WI4LBqzseaUqUF1054",
    "call_00_Vqc3DTkrKSkuydOk1wuW7004"
  ]);
  assert.equal(findByClass(hosts[0], "dsh-acp-process").props["data-open"], "false");
  assert.equal(findByClass(members[0], "dsh-acp-process"), null);
  assert.equal(findByClass(members[1], "dsh-acp-process"), null);
});

test("streaming updates the same-turn summary from live to completed", () => {
  const mod = loadClient();
  const clusterKey = "turn:stream";
  const live = snapshotCode({
    toolCallId: "call_stream_a",
    title: "Bash：「ls」",
    status: "in_progress",
    seq: 2,
    name: "Bash",
    kind: "execute"
  });
  const otherLive = snapshotCode({
    toolCallId: "call_stream_b",
    title: "Bash：「pwd」",
    status: "pending",
    seq: 1,
    name: "Bash",
    kind: "execute"
  });
  renderFence(mod, { code: live, clusterKey });
  renderFence(mod, { code: otherLive, clusterKey });
  const mid = renderFence(mod, { code: live, clusterKey });
  assert.equal(processTitle(mid), "正在运行命令");

  const doneA = snapshotCode({
    toolCallId: "call_stream_a",
    title: "Bash：「ls」",
    status: "completed",
    seq: 4,
    name: "Bash",
    kind: "execute"
  });
  const doneB = snapshotCode({
    toolCallId: "call_stream_b",
    title: "Bash：「pwd」",
    status: "completed",
    seq: 4,
    name: "Bash",
    kind: "execute"
  });
  renderFence(mod, { code: doneA, clusterKey });
  renderFence(mod, { code: doneB, clusterKey });
  const end = renderFence(mod, { code: doneA, clusterKey });
  assert.equal(processTitle(end), "执行了 2 条命令");
  assert.deepEqual(processToolIds(end), ["call_stream_a", "call_stream_b"]);
});

test("pending permission options stay visible on the process summary", () => {
  const mod = loadClient();
  assert.equal(mod.hasActionablePermission({
    permission: { id: "p1", resolved: false, expired: false, options: [{ optionId: "allow", kind: "allow_once" }] }
  }), true);
  assert.equal(mod.hasActionablePermission({
    permission: { id: "p1", resolved: true, options: [{ optionId: "allow", kind: "allow_once" }] }
  }), false);

  const code = snapshotCode({
    toolCallId: "call_perm",
    title: "Bash：「rm -rf /tmp/demo」",
    status: "pending",
    seq: 1,
    name: "Bash",
    kind: "execute",
    permission: {
      id: "perm-1",
      resolved: false,
      expired: false,
      options: [
        { optionId: "allow", kind: "allow_once", name: "允许一次" },
        { optionId: "reject", kind: "reject_once", name: "拒绝" }
      ]
    }
  });
  const element = renderFence(mod, { code, clusterKey: "turn:perm" });
  assert.equal(isProcessSummary(element, "call_perm"), true);
  assert.equal(findByClass(element, "dsh-acp-process").props["data-open"], "true");
  const labels = [];
  walk(element, (el) => {
    if (el && el.props && el.props.className === "dsh-acp-tool-option") labels.push(textOf(el));
  });
  assert.deepEqual(labels, ["允许一次", "拒绝"]);
});

test("findTurnClusterKey prefers data-chat-turn and falls back to a message id", () => {
  const mod = loadClient();
  assert.equal(mod.findTurnClusterKey(null), "");
  assert.equal(mod.findTurnClusterKey({
    closest(sel) {
      if (sel === "[data-chat-turn]") return { getAttribute: (name) => (name === "data-chat-turn" ? "abc" : null) };
      return null;
    }
  }), "turn:abc");
  assert.equal(mod.findTurnClusterKey({
    closest(sel) {
      if (sel === "[data-chat-turn]") return null;
      if (sel === "[data-step-process], [data-chat-group-key], [data-step-process-body], [data-step-process-content]") return null;
      if (sel === "[data-message-id], [data-turn-id]") return { getAttribute: (name) => (name === "data-message-id" ? "msg-9" : null) };
      return null;
    }
  }), "message:msg-9");
});

test("layout hides a non-host fence seat so leftover seqs do not leave a gap", () => {
  const layouts = [];
  function node(extra) {
    return Object.assign({
      nodeType: 1,
      attrs: {},
      classList: { contains: () => false },
      childNodes: [],
      parentElement: null,
      getAttribute(name) { return this.attrs[name] || null; },
      setAttribute(name, value) { this.attrs[name] = value; },
      removeAttribute(name) { delete this.attrs[name]; },
      querySelector() { return null; },
      querySelectorAll() { return []; }
    }, extra);
  }
  const turn = node({
    getAttribute(name) { return name === "data-chat-turn" ? "hide-turn" : (this.attrs[name] || null); }
  });
  const wrap = node({});
  const seat = node({});
  const slot = node({ getAttribute: () => "conversation.chat.markdown.fence" });
  wrap.parentElement = turn;
  seat.parentElement = wrap;
  slot.parentElement = seat;
  turn.querySelectorAll = (sel) => (sel.includes("conversation.chat.markdown.fence") ? [slot] : []);
  wrap.querySelector = (sel) => {
    if (sel.includes("dsh-acp-process")) return null;
    if (sel.includes("conversation.chat.markdown.fence")) return slot;
    return null;
  };
  const anchor = {
    closest(sel) {
      if (sel.includes("conversation.chat.markdown.fence")) return slot;
      if (sel.includes("data-chat-turn")) return turn;
      if (sel.includes("data-message-id")) return turn;
      return null;
    },
    parentElement: seat
  };
  const react = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children };
    },
    useState(init) {
      return [typeof init === "function" ? init() : init, () => {}];
    },
    useEffect() {},
    useLayoutEffect(fn) { layouts.push(fn); },
    useRef() { return { current: anchor }; }
  };
  const mod = loadClient({ react });
  const hostCode = snapshotCode({
    toolCallId: "call_host",
    title: "Bash：「ls」",
    status: "completed",
    seq: 4,
    name: "Bash",
    kind: "execute"
  });
  const memberCode = snapshotCode({
    toolCallId: "call_member",
    title: "Bash：「pwd」",
    status: "completed",
    seq: 4,
    name: "Bash",
    kind: "execute"
  });
  renderFence(mod, { code: hostCode, clusterKey: "turn:hide-turn" });
  renderFence(mod, { code: memberCode, clusterKey: "turn:hide-turn" });
  assert.ok(layouts.length >= 2);
  layouts[1]();
  assert.equal(seat.attrs["data-dsh-acp-hidden"], "1");
  assert.equal(wrap.attrs["data-dsh-acp-hidden"], "1");
  assert.equal(turn.attrs["data-dsh-acp-hidden"], undefined);
});


function fenceBody(lang, snapshot) {
  const fence = formatFence(lang, snapshot);
  const match = fence.match(/```[^\n]*\r?\n([\s\S]*?)```/);
  return match ? match[1].trim() : fence;
}

test("plan fences render as expandable standalone cards, not process summaries", () => {
  const mod = loadClient();
  const snapshot = planSnapshot({
    entries: [
      { content: "write tests", status: "in_progress" },
      { content: "ship", status: "pending" }
    ]
  }, { planId: "p1", seq: 1 });
  const code = fenceBody(FENCE_LANGS.plan, snapshot);
  const decision = mod.resolveAcpFence(code);
  assert.equal(decision.kind, "card");
  assert.equal(decision.snapshot.type, "plan");
  const element = renderFence(mod, { code, lang: FENCE_LANGS.plan, clusterKey: "turn:plan" });
  assert.equal(fenceRole(element), "host");
  assert.equal(findByClass(element, "dsh-acp-process"), null);
  const card = findByClass(element, "dsh-acp-card dsh-acp-tool") || findByClass(element, "dsh-acp-card");
  assert.ok(card);
  assert.match(textOf(element), /正在执行 2 步计划/);
});

test("tool cards show a diff preview when expanded and stay lazy while collapsed", () => {
  const mod = loadClient();
  const code = snapshotCode({
    toolCallId: "edit-diff",
    title: "Edit a.ts",
    status: "completed",
    seq: 1,
    content: [{ type: "diff", path: "src/a.ts", oldText: "old", newText: "new" }]
  });
  const collapsed = renderFence(mod, { code, lang: "dsh-acp-tool", clusterKey: "turn:diff" });
  assert.match(processTitle(collapsed) || textOf(collapsed), /编辑了 1 个文件|含差异|Edit a.ts|执行了|调用了/);
  assert.equal(findByClass(collapsed, "dsh-acp-process-body"), null, "collapsed summary should not mount heavy body DOM");

  expandProcessSummary(collapsed);
  const expanded = renderFence(mod, { code, lang: "dsh-acp-tool", clusterKey: "turn:diff" });
  assert.equal(findByClass(expanded, "dsh-acp-process").props["data-open"], "true");
  const row = textOf(expanded);
  assert.match(row, /含差异：src\/a\.ts/);
  assert.match(row, /\+1/);
  assert.match(row, /−1/);
  assert.match(row, /\+ new/);
});

test("elicitation fences render a form, not a process summary", () => {
  const mod = loadClient();
  const snapshot = elicitationSnapshot({
    id: "elic-1",
    title: "需要填写表单",
    form: { message: "Pick a color", fields: [{ name: "color", title: "Color", kind: "choice", options: [{ value: "red", label: "red" }] }] }
  }, 1);
  const code = fenceBody(FENCE_LANGS.elicitation, snapshot);
  const element = renderFence(mod, { code, lang: FENCE_LANGS.elicitation, clusterKey: "turn:form" });
  assert.equal(findByClass(element, "dsh-acp-process"), null);
  assert.match(textOf(element), /需要填写表单|Pick a color|Color/);
});

test("plan and notice cards in different turns do not hide each other", () => {
  const mod = loadClient();
  const turn1Plan = fenceBody(FENCE_LANGS.plan, planSnapshot({ entries: [{ content: "step 1", status: "completed" }] }, { planId: "default", seq: 3 }));
  const turn2Plan = fenceBody(FENCE_LANGS.plan, planSnapshot({ entries: [{ content: "step 2", status: "in_progress" }] }, { planId: "default", seq: 1 }));
  const first = renderFence(mod, { code: turn1Plan, lang: FENCE_LANGS.plan, clusterKey: "turn:t1" });
  const second = renderFence(mod, { code: turn2Plan, lang: FENCE_LANGS.plan, clusterKey: "turn:t2" });
  assert.equal(fenceRole(first), "host");
  assert.equal(fenceRole(second), "host");
  assert.match(textOf(first), /完成了 1 步计划/);
  assert.match(textOf(second), /正在执行 1 步计划/);
});

test("form helpers populate defaults, detect missing required fields, and format submission errors", () => {
  const mod = loadClient();
  const form = {
    message: "Configure",
    fields: [
      { name: "env", title: "Env", kind: "choice", required: true, default: ["staging"], options: [{ value: "staging", label: "Staging" }] },
      { name: "confirm", title: "Confirm", kind: "boolean", required: true, default: ["true"] },
      { name: "count", title: "Count", kind: "integer", required: true, default: ["3"] },
      { name: "note", title: "Note", kind: "text", required: true, default: [] }
    ]
  };
  const defaults = JSON.parse(JSON.stringify(mod.initialFormValues(form)));
  assert.deepEqual(defaults, { env: "staging", confirm: true, count: 3 });
  assert.deepEqual(JSON.parse(JSON.stringify(mod.missingRequiredFields(form, defaults))), ["Note"]);
  assert.deepEqual(JSON.parse(JSON.stringify(mod.missingRequiredFields(form, { ...defaults, note: "ok" }))), []);
  assert.match(mod.formatAnswerError(new Error("missing"), "zh"), /过期或已完成/);
  assert.match(mod.formatAnswerError(new Error("network"), "en"), /Failed to submit: network/);
});

test("registerModeControl mounts AcpModeControl on conversation.input.left", () => {
  const mod = loadClient();
  const slots = mockSlots();
  const dispose = mod.registerModeControl({ slots }, () => "zh");
  assert.equal(slots.injectName, mod.MODE_SLOT);
  assert.equal(typeof dispose, "function");
  assert.equal(slots.registrations.length, 1);
  assert.equal(slots.registrations[0].options.id, mod.MODE_LAYER_ID);
});

test("member fences do not bump on sibling cluster updates and icons render without ReactDOM.createRoot", () => {
  const memberBumps = [];
  const hostBumps = [];
  const layouts = [];
  let activeBumps = hostBumps;
  let createRootCalls = 0;
  const react = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children };
    },
    useState(init) {
      const value = typeof init === "function" ? init() : init;
      const bucket = activeBumps;
      return [value, (updater) => { bucket.push(updater); }];
    },
    useEffect() {},
    useLayoutEffect(fn) { layouts.push(fn); },
    useRef(init) { return { current: init === undefined ? null : init }; }
  };
  const IconMock = (props) => ({ type: "svg", props, children: [] });
  const mod = loadClient({
    react,
    reactDom: { createRoot() { createRootCalls += 1; return { render() {}, unmount() {} }; } },
    primitives: {
      IconChevronRightOutlineRegular: IconMock,
      IconCodeOutlineRegular: IconMock
    }
  });

  const c1 = snapshotCode({ toolCallId: "t1", title: "Bash：「ls」", status: "completed", seq: 1, name: "Bash" });
  const c2 = snapshotCode({ toolCallId: "t2", title: "Bash：「pwd」", status: "completed", seq: 1, name: "Bash" });
  const c3 = snapshotCode({ toolCallId: "t3", title: "Bash：「id」", status: "completed", seq: 1, name: "Bash" });

  activeBumps = hostBumps;
  const hostEl = renderFence(mod, { code: c1, clusterKey: "turn:perf" });
  walk(hostEl, () => {});
  assert.equal(createRootCalls, 0, "icons must render directly via React without ReactDOM.createRoot");

  activeBumps = memberBumps;
  renderFence(mod, { code: c2, clusterKey: "turn:perf" });

  const disposers = layouts.map((fn) => fn());
  hostBumps.length = 0;
  memberBumps.length = 0;

  // Adding a 3rd tool in the same turn should notify only the host, not member fences.
  mod.upsertClusterMember("turn:perf", { toolCallId: "t3", title: "Bash：「id」", status: "completed", seq: 1, type: "tool" }, true);
  assert.equal(hostBumps.length, 1, "host fence should update when a sibling joins");
  assert.equal(memberBumps.length, 0, "member fences must not re-render on sibling updates");

  for (const d of disposers) if (typeof d === "function") d();
});
