import assert from "node:assert/strict";
import { deepEqual as deepEqualLoose } from "node:assert";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { formatToolFence } from "../lib/tool-presentation.js";

const CLIENT_PATH = join(dirname(fileURLToPath(import.meta.url)), "../lib/client.js");

/* ---- Minimal DOM: only what the process-summary scanner touches. ---- */

const ATTRIBUTE_SEL = /^([a-zA-Z]+)?(?:\[([a-zA-Z-]+)(?:="([^"]*)")?\])(.*)$/;
const CLASS_SEL = /^([a-zA-Z]+)?(?:\.([a-zA-Z-]+))(.*)$/;

function matchSimple(el, selector) {
  let rest = selector.trim();
  for (;;) {
    const attr = ATTRIBUTE_SEL.exec(rest);
    if (attr) {
      if (attr[1] && el.tagName !== attr[1].toUpperCase()) return false;
      if (!el.hasAttribute(attr[2])) return false;
      if (attr[3] !== undefined && el.getAttribute(attr[2]) !== attr[3]) return false;
      rest = attr[4];
      continue;
    }
    const cls = CLASS_SEL.exec(rest);
    if (cls) {
      if (cls[1] && el.tagName !== cls[1].toUpperCase()) return false;
      if (!el.classList.contains(cls[2])) return false;
      rest = cls[3];
      continue;
    }
    if (rest !== "") {
      if (!/^[a-zA-Z]+$/.test(rest)) throw new Error("fake DOM: unsupported selector " + selector);
      return el.tagName === rest.toUpperCase();
    }
    return true;
  }
}

class TextNode {
  constructor(value) {
    this.nodeType = 3;
    this.nodeValue = value;
    this.parentNode = null;
  }
  get parentElement() {
    return this.parentNode instanceof El ? this.parentNode : null;
  }
  get textContent() {
    return this.nodeValue;
  }
}

class El {
  constructor(tag) {
    this.nodeType = 1;
    this.tagName = String(tag).toUpperCase();
    this.attributes = new Map();
    this.childNodes = [];
    this.parentNode = null;
    this.className = "";
    this.id = "";
    this.listeners = new Map();
    const self = this;
    this.classList = {
      contains(name) { return self.className.split(/\s+/).includes(name); },
      add(name) { if (!this.contains(name)) self.className = (self.className + " " + name).trim(); }
    };
    this.dataset = new Proxy({}, {
      get(_, key) { return self.getAttribute("data-" + String(key).replace(/[A-Z]/g, (c) => "-" + c.toLowerCase())); },
      set(_, key, value) { self.setAttribute("data-" + String(key).replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()), String(value)); return true; }
    });
  }
  get children() { return this.childNodes.filter((n) => n instanceof El); }
  get parentElement() { return this.parentNode instanceof El ? this.parentNode : null; }
  get isConnected() {
    let node = this;
    while (node.parentNode) node = node.parentNode;
    return node === document.body || node === document.documentElement;
  }
  hasAttribute(name) { return this.attributes.has(name); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  removeAttribute(name) { this.attributes.delete(name); }
  get textContent() { return this.childNodes.map((n) => n.textContent).join(""); }
  set textContent(value) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    if (value !== "") this.appendChild(new TextNode(String(value)));
  }
  set innerHTML(value) { this.textContent = ""; this.__innerHTML = value; }
  appendChild(node) {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }
  insertBefore(node, ref) {
    if (node.parentNode) node.parentNode.removeChild(node);
    const index = ref ? this.childNodes.indexOf(ref) : -1;
    node.parentNode = this;
    if (index < 0) this.childNodes.push(node);
    else this.childNodes.splice(index, 0, node);
    return node;
  }
  removeChild(node) {
    const index = this.childNodes.indexOf(node);
    if (index >= 0) this.childNodes.splice(index, 1);
    node.parentNode = null;
    return node;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  contains(node) {
    for (let cur = node; cur; cur = cur.parentNode) if (cur === this) return true;
    return false;
  }
  matches(selector) { return selector.split(",").some((part) => matchSimple(this, part)); }
  closest(selector) {
    for (let cur = this; cur instanceof El; cur = cur.parentNode) if (cur.matches(selector)) return cur;
    return null;
  }
  querySelectorAll(selector) {
    const out = [];
    const visit = (node) => {
      for (const child of node.childNodes) {
        if (child instanceof El) {
          if (child.matches(selector)) out.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  addEventListener(type, fn) { this.listeners.set(type, fn); }
}

const document = {
  body: new El("body"),
  documentElement: new El("html"),
  createElement: (tag) => new El(tag),
  createTextNode: (value) => new TextNode(value)
};
document.querySelectorAll = (selector) => document.documentElement.querySelectorAll(selector);
document.documentElement.appendChild(document.body);

function element(tag, attrs = {}, text = undefined) {
  const el = new El(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (name === "class") el.className = value;
    else el.setAttribute(name, value);
  }
  if (text !== undefined) el.appendChild(new TextNode(text));
  return el;
}

function mount(...nodes) {
  document.body.textContent = "";
  for (const node of nodes) document.body.appendChild(node);
}

/* ---- Load the browser bundle with the fake DOM as globals. ---- */

function loadClient() {
  const source = fs.readFileSync(CLIENT_PATH, "utf8");
  let factory;
  const context = {
    console,
    document,
    HTMLElement: El,
    Node: Object.assign(function Node() {}, { TEXT_NODE: 3, ELEMENT_NODE: 1 }),
    window: { __ModuleLoader__: { load(handoff) { factory = handoff.factory; } } }
  };
  vm.runInNewContext(source, context, { filename: "client.js" });
  const mod = factory(() => { throw new Error("no externals needed"); });
  return mod;
}

const client = loadClient();
const TOOL_LINE = "[工具] Bash（已完成）";

function freshState() {
  return { lang: "zh", widgets: new Map(), open: new Map(), clusterSeq: 0 };
}

function turnItem(id, ...children) {
  const item = element("div", { "data-chat-flow-kind": "turn-process", "data-chat-turn": id });
  for (const child of children) item.appendChild(child);
  return item;
}

function buildFlow() {
  const root = element("div", { "data-slot": "conversation.chat.flow" });
  const a = turnItem("t1", element("p", {}, `先看一下\n${TOOL_LINE}`), element("p", {}, TOOL_LINE));
  const b = turnItem("t2", element("p", {}, "普通回复，没有工具行"));
  const composer = element("div", { "data-slot": "conversation.input" }, element("p", {}, TOOL_LINE));
  root.appendChild(a);
  root.appendChild(b);
  mount(root, composer);
  return { root, a, b, composer };
}

test("flowRoots returns chat flow containers only, never the document", () => {
  const { root } = buildFlow();
  const roots = client.flowRoots(document);
  deepEqualLoose(roots, [root], "vm-realm array");
});

test("flowRoots falls back to turn groups when the flow slot is absent", () => {
  const turn = element("div", { "data-chat-turn": "t1" });
  mount(turn);
  deepEqualLoose(client.flowRoots(document), [turn], "vm-realm array");
  mount(element("div"));
  assert.equal(client.flowRoots(document).length, 0);
});

test("scanRootOf resolves a mutation to its turn item", () => {
  const { root, a, b } = buildFlow();
  const p = a.children[0];
  assert.equal(client.scanRootOf(p), a);
  assert.equal(client.scanRootOf(p.childNodes[0]), a, "text nodes use their parent element");
  assert.equal(client.scanRootOf(b), b);
  assert.equal(client.scanRootOf(root), root, "container mutations rescan the flow");
});

test("scanRootOf ignores mutations outside a conversation and inside our own widgets", () => {
  const { a, composer } = buildFlow();
  assert.equal(client.scanRootOf(composer), null);
  assert.equal(client.scanRootOf(composer.querySelector("p")), null, "even when the text looks like a tool line");
  assert.equal(client.scanRootOf(document.body), null);
  const widget = element("div", { class: "dsh-acp-process" });
  a.appendChild(widget);
  assert.equal(client.scanRootOf(widget.appendChild(element("span"))), null);
});

test("collectBoxes finds only [工具] lines inside the scanned root", () => {
  const { a, b, composer } = buildFlow();
  const boxes = client.collectBoxes(a);
  deepEqualLoose(boxes.map((box) => box.tools.map((tool) => tool.title)), [["Bash"], ["Bash"]]);
  deepEqualLoose(boxes.map((box) => box.mixed), [true, false]);
  assert.equal(client.collectBoxes(b).length, 0);
  assert.equal(client.collectBoxes(composer).length, 0, "not scanned in practice, but reports nothing to hide");
});

test("enhance on one turn never removes widgets of other turns", () => {
  const { a, b } = buildFlow();
  const state = freshState();
  client.enhance(a, state);
  assert.equal(state.widgets.size, 1);
  const widget = Array.from(state.widgets.values())[0];
  assert.ok(a.contains(widget), "widget is placed inside its own turn");

  client.enhance(b, state);
  assert.equal(state.widgets.size, 1);
  assert.ok(widget.isConnected);
  const [mixed, pure] = a.querySelectorAll("p");
  assert.equal(pure.getAttribute("data-dsh-acp-hidden"), "1", "pure tool line is hidden as a whole");
  assert.equal(mixed.hasAttribute("data-dsh-acp-hidden"), false, "prose paragraph stays visible");
  assert.equal(mixed.childNodes.length, 3, "mixed paragraph: prose kept, tool line wrapped in a hidden span");

  client.enhance(a, state);
  assert.equal(state.widgets.size, 1, "re-scanning a stable turn does not duplicate the widget");
  assert.ok(Array.from(state.widgets.values())[0] === widget);
  assert.equal(
    widget.querySelector(".dsh-acp-process-title").textContent,
    "执行了 2 条命令",
    "hidden lines are not counted again on re-scan"
  );
});

test("enhance removes a widget once its tool lines are gone", () => {
  const { root, a } = buildFlow();
  const state = freshState();
  client.enhance(root, state);
  assert.equal(state.widgets.size, 1);
  const widget = Array.from(state.widgets.values())[0];

  const ps = a.querySelectorAll("p");
  for (const p of ps) p.textContent = "工具行已经被替换";
  client.enhance(a, state);
  assert.equal(state.widgets.size, 0);
  assert.equal(widget.isConnected, false);
  assert.equal(ps.some((p) => p.hasAttribute("data-dsh-acp-hidden")), false);
});

test("enhance drops widgets whose turn left the document", () => {
  const { root, a } = buildFlow();
  const state = freshState();
  client.enhance(root, state);
  const widget = Array.from(state.widgets.values())[0];
  a.remove();
  client.enhance(root, state);
  assert.equal(state.widgets.size, 0);
  assert.equal(widget.isConnected, false);
});

test("enhance unhides text that stopped being a tool line (streaming edit)", () => {
  const { a } = buildFlow();
  const state = freshState();
  client.enhance(a, state);
  const [mixed, pure] = a.querySelectorAll("p");
  const hiddenSpan = mixed.children[0];
  assert.equal(hiddenSpan.getAttribute("data-dsh-acp-hidden"), "1");

  hiddenSpan.textContent = "这行已经变成了普通说明文字";
  pure.textContent = "不再是工具行";
  client.enhance(a, state);
  assert.equal(mixed.hasAttribute("data-dsh-acp-hidden"), false);
  assert.equal(hiddenSpan.hasAttribute("data-dsh-acp-hidden"), false, "a span that no longer matches is shown again");
  assert.equal(pure.hasAttribute("data-dsh-acp-hidden"), false);
  assert.equal(state.widgets.size, 0);
});

test("latestSnapshotFromCode skips fences that cannot be snapshots", () => {
  assert.equal(client.latestSnapshotFromCode("console.log(1)"), null);
  assert.equal(client.latestSnapshotFromCode("const x = 1;\nreturn x;"), null);
  const snapshot = { toolCallId: "c1", type: "tool", title: "Bash", status: "completed", seq: 1 };
  const code = formatToolFence(snapshot);
  // Parsed inside the vm realm, so compare by value rather than prototype.
  assert.equal(JSON.stringify(client.latestSnapshotFromCode(code)), JSON.stringify(snapshot));
});

test("forwardingProxy overrides named members and forwards the rest bound to the target", () => {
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
  proxy.update;
  target.refresh = function () { return this.calls; };
  assert.equal(proxy.refresh(), 0, "members added later stay visible and bound");
  assert.equal(client.forwardingProxy(null, {}), null);
});
