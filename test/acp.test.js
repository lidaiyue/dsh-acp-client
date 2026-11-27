import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  AcpHost,
  CLIENT_INFO,
  WorkspaceError,
  initializeParams,
  isV2Protocol,
  permissionView,
  resolveConfig
} from "../lib/acp.js";
import {
  answerPermission,
  pendingPermissionIds,
  waitForPermissionAnswer
} from "../lib/permission-bridge.js";
import { createSessionStore } from "../lib/session-store.js";

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, "fake-agent.mjs");

function fakeConfig(env = {}) {
  return {
    command: process.execPath,
    args: [FAKE],
    env,
    idleToolGraceMs: 80,
    idleQuietMs: 40
  };
}

async function withWorkspace(fn) {
  const dir = await mkdtemp(join(tmpdir(), "dsh-acp-"));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

function eventsOf(transcript, type) {
  return transcript.filter((event) => event.type === type);
}

function textJoined(transcript) {
  return eventsOf(transcript, "text").map((event) => event.text).join("");
}

test("resolveConfig defaults to codebuddy --acp", () => {
  const resolved = resolveConfig({});
  assert.equal(resolved.command, "codebuddy");
  assert.deepEqual(resolved.args, ["--acp"]);
  assert.equal(resolved.env, undefined);
});

test("initialize params work for both ACP v1 and v2", () => {
  const params = initializeParams();
  assert.equal(params.protocolVersion, 2);
  assert.deepEqual(params.info, CLIENT_INFO);
  assert.deepEqual(params.clientInfo, CLIENT_INFO);
  assert.equal(params.clientInfo.name, "dsh-acp-client");
  assert.equal(params.clientCapabilities.fs.readTextFile, false);
  assert.equal(params.clientCapabilities.fs.writeTextFile, false);
  assert.equal(params.clientCapabilities.terminal, false);
  assert.deepEqual(params.clientCapabilities.session, { notices: {}, compaction: {} });
  assert.deepEqual(params.clientCapabilities.subagents, {});
  assert.deepEqual(params.capabilities.elicitation, { form: {} });
  assert.deepEqual(params.clientCapabilities.elicitation, { form: {} });
  assert.equal(isV2Protocol({ protocolVersion: 2, info: CLIENT_INFO }), true);
  assert.equal(isV2Protocol({ protocolVersion: 2, agentInfo: CLIENT_INFO, agentCapabilities: {} }), false);
  assert.equal(isV2Protocol({ protocolVersion: 1 }), false);
});

test("assertWorkspace rejects relative, missing, and file paths", async () => {
  const host = new AcpHost(fakeConfig());
  await assert.rejects(() => host.prompt("hi", "relative/path"), (err) => {
    assert.equal(err instanceof WorkspaceError, true);
    assert.equal(err.code, "cwd-not-absolute");
    return true;
  });
  await assert.rejects(() => host.prompt("hi", "/definitely/missing/dsh-acp-client-cwd"), (err) => {
    assert.equal(err.code, "cwd-missing");
    return true;
  });
  await assert.rejects(() => host.prompt("hi", ""), (err) => {
    assert.equal(err.code, "cwd-required");
    return true;
  });
  await withWorkspace(async (dir) => {
    const file = join(dir, "note.txt");
    await writeFile(file, "x");
    await assert.rejects(() => host.prompt("hi", file), (err) => {
      assert.equal(err.code, "cwd-not-directory");
      return true;
    });
  });
  host.dispose();
});

test("a fake v1 agent streams thought and text then returns stopReason", async () => {
  await withWorkspace(async (dir) => {
    const host = new AcpHost(fakeConfig());
    try {
      const seen = [];
      const result = await host.prompt("hello there", dir, { onEvent: (event) => seen.push(event) });
      assert.equal(result.stopReason, "end_turn");
      assert.equal(textJoined(seen), "hello world (1)");
      assert.equal(eventsOf(seen, "thought")[0].text, "thinking");
      assert.equal(eventsOf(seen, "user")[0].text, "hello there");
      assert.equal(eventsOf(seen, "done")[0].stopReason, "end_turn");
      assert.equal(host.status().running, true);
      assert.equal(host.status().cwd, dir);
    } finally {
      host.dispose();
    }
  });
});

test("a second prompt in the same workspace reuses the agent process", async () => {
  await withWorkspace(async (dir) => {
    const trace = join(dir, "trace.jsonl");
    const host = new AcpHost(fakeConfig({ FAKE_ACP_TRACE: trace }));
    try {
      const first = await host.prompt("one", dir);
      const second = await host.prompt("two", dir);
      assert.equal(textJoined(first.transcript), "hello world (1)");
      assert.equal(textJoined(second.transcript), "hello world (2)");
      const lines = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      const methods = lines.filter((row) => row.type === "request").map((row) => row.method);
      assert.deepEqual(methods, ["initialize", "session/new", "session/prompt", "session/prompt"]);
    } finally {
      host.dispose();
    }
  });
});

test("a fake v2 agent finishes on state_update idle after session/prompt returns", async () => {
  await withWorkspace(async (dir) => {
    const host = new AcpHost(fakeConfig({ FAKE_ACP_PROTOCOL: "2" }));
    try {
      const result = await host.prompt("v2 please", dir);
      assert.equal(result.stopReason, "end_turn");
      assert.equal(textJoined(result.transcript), "hello world (1)");
    } finally {
      host.dispose();
    }
  });
});

test("a v2 prompt that returns stopReason early still waits for later tools and idle", async () => {
  await withWorkspace(async (dir) => {
    const host = new AcpHost(fakeConfig({ FAKE_ACP_PROTOCOL: "2" }));
    try {
      const result = await host.prompt("early-stop please", dir);
      assert.equal(result.stopReason, "end_turn");
      const tools = eventsOf(result.transcript, "tool");
      assert.equal(tools.length, 2);
      assert.equal(tools[0].name, "ViewImage");
      assert.equal(tools[0].status, "pending");
      assert.equal(tools[1].status, "completed");
      assert.match(textJoined(result.transcript), /I can see the image/);
    } finally {
      host.dispose();
    }
  });
});


test("a v2 whole message does not repeat text its chunks already sent", async () => {
  await withWorkspace(async (dir) => {
    const host = new AcpHost(fakeConfig({ FAKE_ACP_PROTOCOL: "2" }));
    try {
      const result = await host.prompt("dup-message please", dir);
      assert.equal(textJoined(result.transcript), "hello hello world");
    } finally {
      host.dispose();
    }
  });
});

test("a v2 tool that never finishes does not leave the session busy", async () => {
  await withWorkspace(async (dir) => {
    const host = new AcpHost({
      ...fakeConfig({ FAKE_ACP_PROTOCOL: "2" }),
      idleToolFallbackMs: 40
    });
    try {
      const result = await Promise.race([
        host.prompt("idle-then-stuck please", dir),
        new Promise((_, reject) => setTimeout(() => reject(new Error("turn hung")), 1000))
      ]);
      assert.equal(result.stopReason, "end_turn");
      assert.equal(eventsOf(result.transcript, "tool").at(-1).status, "in_progress");
      const next = await host.prompt("hello", dir);
      assert.equal(next.stopReason, "end_turn");
    } finally {
      host.dispose();
    }
  });
});

test("v2 reopens a saved session with session/resume", async () => {
  await withWorkspace(async (dir) => {
    const store = createSessionStore({ path: join(dir, "sessions.json") });
    const trace = join(dir, "trace.jsonl");
    const hooks = { sessionStore: store, dshSessionId: "s1", agentId: "claude" };
    const env = { FAKE_ACP_PROTOCOL: "2", FAKE_ACP_TRACE: trace };
    const first = new AcpHost(fakeConfig(env), hooks);
    try {
      await first.prompt("one", dir);
    } finally {
      first.dispose();
    }
    const second = new AcpHost(fakeConfig(env), hooks);
    try {
      const result = await second.prompt("two", dir);
      assert.match(textJoined(result.transcript), /hello world/);
      assert.equal(textJoined(result.transcript).includes("replayed-history"), false);
      const methods = (await readFile(trace, "utf8")).trim().split("\n")
        .map((line) => JSON.parse(line))
        .filter((row) => row.type === "request")
        .map((row) => row.method);
      assert.deepEqual(methods, ["initialize", "session/new", "session/prompt", "initialize", "session/resume", "session/prompt"]);
    } finally {
      second.dispose();
    }
  });
});

test("a v2 initialize that only has v1 fields is not treated as v2", () => {
  assert.equal(isV2Protocol({ protocolVersion: 2, info: { name: "x", version: "1" } }), true);
  assert.equal(isV2Protocol({ protocolVersion: 2, info: null, agentInfo: { name: "x" } }), false);
});

test("a stale idle before the turn starts does not end a v2 prompt", async () => {
  await withWorkspace(async (dir) => {
    const host = new AcpHost(fakeConfig({ FAKE_ACP_PROTOCOL: "2" }));
    try {
      const result = await host.prompt("stale-idle please", dir);
      assert.equal(result.stopReason, "end_turn");
      const tools = eventsOf(result.transcript, "tool");
      assert.equal(tools.at(-1).status, "completed");
      assert.match(textJoined(result.transcript), /found it/);
    } finally {
      host.dispose();
    }
  });
});

test("a v2 idle while a tool is open waits for the tool to finish", async () => {
  await withWorkspace(async (dir) => {
    const host = new AcpHost(fakeConfig({ FAKE_ACP_PROTOCOL: "2" }));
    try {
      const result = await host.prompt("idle-then-complete please", dir);
      assert.equal(result.stopReason, "end_turn");
      const tools = eventsOf(result.transcript, "tool");
      assert.equal(tools.at(-1).status, "completed");
      assert.match(textJoined(result.transcript), /search done/);
    } finally {
      host.dispose();
    }
  });
});

test("a v2 idle while a tool stays open past the grace window still waits for it", async () => {
  await withWorkspace(async (dir) => {
    const host = new AcpHost(fakeConfig({ FAKE_ACP_PROTOCOL: "2" }));
    try {
      const started = Date.now();
      const result = await host.prompt("idle-then-slow-complete please", dir);
      assert.ok(Date.now() - started >= 200, "turn must outlast the 80ms grace window");
      assert.equal(result.stopReason, "end_turn");
      const tools = eventsOf(result.transcript, "tool");
      assert.equal(tools.at(-1).status, "completed");
      assert.match(textJoined(result.transcript), /slow search done/);
    } finally {
      host.dispose();
    }
  });
});

test("a premature v2 idle is ignored when more tool work starts", async () => {
  await withWorkspace(async (dir) => {
    const host = new AcpHost(fakeConfig({ FAKE_ACP_PROTOCOL: "2" }));
    try {
      const result = await host.prompt("idle-then-more please", dir);
      assert.equal(result.stopReason, "end_turn");
      const tools = eventsOf(result.transcript, "tool");
      assert.equal(tools.some((tool) => tool.toolCallId === "t2" && tool.status === "completed"), true);
      assert.match(textJoined(result.transcript), /second wave/);
    } finally {
      host.dispose();
    }
  });
});

test("cancelling a v2 turn waiting for idle does not hang", async () => {
  await withWorkspace(async (dir) => {
    const host = new AcpHost(fakeConfig({ FAKE_ACP_PROTOCOL: "2" }));
    try {
      const ac = new AbortController();
      const turn = host.prompt("early-stop please", dir, {
        signal: ac.signal,
        onEvent: (event) => {
          if (event.type === "user") setTimeout(() => ac.abort(), 10);
        }
      });
      await assert.rejects(turn, (err) => {
        assert.match(String(err && err.message), /cancelled/);
        return true;
      });
    } finally {
      host.dispose();
    }
  });
});


test("cancelling a v1 turn still waiting for session/prompt does not hang", async () => {
  await withWorkspace(async (dir) => {
    const host = new AcpHost(fakeConfig());
    try {
      const ac = new AbortController();
      const turn = host.prompt("hang-prompt please", dir, {
        signal: ac.signal,
        onEvent: (event) => {
          if (event.type === "user") setTimeout(() => ac.abort(), 10);
        }
      });
      await assert.rejects(turn, (err) => {
        assert.match(String(err && err.message), /cancelled/);
        return true;
      });
    } finally {
      host.dispose();
    }
  });
});

test("cancelling a v2 turn that never goes idle does not hang", async () => {
  await withWorkspace(async (dir) => {
    const host = new AcpHost(fakeConfig({ FAKE_ACP_PROTOCOL: "2" }));
    try {
      const ac = new AbortController();
      const turn = host.prompt("hang-prompt please", dir, {
        signal: ac.signal,
        onEvent: (event) => {
          if (event.type === "user") setTimeout(() => ac.abort(), 10);
        }
      });
      await assert.rejects(turn, (err) => {
        assert.match(String(err && err.message), /cancelled/);
        return true;
      });
    } finally {
      host.dispose();
    }
  });
});

test("permissionView maps a v2 command subject onto an execute tool call", () => {
  const view = permissionView({
    sessionId: "s",
    title: "Run pwd",
    subject: { type: "command", command: "pwd" },
    options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }]
  }, "rpc-7");
  assert.equal(view.toolCallId, "rpc-7");
  assert.equal(view.toolCall.kind, "execute");
  assert.equal(view.toolCall.toolCallId, "rpc-7");
  assert.equal(view.title, "Run pwd");
});

test("a missing agent binary surfaces the spawn error", async () => {
  await withWorkspace(async (dir) => {
    const host = new AcpHost({
      command: "/definitely/missing/dsh-acp-agent-bin",
      args: [],
      loginName: "Claude"
    });
    try {
      await assert.rejects(() => host.prompt("hi", dir), (err) => {
        assert.match(String(err && err.message), /无法启动/);
        assert.equal(err.code, "exited");
        return true;
      });
      assert.match(String(host.lastError), /无法启动/);
    } finally {
      host.dispose();
    }
  });
});

test("two hosts keep distinct permission waiters for the same rpc id", async () => {
  await withWorkspace(async (dir) => {
    const hostA = new AcpHost(fakeConfig(), { dshSessionId: "s1", agentId: "claude" });
    const hostB = new AcpHost(fakeConfig(), { dshSessionId: "s2", agentId: "claude" });
    try {
      let eventA;
      let eventB;
      const turnA = hostA.prompt("need permission", dir, {
        onEvent: (event) => {
          if (event.type === "permission" && eventA === undefined) eventA = event;
        }
      });
      const turnB = hostB.prompt("need permission", dir, {
        onEvent: (event) => {
          if (event.type === "permission" && eventB === undefined) eventB = event;
        }
      });
      const started = Date.now();
      while ((eventA === undefined || eventB === undefined) && Date.now() - started < 5000) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(eventA && eventB);
      assert.notEqual(eventA.id, eventB.id);
      assert.match(eventA.id, /:perm:9001$/);
      assert.match(eventB.id, /:perm:9001$/);
      assert.match(eventA.id, /^s1::claude::/);
      assert.match(eventB.id, /^s2::claude::/);
      const waitA = waitForPermissionAnswer(eventA);
      const waitB = waitForPermissionAnswer(eventB);
      assert.deepEqual(pendingPermissionIds().sort(), [eventA.id, eventB.id].sort());
      assert.equal(answerPermission(eventA.id, { decision: "allow-once" }).ok, true);
      assert.deepEqual(await waitA, { decision: "allow-once" });
      assert.deepEqual(pendingPermissionIds(), [eventB.id]);
      await hostA.resolvePermission({ id: eventA.id, decision: "allow-once" });
      assert.equal(answerPermission(eventB.id, { decision: "reject" }).ok, true);
      await waitB;
      await hostB.resolvePermission({ id: eventB.id, decision: "reject" });
      const resultA = await turnA;
      const resultB = await turnB;
      assert.match(textJoined(resultA.transcript), /chose allow-once/);
      assert.match(textJoined(resultB.transcript), /chose reject-once/);
    } finally {
      hostA.dispose();
      hostB.dispose();
    }
  });
});

test("a permission request waits until resolvePermission", async () => {
  await withWorkspace(async (dir) => {
    const trace = join(dir, "trace.jsonl");
    const host = new AcpHost(fakeConfig({ FAKE_ACP_TRACE: trace }));
    try {
      let permission;
      const turn = host.prompt("need permission", dir, {
        onEvent: (event) => {
          if (event.type === "permission" && permission === undefined) {
            permission = event;
            setImmediate(() => {
              host.resolvePermission({ id: event.id, decision: "allow-once" }).catch(() => {});
            });
          }
        }
      });
      const result = await turn;
      assert.equal(result.stopReason, "end_turn");
      assert.match(textJoined(result.transcript), /chose allow-once/);
      const lines = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      const outcome = lines.find((row) => row.type === "permission-outcome");
      assert.equal(outcome.outcome.outcome.outcome, "selected");
      assert.equal(outcome.outcome.outcome.optionId, "allow-once");
    } finally {
      host.dispose();
    }
  });
});

test("a permission event carries toolCallId, description, and full options from a v2 subject", async () => {
  await withWorkspace(async (dir) => {
    const host = new AcpHost(fakeConfig());
    try {
      let permission;
      const turn = host.prompt("need permission subject", dir, {
        onEvent: (event) => {
          if (event.type === "permission" && permission === undefined) {
            permission = event;
            setImmediate(() => {
              host.resolvePermission({ id: event.id, decision: "allow-once" }).catch(() => {});
            });
          }
        }
      });
      const result = await turn;
      assert.equal(result.stopReason, "end_turn");
      assert.equal(permission.toolCallId, "t1");
      assert.equal(permission.description, "Allow the Agent to run ls");
      assert.equal(permission.title, "Approve file edit?");
      assert.deepEqual(permission.options.map((item) => item.kind), [
        "allow_once",
        "allow_always",
        "reject_once",
        "reject_always"
      ]);
      assert.match(textJoined(result.transcript), /chose allow-once/);
    } finally {
      host.dispose();
    }
  });
});

test("resolvePermission can select allow_always by kind or optionId", async () => {
  await withWorkspace(async (dir) => {
    const trace = join(dir, "trace.jsonl");
    const host = new AcpHost(fakeConfig({ FAKE_ACP_TRACE: trace }));
    try {
      const turn = host.prompt("need always permission", dir, {
        onEvent: (event) => {
          if (event.type === "permission") {
            setImmediate(() => {
              host.resolvePermission({ id: event.id, decision: "allow-always" }).catch(() => {});
            });
          }
        }
      });
      const result = await turn;
      assert.match(textJoined(result.transcript), /chose allow-always/);
      const outcome = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
        .find((row) => row.type === "permission-outcome");
      assert.equal(outcome.outcome.outcome.outcome, "selected");
      assert.equal(outcome.outcome.outcome.optionId, "allow-always");
    } finally {
      host.dispose();
    }
  });
});

test("a permission timeout answers cancelled and a late allow is ignored", async () => {
  await withWorkspace(async (dir) => {
    const trace = join(dir, "trace.jsonl");
    const host = new AcpHost({ ...fakeConfig({ FAKE_ACP_TRACE: trace }), permissionTimeoutMs: 40 });
    try {
      let permission;
      const turn = host.prompt("need permission", dir, {
        onEvent: (event) => {
          if (event.type === "permission" && permission === undefined) permission = event;
        }
      });
      const result = await turn;
      assert.match(textJoined(result.transcript), /chose cancelled/);
      const lines = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      const outcome = lines.find((row) => row.type === "permission-outcome");
      assert.equal(outcome.outcome.outcome.outcome, "cancelled");
      const late = await host.resolvePermission({ id: permission.id, decision: "allow-once" });
      assert.equal(late.outcome, "cancelled");
      assert.equal(late.late, true);
      const later = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
        .filter((row) => row.type === "permission-outcome");
      assert.equal(later.length, 1);
      assert.equal(later[0].outcome.outcome.outcome, "cancelled");
    } finally {
      host.dispose();
    }
  });
});

test("an agent $/cancel_request cancels the pending permission", async () => {
  await withWorkspace(async (dir) => {
    const trace = join(dir, "trace.jsonl");
    const host = new AcpHost(fakeConfig({ FAKE_ACP_TRACE: trace }));
    try {
      const result = await host.prompt("need permission cancel-request", dir);
      assert.match(textJoined(result.transcript), /chose cancelled/);
      const outcome = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
        .find((row) => row.type === "permission-outcome");
      assert.equal(outcome.outcome.outcome.outcome, "cancelled");
    } finally {
      host.dispose();
    }
  });
});

test("cancelling a permission turn is not recorded as an error and the process stays up", async () => {
  await withWorkspace(async (dir) => {
    const host = new AcpHost(fakeConfig());
    const abort = new AbortController();
    const transcript = [];
    try {
      const first = host.prompt("need permission then drop", dir, {
        signal: abort.signal,
        onEvent: (event) => {
          transcript.push(event);
          if (event.type === "permission") abort.abort();
        }
      });
      await assert.rejects(first, (err) => err && err.code === "cancelled");
      assert.equal(eventsOf(transcript, "error").length, 0);
      assert.ok(transcript.some((event) => event.type === "done" && event.stopReason === "cancelled"));
      const second = await host.prompt("hello there", dir);
      assert.equal(second.stopReason, "end_turn");
      assert.match(textJoined(second.transcript), /hello/);
      assert.equal(host.status().busy, false);
      assert.equal(host.exited, false);
    } finally {
      host.dispose();
    }
  });
});

test("cancelling a hung prompt respawns the wedged process on the next turn", async () => {
  await withWorkspace(async (dir) => {
    const host = new AcpHost(fakeConfig());
    try {
      const ac = new AbortController();
      const hung = host.prompt("hang-prompt please", dir, {
        signal: ac.signal,
        onEvent: (event) => {
          if (event.type === "user") setTimeout(() => ac.abort(), 10);
        }
      });
      await assert.rejects(hung, (err) => err && err.code === "cancelled");
      const stuckPid = host.child && host.child.pid;
      const recovered = await host.prompt("hello after hang", dir);
      assert.equal(recovered.stopReason, "end_turn");
      assert.match(textJoined(recovered.transcript), /hello world/);
      assert.notEqual(host.child && host.child.pid, stuckPid);
    } finally {
      host.dispose();
    }
  });
});

test("setMode uses session/set_config_option and falls back to session/set_mode", async () => {
  await withWorkspace(async (dir) => {
    const trace = join(dir, "trace.jsonl");
    const host = new AcpHost(fakeConfig({ FAKE_ACP_TRACE: trace }));
    try {
      await host.openSession(dir);
      assert.equal(await host.setMode("plan"), true);
      assert.equal(host.currentModeId, "plan");
      assert.equal(host.modeSwitchMethod, "session/set_config_option");
    } finally {
      host.dispose();
    }

    const fallbackTrace = join(dir, "trace-fallback.jsonl");
    const fallbackHost = new AcpHost(fakeConfig({ FAKE_ACP_TRACE: fallbackTrace, FAKE_ACP_NO_SET_CONFIG: "1" }));
    try {
      await fallbackHost.openSession(dir);
      assert.equal(await fallbackHost.setMode("auto"), true);
      assert.equal(fallbackHost.currentModeId, "auto");
      assert.equal(fallbackHost.modeSwitchMethod, "session/set_mode");
    } finally {
      fallbackHost.dispose();
    }
  });
});

test("v2 state_update idle usage (Codex/Claude) and v1 _meta.usage (Grok) emit per-turn usage events", async () => {
  await withWorkspace(async (dir) => {
    const v2Turns = [
      { totalTokens: 14716, inputTokens: 3959, cachedReadTokens: 10752, cachedWriteTokens: 0, outputTokens: 5, thoughtTokens: 0 },
      { totalTokens: 14730, inputTokens: 133, cachedReadTokens: 14592, cachedWriteTokens: 0, outputTokens: 5, thoughtTokens: 0 }
    ];
    const v2Host = new AcpHost(fakeConfig({
      FAKE_ACP_PROTOCOL: "2",
      FAKE_ACP_USAGE_TURNS: JSON.stringify(v2Turns)
    }), { agentId: "codex" });
    try {
      const r1 = await v2Host.prompt("turn 1", dir);
      const r2 = await v2Host.prompt("turn 2", dir);
      assert.deepEqual(eventsOf(r1.transcript, "usage")[0].usage, {
        inputTokens: 3959,
        outputTokens: 5,
        totalTokens: 14716,
        cacheReadTokens: 10752,
        cacheWriteTokens: 0,
        reasoningTokens: 0
      });
      assert.deepEqual(eventsOf(r2.transcript, "usage")[0].usage, {
        inputTokens: 133,
        outputTokens: 5,
        totalTokens: 14730,
        cacheReadTokens: 14592,
        cacheWriteTokens: 0,
        reasoningTokens: 0
      });
    } finally {
      v2Host.dispose();
    }

    const grokTurns = [
      { inputTokens: 17261, outputTokens: 53, totalTokens: 17314, cachedReadTokens: 1664, cacheCreationTokens: 0, reasoningTokens: 52 },
      { inputTokens: 17339, outputTokens: 15, totalTokens: 17354, cachedReadTokens: 17152, cacheCreationTokens: 0, reasoningTokens: 14 }
    ];
    const grokHost = new AcpHost(fakeConfig({
      FAKE_ACP_USAGE_META: "1",
      FAKE_ACP_USAGE_TURNS: JSON.stringify(grokTurns)
    }), { agentId: "grok" });
    try {
      const r1 = await grokHost.prompt("turn 1", dir);
      const r2 = await grokHost.prompt("turn 2", dir);
      assert.deepEqual(eventsOf(r1.transcript, "usage")[0].usage, {
        inputTokens: 15597,
        outputTokens: 53,
        totalTokens: 17314,
        cacheReadTokens: 1664,
        cacheWriteTokens: 0,
        reasoningTokens: 52
      });
      assert.deepEqual(eventsOf(r2.transcript, "usage")[0].usage, {
        inputTokens: 187,
        outputTokens: 15,
        totalTokens: 17354,
        cacheReadTokens: 17152,
        cacheWriteTokens: 0,
        reasoningTokens: 14
      });
    } finally {
      grokHost.dispose();
    }
  });
});
