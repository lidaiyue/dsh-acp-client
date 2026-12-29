import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AcpSessionRuntime, initializeParams } from "../src/protocol/runtime.js";
import { AcpDirector } from "../src/dsh/director.js";
import { TurnMachine } from "../src/state/turn-machine.js";
import {
  BackgroundJobs,
  attachBackgroundJobs,
  ensureAcpJobController,
  outputDelta,
  readBackgroundSnapshot
} from "../src/dsh/background-jobs.js";

function flush() {
  return Promise.resolve().then(() => Promise.resolve());
}

function createMemoryJobs({ requireController = false } = {}) {
  const records = new Map();
  let controllers = 0;
  return {
    records,
    attachController() {
      controllers += 1;
      return () => { controllers = Math.max(0, controllers - 1); };
    },
    start(spec) {
      if (requireController && controllers === 0) {
        const err = new Error("background jobs unavailable: no job controller serves this agent");
        err.code = "JOB_CONTROLLER_UNAVAILABLE";
        throw err;
      }
      const id = `${spec.kind}-${records.size + 1}`;
      const chunks = [];
      const rec = { id, spec, chunks, progress: "", status: "running", outcome: undefined, hooks: undefined };
      const handle = {
        id,
        append(text, options) { if (text) chunks.push({ text, ...(options || {}) }); },
        updateProgress(line) { rec.progress = line; }
      };
      const hooks = spec.run(handle);
      rec.hooks = hooks;
      hooks.done.then((outcome) => {
        rec.outcome = outcome;
        rec.status = outcome.status;
      });
      records.set(id, rec);
      return id;
    },
    kill(id, _caller, reason) {
      const rec = records.get(id);
      if (!rec || (rec.status !== "running" && rec.status !== "stopping")) return "already-finished";
      rec.hooks.cancel(reason);
      if (rec.status === "running") rec.status = "stopping";
      rec.killReason = reason;
      return "requested";
    }
  };
}

function feed(bridge, update, sessionId = "root") {
  bridge.ingest({ sessionId, update }, { rootSessionId: "root", replaying: false });
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-acp-bg-"));
  return Promise.resolve().then(() => fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("readBackgroundSnapshot treats omitted and null as not reporting", () => {
  assert.equal(readBackgroundSnapshot({ sessionUpdate: "state_update", state: "idle" }), undefined);
  assert.equal(readBackgroundSnapshot({ sessionUpdate: "state_update", state: "idle", background: null }), undefined);
  assert.deepEqual(readBackgroundSnapshot({
    sessionUpdate: "state_update",
    state: "running",
    background: [
      { type: "terminal", terminalId: "t1" },
      { type: "terminal", terminalId: "t1" },
      { type: "tool_call", toolCallId: "call-1" },
      { type: "subagent", sessionId: "child-1" },
      { type: "future", id: "nope" }
    ]
  }).map((item) => item.key), ["terminal:t1", "tool_call:call-1", "subagent:child-1"]);
});

test("outputDelta appends a suffix and marks a trimmed window", () => {
  assert.deepEqual(outputDelta("hi", "hi"), { text: "", previous: "hi", gap: false });
  assert.deepEqual(outputDelta("hi", "hi!"), { text: "!", previous: "hi!", gap: false });
  const trimmed = outputDelta("hello-world", "world!");
  assert.equal(trimmed.text, "!");
  assert.equal(trimmed.gap, true);
  assert.equal(trimmed.previous, "world!");

  // 256 KB sliding-window and disjoint inputs must stay linear-time (O(N) KMP).
  const base = "a".repeat(128 * 1024) + "b" + "c".repeat(128 * 1024 - 1);
  const shifted = base.slice(8192) + "Z".repeat(8192);
  const t0 = Date.now();
  const d1 = outputDelta(base, shifted);
  const d2 = outputDelta(base, "x".repeat(256 * 1024));
  const elapsed = Date.now() - t0;
  assert.equal(d1.text, "Z".repeat(8192));
  assert.equal(d1.gap, true);
  assert.equal(d2.text.length, 256 * 1024);
  assert.equal(d2.gap, true);
  assert.ok(elapsed < 500, `expected linear-time outputDelta on 256KB inputs, took ${elapsed}ms`);
});

test("background snapshot registers semantic bash jobs, streams output, and settles on exit", async () => {
  const jobs = createMemoryJobs();
  const cancels = [];
  const bridge = new BackgroundJobs({
    jobs,
    owner: "dsh-1",
    cancel: (target) => { cancels.push(target); return true; }
  });

  feed(bridge, {
    sessionUpdate: "terminal_update",
    terminalId: "t1",
    command: "npm test",
    capabilities: { cancel: {} },
    output: { data: Buffer.from("hi", "utf8").toString("base64") }
  });
  feed(bridge, {
    sessionUpdate: "state_update",
    state: "running",
    background: [{ type: "terminal", terminalId: "t1" }]
  });
  assert.equal(jobs.records.size, 1);
  const rec = [...jobs.records.values()][0];
  assert.equal(rec.spec.kind, "bash");
  assert.equal(rec.spec.owner, "dsh-1");
  assert.equal(rec.spec.label, "npm test");
  assert.equal(rec.chunks.map((chunk) => chunk.text).join(""), "hi");
  assert.equal(rec.status, "running");

  feed(bridge, { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
  feed(bridge, { sessionUpdate: "state_update", state: "idle", background: null });
  assert.equal(rec.status, "running");

  feed(bridge, {
    sessionUpdate: "terminal_output_chunk",
    terminalId: "t1",
    data: Buffer.from("!", "utf8").toString("base64")
  });
  assert.equal(rec.chunks.map((chunk) => chunk.text).join(""), "hi!");

  feed(bridge, { sessionUpdate: "terminal_update", terminalId: "t1", exitStatus: { exitCode: 0 } });
  await flush();
  assert.equal(rec.status, "completed");
  assert.equal(rec.outcome.detail, "exit code: 0");

  feed(bridge, {
    sessionUpdate: "state_update",
    state: "idle",
    background: [{ type: "terminal", terminalId: "t1" }]
  });
  assert.equal(jobs.records.size, 1);
  assert.equal(cancels.length, 0);
});

test("user stop throws for non-cancellable items instead of sticking in stopping", async () => {
  const jobs = createMemoryJobs();
  const cancels = [];
  const bridge = new BackgroundJobs({
    jobs,
    owner: "dsh-1",
    cancel: (target) => { cancels.push(target); return true; }
  });

  feed(bridge, {
    sessionUpdate: "tool_call",
    toolCallId: "call-1",
    title: "Read notes",
    status: "in_progress",
    capabilities: { cancel: {} },
    content: [{ type: "content", content: { type: "text", text: "scanning" } }]
  });
  feed(bridge, {
    sessionUpdate: "terminal_update",
    terminalId: "t-quiet",
    command: "sleep 10"
  });
  feed(bridge, {
    sessionUpdate: "state_update",
    state: "running",
    background: [
      { type: "tool_call", toolCallId: "call-1" },
      { type: "terminal", terminalId: "t-quiet" }
    ]
  });

  const tool = [...jobs.records.values()].find((rec) => rec.spec.label === "Read notes");
  const term = [...jobs.records.values()].find((rec) => rec.spec.label === "sleep 10");
  assert.equal(tool.spec.kind, "tool");
  assert.equal(jobs.kill(tool.id, "dsh-1", "cancelled by the user"), "requested");
  assert.equal(cancels.length, 1);
  assert.equal(cancels[0].type, "tool_call");
  assert.equal(cancels[0].id, "call-1");
  assert.equal(tool.status, "stopping");

  assert.throws(
    () => jobs.kill(term.id, "dsh-1", "cancelled by the user"),
    /cannot be stopped/
  );
  assert.equal(term.status, "running", "failed stop leaves the job running rather than stuck in stopping");
  assert.equal(cancels.length, 1);

  feed(bridge, { sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "cancelled" });
  await flush();
  assert.equal(tool.status, "killed");

  // Teardown kill still succeeds cleanly even on non-cancellable items.
  assert.equal(jobs.kill(term.id, "dsh-1", "owner disposed"), "requested");
  await flush();
  assert.equal(term.status, "killed");
});

test("subagent text lands on the job with kind=subagent and child snapshots stay isolated", async () => {
  const jobs = createMemoryJobs();
  const bridge = new BackgroundJobs({ jobs, owner: "dsh-1", cancel: () => false });

  feed(bridge, {
    sessionUpdate: "state_update",
    state: "idle",
    background: [{ type: "terminal", terminalId: "child-term" }]
  }, "child-1");
  assert.equal(jobs.records.size, 0);

  feed(bridge, {
    sessionUpdate: "subagent_update",
    sessionId: "child-1",
    title: "Audit",
    capabilities: { cancel: {} },
    state: { state: "running" }
  });
  feed(bridge, {
    sessionUpdate: "state_update",
    state: "running",
    background: [{ type: "subagent", sessionId: "child-1" }]
  });
  feed(bridge, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "found it" }
  }, "child-1");
  const rec = [...jobs.records.values()][0];
  assert.equal(rec.spec.kind, "subagent");
  assert.equal(rec.spec.label, "Audit");
  assert.equal(rec.chunks.map((chunk) => chunk.text).join(""), "found it");
  assert.equal(rec.spec.toolCall, undefined);

  feed(bridge, { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" }, "child-1");
  assert.equal(rec.status, "running");
  feed(bridge, { sessionUpdate: "state_update", state: "idle", background: [] });
  await flush();
  assert.equal(rec.status, "completed");
});

test("CodeBuddy initialize advertises terminalOutput capabilities and terminal_update registers + cancels job", async () => {
  const cbInit = initializeParams("codebuddy");
  assert.deepEqual(cbInit.clientCapabilities._meta["codebuddy.ai"], {
    terminalOutput: true,
    terminalOutputChunk: true,
    question: true
  });
  assert.equal(initializeParams("grok").clientCapabilities._meta, undefined);

  await withTempDir(async (dir) => {
    const script = join(dir, "cb-agent.mjs");
    writeFileSync(script, `
      import readline from "node:readline";
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          const cbMeta = msg.params?.clientCapabilities?._meta?.["codebuddy.ai"] || {};
          send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, _meta: { seen: cbMeta } } });
        } else if (msg.method === "session/new") {
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "cb-root" } });
        } else if (msg.method === "session/prompt") {
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "cb-root",
              update: {
                sessionUpdate: "terminal_update",
                terminalId: "term_1",
                command: "sleep 30",
                output: { data: Buffer.from("boot\\n", "utf8").toString("base64") },
                _meta: { "codebuddy.ai/traceparent": "00-abc-def-01" }
              }
            }
          });
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "cb-root",
              update: {
                sessionUpdate: "terminal_output_chunk",
                terminalId: "term_1",
                data: Buffer.from("tick\\n", "utf8").toString("base64")
              }
            }
          });
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        } else if (msg.method === "_codebuddy.ai/session/cancelBackgroundTask") {
          send({ jsonrpc: "2.0", id: msg.id, result: { outcome: "cancelled", terminalId: msg.params.terminalId } });
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "cb-root",
              update: {
                sessionUpdate: "terminal_update",
                terminalId: msg.params.terminalId,
                exitStatus: { exitCode: null, signal: "SIGTERM" },
                _meta: { "codebuddy.ai": { end: { reason: "cancelled-by-user" } } }
              }
            }
          });
        }
      });
    `, "utf8");

    const jobs = createMemoryJobs({ requireController: true });
    const agent = { id: "dsh-cb", ctx: { jobs } };
    ensureAcpJobController(agent);

    const host = new AcpSessionRuntime({ command: process.execPath, args: [script], agentId: "codebuddy" });
    attachBackgroundJobs(host, { jobs, owner: "dsh-cb" });
    try {
      await host.prompt("run bg", dir, { onEvent() {} });
      assert.equal(jobs.records.size, 1);
      const rec = [...jobs.records.values()][0];
      assert.equal(rec.spec.kind, "bash");
      assert.equal(rec.spec.label, "sleep 30");
      assert.equal(rec.chunks.map((c) => c.text).join(""), "boot\ntick\n");
      assert.equal(rec.status, "running");

      assert.equal(jobs.kill(rec.id, "dsh-cb", "cancelled by the user"), "requested");
      const deadline = Date.now() + 1000;
      while (rec.status !== "killed" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      await flush();
      assert.equal(rec.status, "killed");
    } finally {
      host.dispose();
    }
  });
});

test("Grok _x.ai/* background tasks register, tail output_file without duplication, settle, and support _x.ai/task/kill", async () => {
  await withTempDir(async (dir) => {
    const outFile = join(dir, "grok-bg.log");
    writeFileSync(outFile, "line1\n", "utf8");
    const script = join(dir, "grok-agent.mjs");
    writeFileSync(script, `
      import readline from "node:readline";
      import { appendFileSync } from "node:fs";
      const outFile = ${JSON.stringify(outFile)};
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (msg.method === "session/new") {
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "grok-root" } });
        } else if (msg.method === "session/prompt") {
          send({
            jsonrpc: "2.0",
            method: "_x.ai/task_backgrounded",
            params: {
              sessionId: "grok-root",
              update: {
                sessionUpdate: "task_backgrounded",
                tool_call_id: "call-1",
                task_id: "task-a",
                command: "sleep 3 && echo done",
                output_file: outFile,
                description: "Delayed echo"
              }
            }
          });
          send({
            jsonrpc: "2.0",
            method: "_x.ai/session_notification",
            params: {
              sessionId: "grok-root",
              update: {
                sessionUpdate: "background_tasks",
                tasks: [
                  { task_id: "task-a", command: "sleep 3 && echo done", kind: "bash", status: "running", output_file: outFile },
                  { task_id: "task-b", command: "tail -f /dev/null", kind: "bash", status: "running" }
                ]
              }
            }
          });
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          setTimeout(() => {
            appendFileSync(outFile, "line2\\n", "utf8");
          }, 25);
          setTimeout(() => {
            send({
              jsonrpc: "2.0",
              method: "_x.ai/task_completed",
              params: {
                sessionId: "grok-root",
                update: {
                  sessionUpdate: "task_completed",
                  task_snapshot: {
                    task_id: "task-a",
                    command: "sleep 3 && echo done",
                    output: "line1\\nline2\\nline3\\n",
                    exit_code: 0,
                    signal: null,
                    completed: true,
                    kind: "bash",
                    explicitly_killed: false
                  }
                }
              }
            });
          }, 80);
        } else if (msg.method === "_x.ai/task/kill") {
          send({ jsonrpc: "2.0", id: msg.id, result: { killed: true } });
          send({
            jsonrpc: "2.0",
            method: "_x.ai/task_completed",
            params: {
              sessionId: "grok-root",
              update: {
                sessionUpdate: "task_completed",
                task_snapshot: {
                  task_id: msg.params.taskId,
                  command: "tail -f /dev/null",
                  exit_code: null,
                  signal: "SIGTERM",
                  completed: true,
                  kind: "bash",
                  explicitly_killed: true
                }
              }
            }
          });
        }
      });
    `, "utf8");

    const jobs = createMemoryJobs({ requireController: true });
    const agent = { id: "dsh-grok", ctx: { jobs } };
    ensureAcpJobController(agent);

    const host = new AcpSessionRuntime({ command: process.execPath, args: [script], agentId: "grok" });
    const bridge = attachBackgroundJobs(host, { jobs, owner: "dsh-grok" });
    bridge.pollIntervalMs = 20;
    try {
      await host.prompt("run bg", dir, { onEvent() {} });
      assert.equal(jobs.records.size, 2);
      const taskA = [...jobs.records.values()].find((r) => r.spec.label === "sleep 3 && echo done");
      const taskB = [...jobs.records.values()].find((r) => r.spec.label === "tail -f /dev/null");
      assert.equal(taskA.spec.kind, "bash");
      assert.equal(taskA.spec.toolCall.callId, "call-1");

      const deadline = Date.now() + 1500;
      while (taskA.status !== "completed" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      await flush();
      assert.equal(taskA.status, "completed");
      assert.equal(taskA.outcome.detail, "exit code: 0");
      assert.equal(taskA.chunks.map((c) => c.text).join(""), "line1\nline2\nline3\n");

      assert.equal(jobs.kill(taskB.id, "dsh-grok", "cancelled by the user"), "requested");
      const deadlineB = Date.now() + 1500;
      while (taskB.status !== "killed" && Date.now() < deadlineB) {
        await new Promise((r) => setTimeout(r, 20));
      }
      await flush();
      assert.equal(taskB.status, "killed");
    } finally {
      host.dispose();
    }
  });
});

test("Claude v1 async_task_* lifecycle registers, updates progress, and settles", async () => {
  const jobs = createMemoryJobs();
  const cancels = [];
  const bridge = new BackgroundJobs({
    jobs,
    owner: "dsh-1",
    cancel: (target) => { cancels.push(target); return true; }
  });

  feed(bridge, {
    sessionUpdate: "async_task_spawned",
    asyncTaskId: "at-1",
    name: "Build",
    taskType: "shell",
    description: "npm run build",
    canStop: true,
    toolCallId: "call-9"
  });
  assert.equal(jobs.records.size, 1);
  const rec = [...jobs.records.values()][0];
  assert.equal(rec.spec.kind, "bash");
  assert.equal(rec.spec.label, "npm run build");
  assert.equal(rec.spec.toolCall.callId, "call-9");

  feed(bridge, {
    sessionUpdate: "async_task_progress",
    asyncTaskId: "at-1",
    summary: "compiling 50%"
  });
  assert.equal(rec.progress, "compiling 50%");

  assert.equal(jobs.kill(rec.id, "dsh-1", "cancelled by the user"), "requested");
  assert.equal(cancels.length, 1);
  assert.equal(cancels[0].cancelProtocol, "claude_async_task");

  feed(bridge, {
    sessionUpdate: "async_task_state_update",
    asyncTaskId: "at-1",
    state: "stopped"
  });
  await flush();
  assert.equal(rec.status, "killed");
});

test("replay hides snapshots, missing controller logs warning, and director skips evicting hosts with live jobs", async () => {
  const warnings = [];
  const jobs = createMemoryJobs({ requireController: true });
  const broken = new BackgroundJobs({
    jobs,
    owner: "dsh-1",
    logger: { warn: (msg) => warnings.push(msg) }
  });
  feed(broken, { sessionUpdate: "state_update", state: "running", background: [{ type: "terminal", terminalId: "t1" }] });
  assert.equal(broken.live.size, 0);
  assert.equal(warnings.length, 1);

  const liveJobs = createMemoryJobs();
  const bridge = new BackgroundJobs({ jobs: liveJobs, owner: "dsh-1", cancel: () => true });
  bridge.ingest({
    sessionId: "root",
    update: { sessionUpdate: "state_update", state: "running", background: [{ type: "terminal", terminalId: "t1" }] }
  }, { rootSessionId: "root", replaying: true });
  assert.equal(liveJobs.records.size, 0);

  // Director idle eviction must skip hosts with running background jobs.
  const director = new AcpDirector({ idleTtlMs: 100 });
  const fakeHost = {
    busy: false,
    permissions: new Map(),
    elicitations: new Map(),
    lastActivityAt: 0,
    backgroundJobs: bridge,
    disposed: false,
    dispose() { this.disposed = true; }
  };
  director.hosts.set("s1::grok", fakeHost);
  feed(bridge, { sessionUpdate: "terminal_update", terminalId: "t1", command: "watch", capabilities: { cancel: {} } });
  feed(bridge, { sessionUpdate: "state_update", state: "running", background: [{ type: "terminal", terminalId: "t1" }] });

  assert.equal(director.evictIdle(10_000), 0);
  assert.equal(fakeHost.disposed, false);

  const rec = [...liveJobs.records.values()][0];
  assert.equal(liveJobs.kill(rec.id, "dsh-1", "owner disposed"), "requested");
  await flush();
  assert.equal(rec.status, "killed");
  assert.equal(director.evictIdle(10_000), 1);
  assert.equal(fakeHost.disposed, true);
  director.dispose();
});

test("ending a turn leaves the background job running and attaches controller via TurnMachine", async () => {
  const jobs = createMemoryJobs({ requireController: true });
  const host = {
    sessionId: "acp-root",
    replaying: false,
    async prompt() {
      this.onSessionEvent({
        sessionId: "acp-root",
        update: { sessionUpdate: "subagent_update", sessionId: "child-1", title: "Audit", capabilities: { cancel: {} } }
      });
      this.onSessionEvent({
        sessionId: "acp-root",
        update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", background: [{ type: "subagent", sessionId: "child-1" }] }
      });
      return { stopReason: "end_turn" };
    }
  };
  const turn = new TurnMachine({
    host,
    sessionId: "dsh-1",
    agent: { id: "dsh-1", ctx: { jobs }, session: { id: "dsh-1", header: { cwd: "/tmp" } } },
    ctx: { jobs },
    label: "ACP",
    prompt: "go",
    cwd: "/tmp"
  });
  await turn.promptPromise;
  await turn.cleanup();
  assert.equal(jobs.records.size, 1);
  const rec = [...jobs.records.values()][0];
  assert.equal(rec.status, "running");
  assert.equal(rec.spec.kind, "subagent");
  assert.equal(rec.spec.owner, "dsh-1");

  host.onSessionEvent({
    sessionId: "child-1",
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } }
  });
  host.onSessionEvent({
    sessionId: "acp-root",
    update: { sessionUpdate: "state_update", state: "idle", background: [] }
  });
  await flush();
  assert.equal(rec.status, "completed");
  assert.equal(rec.chunks.map((chunk) => chunk.text).join(""), "done");
  assert.equal(attachBackgroundJobs(host, { jobs, owner: "dsh-1" }), host.backgroundJobs);
});

test("session updates after idle still move the background job", async () => {
  await withTempDir(async (dir) => {
    const script = join(dir, "agent.mjs");
    writeFileSync(script, `
      import readline from "node:readline";
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: { info: { name: "v2" }, capabilities: { session: {} } } });
        } else if (msg.method === "session/new") {
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "root-9" } });
        } else if (msg.method === "session/prompt") {
          send({ jsonrpc: "2.0", id: msg.id, result: { messageId: "m1" } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "root-9", update: { sessionUpdate: "terminal_update", terminalId: "t1", command: "npm test", capabilities: { cancel: {} }, output: { data: Buffer.from("hi", "utf8").toString("base64") } } } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "root-9", update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", background: [{ type: "terminal", terminalId: "t1" }] } } });
          setTimeout(() => {
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "root-9", update: { sessionUpdate: "terminal_update", terminalId: "t1", exitStatus: { exitCode: 0 } } } });
          }, 40);
        }
      });
    `, "utf8");

    const jobs = createMemoryJobs();
    const host = new AcpSessionRuntime({ command: process.execPath, args: [script], idleQuietMs: 10 });
    attachBackgroundJobs(host, { jobs, owner: "dsh-1" });
    try {
      await host.prompt("run", dir, { onEvent() {} });
      assert.equal(jobs.records.size, 1);
      const rec = [...jobs.records.values()][0];
      assert.equal(rec.status, "running");
      assert.equal(rec.chunks.map((chunk) => chunk.text).join(""), "hi");
      const deadline = Date.now() + 1000;
      while (rec.status !== "completed" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await flush();
      assert.equal(rec.status, "completed");
      assert.equal(rec.outcome.detail, "exit code: 0");
    } finally {
      host.dispose();
    }
  });
});

test("ACP v2 backgrounded tool/terminal does not block root idle turn settlement", async () => {
  await withTempDir(async (dir) => {
    const script = join(dir, "v2-bg-idle.mjs");
    writeFileSync(script, `
      import readline from "node:readline";
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: { info: { name: "codex-v2" }, capabilities: { session: {} } } });
        } else if (msg.method === "session/new") {
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "cx-root" } });
        } else if (msg.method === "session/prompt") {
          send({ jsonrpc: "2.0", id: msg.id, result: { messageId: "m1" } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "cx-root", update: { sessionUpdate: "tool_call", toolCallId: "exec-1", title: "sleep 30", status: "in_progress" } } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "cx-root", update: { sessionUpdate: "terminal_update", terminalId: "exec-1", command: "sleep 30", capabilities: { cancel: {} } } } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "cx-root", update: { sessionUpdate: "state_update", state: "running", background: [{ type: "terminal", terminalId: "exec-1" }] } } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "cx-root", update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } } });
        }
      });
    `, "utf8");

    const jobs = createMemoryJobs();
    const host = new AcpSessionRuntime({
      command: process.execPath,
      args: [script],
      agentId: "codex",
      idleQuietMs: 10,
      idleToolGraceMs: 5000,
      idleToolFallbackMs: 15000
    });
    attachBackgroundJobs(host, { jobs, owner: "dsh-cx" });
    try {
      const started = Date.now();
      await host.prompt("run bg", dir, { onEvent() {} });
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 2000, `expected quick idle settle while background runs, took ${elapsed}ms`);
      assert.equal(jobs.records.size, 1);
      const rec = [...jobs.records.values()][0];
      assert.equal(rec.status, "running");
      assert.equal(rec.spec.kind, "bash");
      assert.equal(rec.spec.label, "sleep 30");
    } finally {
      host.dispose();
    }
  });
});

test("Grok task_completed without snap.output flushes trailing output_file bytes and stitches split UTF-8", async () => {
  await withTempDir(async (dir) => {
    const outFile = join(dir, "utf8-tail.log");
    const fullUtf8 = Buffer.from("hello 你好世界\n", "utf8");
    // Write first part ending mid-character (first byte of '你').
    const splitAt = 7;
    writeFileSync(outFile, fullUtf8.subarray(0, splitAt));

    const jobs = createMemoryJobs();
    const bridge = new BackgroundJobs({ jobs, owner: "dsh-1", pollIntervalMs: 0 });
    feed(bridge, {
      sessionUpdate: "task_backgrounded",
      task_id: "t-utf8",
      command: "echo utf8",
      output_file: outFile
    });
    const rec = [...jobs.records.values()][0];
    assert.equal(rec.chunks.map((c) => c.text).join(""), "hello ");

    // Append rest of the UTF-8 character and final line right before task_completed (with no snap.output).
    appendFileSync(outFile, fullUtf8.subarray(splitAt));
    feed(bridge, {
      sessionUpdate: "task_completed",
      task_snapshot: {
        task_id: "t-utf8",
        command: "echo utf8",
        exit_code: 0,
        completed: true
      }
    });
    await flush();
    assert.equal(rec.status, "completed");
    assert.equal(rec.chunks.map((c) => c.text).join(""), "hello 你好世界\n");
    assert.equal(bridge.meta.get("grok_task:t-utf8").output, "");
  });
});

test("BackgroundJobs avoids retaining completed foreground tool outputs and bounds cached metadata", async () => {
  const jobs = createMemoryJobs();
  const bridge = new BackgroundJobs({ jobs, owner: "dsh-1" });
  const big = "X".repeat(64 * 1024);

  for (let i = 0; i < 160; i += 1) {
    feed(bridge, {
      sessionUpdate: "tool_call",
      toolCallId: `fg-${i}`,
      title: `Read file ${i}`,
      status: "completed",
      rawOutput: big
    });
  }
  assert.equal(jobs.records.size, 0);
  assert.ok(bridge.meta.size <= 128, `expected bounded meta cache, got ${bridge.meta.size}`);
  for (const meta of bridge.meta.values()) {
    assert.equal(meta.output, "", "completed foreground tools must not retain output buffers");
  }
});


test("ensureAcpJobController attaches immediately when jobs is already on the agent ctx", () => {
  let attached = 0;
  const agent = {
    id: "dsh-immediate",
    ctx: {
      jobs: { attachController: (name) => { attached += 1; assert.equal(name, "dsh-acp-client"); return () => {}; } }
    }
  };
  assert.equal(ensureAcpJobController(agent), true);
  assert.equal(attached, 1);
  // Idempotent per agent.
  assert.equal(ensureAcpJobController(agent), false);
  assert.equal(attached, 1);
});

test("ensureAcpJobController falls back to inject when jobs is not immediately readable", () => {
  let attached = 0;
  let injected = 0;
  const agent = {
    id: "dsh-deferred",
    ctx: {
      inject(deps, cb) {
        injected += 1;
        assert.deepEqual(deps, ["jobs"]);
        cb({ jobs: { attachController: () => { attached += 1; return () => {}; } } });
      }
    }
  };
  assert.equal(ensureAcpJobController(agent), true);
  assert.equal(injected, 1);
  assert.equal(attached, 1);
});

test("BackgroundJobs preserves numeric exitCode on JobOutcome, avoids echoing label into progress, and passes allowedRoots", async () => {
  await withTempDir(async (workspaceDir) => {
    const jobs = createMemoryJobs();
    const host = { agentId: "grok", sessionId: "root" };
    const bridge = attachBackgroundJobs(host, {
      jobs,
      owner: "dsh-1",
      allowedRoots: [workspaceDir]
    });

    // Non-zero terminal exit code must be exposed as outcome.exitCode so DSH renders failed status.
    feed(bridge, { sessionUpdate: "terminal_update", terminalId: "t-fail", command: "npm run lint" });
    feed(bridge, { sessionUpdate: "state_update", state: "running", background: [{ type: "terminal", terminalId: "t-fail" }] });
    const termRec = [...jobs.records.values()][0];
    assert.equal(termRec.progress, "", "terminal start should not duplicate label into progress");

    feed(bridge, { sessionUpdate: "terminal_update", terminalId: "t-fail", exitStatus: { exitCode: 2 } });
    await flush();
    assert.equal(termRec.status, "completed");
    assert.equal(termRec.outcome.exitCode, 2);
    assert.equal(termRec.outcome.detail, "exit code: 2");

    // Grok task with workspace-local output_file tails via allowedRoots and exposes exitCode.
    const wsOut = join(workspaceDir, "bg.log");
    writeFileSync(wsOut, "line1\n", "utf8");
    feed(bridge, {
      sessionUpdate: "task_backgrounded",
      task_id: "g-fail",
      command: "pytest",
      output_file: wsOut
    });
    const grokRec = [...jobs.records.values()][1];
    assert.equal(grokRec.progress, "");
    assert.equal(grokRec.chunks.map((c) => c.text).join(""), "line1\n");

    feed(bridge, {
      sessionUpdate: "task_completed",
      task_snapshot: { task_id: "g-fail", command: "pytest", exit_code: 1, completed: true }
    });
    await flush();
    assert.equal(grokRec.status, "completed");
    assert.equal(grokRec.outcome.exitCode, 1);
    assert.equal(grokRec.outcome.detail, "exit code: 1");
  });
});

test("BackgroundJobs treats v0.4 'session stopped' kill reason as teardown even for non-cancellable jobs", async () => {
  const jobs = createMemoryJobs();
  const host = { agentId: "claude", sessionId: "root" };
  const bridge = attachBackgroundJobs(host, { jobs, owner: "dsh-1" });

  // Non-cancellable tool_call background job (no cancel capability).
  feed(bridge, {
    sessionUpdate: "state_update",
    state: "running",
    background: [{ type: "tool_call", toolCallId: "tc-nc", title: "long build" }]
  });
  const rec = [...jobs.records.values()][0];
  assert.ok(rec, "job should be registered");
  assert.doesNotThrow(() => jobs.kill(rec.id, "dsh-1", "session stopped"));
  await flush();
  assert.equal(rec.status, "killed");
});
