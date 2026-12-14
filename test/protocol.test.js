import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FrameDecoder } from "../src/protocol/framing.js";
import { createUpdateNormalizer, negotiateInitialize } from "../src/protocol/dialect.js";
import { parseSessionUpdate, eventFromParsed } from "../src/protocol/schema.js";
import { applyTerminalUpdate, PendingSessionUpdates } from "../src/protocol/terminal-staging.js";
import { AcpSessionRuntime } from "../src/protocol/runtime.js";

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-acp-proto-"));
  return Promise.resolve().then(() => fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function writeFakeAgent(dir, body) {
  const script = join(dir, "agent.mjs");
  writeFileSync(script, body, "utf8");
  return { command: process.execPath, args: [script] };
}

test("FrameDecoder handles NDJSON, UTF-8 LSP Content-Length, overflow, and handler errors", () => {
  const overflows = [];
  const errors = [];
  const msgs = [];
  const dec = new FrameDecoder((m) => {
    if (m.boom) throw new Error("boom");
    msgs.push(m);
  }, { maxFrameBytes: 32, onOverflow: (r) => overflows.push(r), onError: (e) => errors.push(e) });

  dec.push(Buffer.from('{"big":"' + "a".repeat(40) + '"}\n'));
  assert.deepEqual(overflows, ["frame too large"]);
  dec.push(Buffer.from('{"boom":true}\n{"ok":42}\n'));
  assert.equal(errors.length, 1);
  assert.deepEqual(msgs, [{ ok: 42 }]);

  const lspMsgs = [];
  const lsp = new FrameDecoder((m) => lspMsgs.push(m));
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { text: "你好" } });
  const header = `\uFEFFContent-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n`;
  lsp.push(Buffer.concat([Buffer.from(header, "utf8"), Buffer.from(body, "utf8")]));
  assert.equal(lspMsgs.length, 1);
  assert.equal(lspMsgs[0].result.text, "你好");
});

test("dialect negotiation and per-session normalizer preserve _meta", () => {
  assert.equal(negotiateInitialize({ info: { name: "v2" }, capabilities: { session: {} } }).generation, 2);
  assert.equal(negotiateInitialize({ agentInfo: { name: "v1" }, agentCapabilities: { loadSession: true } }).generation, 1);

  const norm = createUpdateNormalizer();
  norm.normalize("s1", { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "hel" } });
  const out = norm.normalize("s1", {
    sessionUpdate: "agent_message",
    messageId: "m1",
    content: { type: "text", text: "hello" },
    _meta: { parentToolCallId: "pt1" }
  });
  assert.equal(out.length, 1);
  assert.equal(out[0].content.text, "lo");
  assert.equal(out[0]._meta.parentToolCallId, "pt1");
});

test("schema extracts ACP v2 SessionReference linkedSessionIds from tool_call content", () => {
  const viewed = parseSessionUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "tc-parent",
    status: "in_progress",
    content: [
      { type: "session", sessionId: "sess_child_1" },
      { type: "content", content: { type: "text", text: "running..." } }
    ]
  });
  const ev = eventFromParsed(viewed);
  assert.equal(ev.type, "tool");
  assert.deepEqual(ev.linkedSessionIds, ["sess_child_1"]);
});

test("P0: ACP v2 child state_update:idle and child usage_update NEVER terminate or pollute root turn", async () => {
  await withTempDir(async (dir) => {
    const launch = writeFakeAgent(dir, `
      import readline from "node:readline";
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: { info: { name: "v2-sub" }, capabilities: { session: {} } } });
        } else if (msg.method === "session/new") {
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "root-1" } });
        } else if (msg.method === "session/prompt") {
          send({ jsonrpc: "2.0", id: msg.id, result: { messageId: "u1" } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "root-1", update: { sessionUpdate: "state_update", state: "running" } } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "root-1", update: { sessionUpdate: "usage_update", used: 1000, size: 100000 } } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "root-1", update: { sessionUpdate: "subagent_update", sessionId: "child-1", title: "Audit", state: { state: "running" } } } });
          // Child finishes AND reports its own usage + idle BEFORE root finishes!
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "child-1", update: { sessionUpdate: "usage_update", used: 99999, size: 50000 } } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "child-1", update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } } });
          // Root continues after 60ms and sends its real final text + root idle.
          setTimeout(() => {
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "root-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Root final answer" } } } });
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "root-1", update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } } });
          }, 60);
        }
      });
    `);

    const host = new AcpSessionRuntime({ ...launch, idleQuietMs: 10 });
    const events = [];
    try {
      const res = await host.prompt("go", dir, { onEvent: (e) => events.push(e) });
      assert.equal(res.stopReason, "end_turn");
      // Root must NOT have ended early on child idle: final root text arrived!
      const texts = events.filter((e) => e.type === "text" && e.sessionId === "root-1").map((e) => e.text).join("");
      assert.equal(texts, "Root final answer");
      // Child state_update was emitted as subagent_state, not ignored/misrouted.
      assert.ok(events.some((e) => e.type === "subagent_state" && e.sessionId === "child-1" && e.status === "done"));
      // Child usage_update did NOT pollute root context window!
      assert.equal(host.reportedContextWindow, 100000);
      const ctxEvents = events.filter((e) => e.type === "context");
      assert.equal(ctxEvents.length, 1);
      assert.equal(ctxEvents[0].used, 1000);
    } finally {
      host.dispose();
    }
  });
});

test("AcpSessionRuntime abort before prompt response causes no unhandledRejection & busy lock rejects concurrent call", async () => {
  await withTempDir(async (dir) => {
    const launch = writeFakeAgent(dir, `
      import readline from "node:readline";
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { info: { name: "v2" }, capabilities: {} } });
        else if (msg.method === "session/new") send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } });
      });
    `);
    const unhandled = [];
    const onUnhandled = (err) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    const host = new AcpSessionRuntime(launch);
    const ac = new AbortController();
    try {
      const first = host.prompt("first", dir, { signal: ac.signal });
      const second = host.prompt("second", dir);
      await assert.rejects(second, (err) => err && err.code === "busy");
      setTimeout(() => ac.abort(), 50);
      await assert.rejects(first, (err) => err && err.code === "cancelled");
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(unhandled.length, 0);
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
      host.dispose();
    }
  });
});

test("applyTerminalUpdate stitches cross-chunk UTF-8 Base64 output without mojibake", () => {
  const full = Buffer.from("你好世界\nOK", "utf8");
  // Split right inside the 3-byte UTF-8 sequence for "好" (bytes 0..4 and 4..end)
  const chunk1 = full.subarray(0, 4).toString("base64");
  const chunk2 = full.subarray(4).toString("base64");

  let state = applyTerminalUpdate(undefined, {
    sessionUpdate: "terminal_update",
    terminalId: "term-1",
    command: "echo hi",
    output: { type: "base64", data: chunk1 }
  });
  assert.equal(state.output, "你");
  assert.ok(state.pendingBytes && state.pendingBytes.length > 0);

  state = applyTerminalUpdate(state, {
    sessionUpdate: "terminal_output_chunk",
    terminalId: "term-1",
    data: chunk2
  });
  state = applyTerminalUpdate(state, {
    sessionUpdate: "terminal_update",
    terminalId: "term-1",
    exitStatus: { exitCode: 0 }
  });
  assert.equal(state.output, "你好世界\nOK");
  assert.equal(state.pendingBytes, undefined);
  assert.equal(state.exitStatus.exitCode, 0);
});

test("PendingSessionUpdates stages pre-response root & subagent updates and drains in order", () => {
  const staging = new PendingSessionUpdates();
  staging.begin("req-1");
  assert.equal(staging.stage({ sessionId: "root-1", update: { sessionUpdate: "subagent_update", sessionId: "child-1", title: "Worker" } }), true);
  assert.equal(staging.stage({ sessionId: "child-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } } }), true);
  assert.equal(staging.stage({ sessionId: "unrelated", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "drop" } } }), true);

  const drained = staging.take("req-1", "root-1");
  assert.equal(drained.length, 2);
  assert.equal(drained[0].sessionId, "root-1");
  assert.equal(drained[1].sessionId, "child-1");
  assert.equal(staging.hasPending(), false);
});

test("AcpSessionRuntime: pre-response staging, replay stripping, terminal enrichment, mcpServers, and onTermination", async () => {
  await withTempDir(async (dir) => {
    const launch = writeFakeAgent(dir, `
      import readline from "node:readline";
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: { info: { name: "v2-full" }, capabilities: { session: {} } } });
        } else if (msg.method === "session/new") {
          // Send a pre-response notification BEFORE replying to session/new!
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "root-9", update: { sessionUpdate: "available_commands_update", availableCommands: [] } } });
          const sawMcp = Array.isArray(msg.params.mcpServers) && msg.params.mcpServers.length === 1;
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "root-9", _sawMcp: sawMcp } });
        } else if (msg.method === "session/prompt") {
          send({ jsonrpc: "2.0", id: msg.id, result: { messageId: "m1" } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "root-9", update: { sessionUpdate: "state_update", state: "running" } } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "root-9", update: { sessionUpdate: "terminal_update", terminalId: "t1", output: { type: "base64", data: Buffer.from("hello-term", "utf8").toString("base64") } } } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "root-9", update: { sessionUpdate: "tool_call", toolCallId: "bash-1", name: "bash", title: "Run echo", status: "completed", content: [{ type: "terminal", terminalId: "t1" }] } } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "root-9", update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } } });
        }
      });
    `);

    const terminated = [];
    const host = new AcpSessionRuntime(
      { ...launch, idleQuietMs: 10, mcpServers: [{ name: "docs", command: "npx", args: ["mcp-docs"] }] },
      { onTermination: (err) => terminated.push(err) }
    );
    const events = [];
    try {
      await host.prompt("run", dir, { onEvent: (e) => events.push(e) });
      assert.equal(host.sessionResult._sawMcp, true);
      const toolEv = events.find((e) => e.type === "tool" && e.toolCallId === "bash-1");
      assert.ok(toolEv);
      assert.ok(toolEv.content.some((c) => c.type === "content" && c.content && c.content.text === "hello-term"));

      // Simulate unexpected process exit -> onTermination fires
      host.child.kill("SIGKILL");
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(terminated.length, 1);
    } finally {
      host.dispose();
    }
  });
});

test("AcpSessionRuntime sends exactly one session/cancel per aborted turn and none when aborted before prompt", async () => {
  await withTempDir(async (dir) => {
    const launch = writeFakeAgent(dir, `
      import readline from "node:readline";
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      const rl = readline.createInterface({ input: process.stdin });
      let cancelCount = 0;
      let inflightId = null;
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (msg.method === "session/new") {
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-cancel-1" } });
        } else if (msg.method === "session/set_config_option") {
          // Hold set_config_option open until client aborts before session/prompt starts
          setTimeout(() => send({ jsonrpc: "2.0", id: msg.id, result: {} }), 400);
        } else if (msg.method === "session/prompt") {
          if (msg.params.prompt[0].text === "abort-me") {
            inflightId = msg.id;
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-cancel-1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "working" } } } });
          } else {
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-cancel-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "cancels=" + cancelCount } } } });
            send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }
        } else if (msg.method === "session/cancel") {
          cancelCount += 1;
          if (inflightId !== null) {
            const id = inflightId;
            inflightId = null;
            setTimeout(() => send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } }), 25);
          }
        }
      });
    `);

    const host = new AcpSessionRuntime(launch);
    try {
      // 1. Abort during an active session/prompt -> must send exactly 1 session/cancel.
      const ac1 = new AbortController();
      const p1 = host.prompt("abort-me", dir, {
        signal: ac1.signal,
        onEvent: (ev) => { if (ev.type === "thought") ac1.abort(); }
      });
      await assert.rejects(p1, (err) => err && err.code === "cancelled");

      // Wait for the fake agent to process any duplicate notifications if they existed.
      await new Promise((r) => setTimeout(r, 80));

      // 2. Abort during setModel (before session/prompt starts) -> must send 0 additional session/cancel.
      const ac2 = new AbortController();
      const p2 = host.prompt("never-sent", dir, { signal: ac2.signal, model: "m-slow" });
      setTimeout(() => ac2.abort(), 40);
      await assert.rejects(p2, (err) => err && err.code === "cancelled");

      // 3. Follow-up turn on the reused session reports total cancelCount === 1.
      let text = "";
      const res = await host.prompt("check", dir, {
        onEvent: (ev) => { if (ev.type === "text") text += ev.text; }
      });
      assert.equal(res.stopReason, "end_turn");
      assert.equal(text, "cancels=1");
    } finally {
      host.dispose();
    }
  });
});
