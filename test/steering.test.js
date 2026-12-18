import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";

import { AcpSessionRuntime } from "../src/protocol/runtime.js";
import { streamTurn } from "../src/dsh/adapter.js";
import { isHarnessSnapshot, userTurnContent, userTurnKey } from "../src/dsh/prompt.js";
import {
  TurnRegistry,
  cleanupAcpTurn,
  createAcpToolRegistry,
  markRootRegistryAgent
} from "../src/dsh/tool-executor.js";

function nodeScript(source) {
  return { command: process.execPath, args: ["-e", source] };
}

function makeFakeAgent(id, preset = "codebuddy") {
  const events = [];
  const session = {
    id,
    header: { cwd: tmpdir(), agentPreset: preset },
    append(type, data, opts) {
      const ev = { seq: events.length + 1, type, data, opts };
      events.push(ev);
      return ev;
    }
  };
  const agent = { id, session, events };
  markRootRegistryAgent(agent);
  return agent;
}

function collectText(chunks) {
  return chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
}

function collectToolCalls(chunks) {
  return chunks
    .filter((c) => c.type === "block-end" && c.block && c.block.type === "tool-call")
    .map((c) => c.block);
}

test("isHarnessSnapshot & userTurnKey separate human steering prompts from DSH injected context", () => {
  const u1 = { role: "user", id: "u1", content: [{ type: "text", text: "继续" }], source: { kind: "user" } };
  const a1 = { role: "assistant", id: "a1", content: [{ type: "tool-call", id: "t1", name: "read", arguments: "{}" }] };
  const t1 = { role: "tool", id: "tr1", toolCallId: "t1", content: [{ type: "text", text: "ok" }] };
  const u2SameText = { role: "user", id: "u2", content: [{ type: "text", text: "继续" }], source: { kind: "user" } };
  const injectedInstructions = {
    role: "user",
    id: "ctx1",
    content: [{ type: "text", text: "AGENTS.md rules" }],
    source: { kind: "agent-instructions", form: "instructions" }
  };
  const injectedModelNotice = {
    role: "user",
    id: "ctx2",
    content: [{ type: "text", text: "[model changed]" }],
    source: { kind: "model-selection", form: "notice" }
  };
  const injectedActionCard = {
    role: "user",
    id: "ctx3",
    content: [{ type: "text", text: "Action card status" }],
    source: { kind: "action-cards", form: "notice" }
  };

  assert.equal(isHarnessSnapshot(u1), false);
  assert.equal(isHarnessSnapshot(injectedInstructions), true);
  assert.equal(isHarnessSnapshot(injectedModelNotice), true);
  assert.equal(isHarnessSnapshot(injectedActionCard), true);

  // Normal tool continuation with injected harness messages produces empty trailing user key
  const continuation = [u1, a1, t1, injectedInstructions, injectedModelNotice, injectedActionCard];
  assert.equal(userTurnKey(continuation), "");
  assert.deepEqual(userTurnContent(continuation), []);

  // Steering message with identical text still produces a distinct key
  const k1 = userTurnKey([u1]);
  const k2 = userTurnKey([u1, a1, t1, u2SameText]);
  assert.notEqual(k1, "");
  assert.notEqual(k2, "");
  assert.notEqual(k1, k2);

  // Image-only steering message (even without message.id) produces a distinct non-empty key
  const imgMsg = {
    role: "user",
    content: [{ type: "image", attachment: { attachmentId: "sha256:abcdef01" } }],
    source: { kind: "user" }
  };
  const kImg = userTurnKey([u1, a1, t1, imgMsg]);
  assert.notEqual(kImg, "");
  assert.notEqual(kImg, k1);
});

test("End-to-end ACP v1: mid-turn steer cancels active prompt, preserves session across >300ms cancel ack, and delivers steered prompt", async () => {
  // Fake ACP v1 subprocess:
  // - Prompt 1 emits tool t1 (completed), then immediately starts tool t2 + stale text and waits for session/cancel.
  // - On session/cancel, takes 450ms (> old 300ms grace!) before replying stopReason:"cancelled" to prompt 1.
  // - Prompt 2 replies with prompt text, cancelCount, and process pid so we prove the same process/session survived.
  const script = `
    let buf = "";
    let promptNum = 0;
    let cancelCount = 0;
    let inflightPromptId = null;
    const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
    process.stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });
        } else if (msg.method === "session/new") {
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "v1-steer-sess" } });
        } else if (msg.method === "session/prompt") {
          promptNum += 1;
          const text = (msg.params.prompt || []).map((b) => b.text || "").join("");
          if (promptNum === 1) {
            inflightPromptId = msg.id;
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "v1-steer-sess", update: { sessionUpdate: "tool_call", toolCallId: "t1", name: "read", status: "in_progress", rawInput: { file_path: "/tmp/a.js" } } } });
            setTimeout(() => {
              send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "v1-steer-sess", update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: "file-a" } } });
              // Start next unemitted step on old turn (must be cancelled & discarded when steered)
              send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "v1-steer-sess", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "STALE_OLD_TURN" } } } });
              send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "v1-steer-sess", update: { sessionUpdate: "tool_call", toolCallId: "t2-stale", name: "edit", status: "in_progress", rawInput: { file_path: "/tmp/a.js" } } } });
            }, 25);
          } else {
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "v1-steer-sess", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "STEERED:" + text + "|cancels=" + cancelCount + "|pid=" + process.pid } } } });
            send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }
        } else if (msg.method === "session/cancel") {
          cancelCount += 1;
          const id = inflightPromptId;
          inflightPromptId = null;
          if (id !== null) {
            // Emit late update during cancel teardown; must be dropped and not pollute prompt 2
            setTimeout(() => {
              send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "v1-steer-sess", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "LATE_CANCEL_NOISE" } } } });
            }, 50);
            // Ack after 450ms (> old 300ms CANCEL_ACK_GRACE_MS)
            setTimeout(() => {
              send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
            }, 450);
          }
        }
      }
    });
  `;

  const host = new AcpSessionRuntime({ ...nodeScript(script), agentId: "codebuddy" });
  const agent = makeFakeAgent("dsh-steer-v1", "codebuddy");
  const turnRegistry = new TurnRegistry();
  const toolRegistry = createAcpToolRegistry({ agent, turnRegistry, agentPresets: { presetOf: () => "codebuddy" } });
  const deps = {
    director: { hostFor: () => host },
    ctx: { agents: { get: () => agent } },
    turnRegistry
  };

  // One shared AbortController across the entire DSH turn (just like ReactLoopAgent)
  const turnAbort = new AbortController();
  const u1 = { role: "user", id: "u1", content: [{ type: "text", text: "edit A" }], source: { kind: "user" } };

  try {
    // Step 1: receives tool call t1
    const step1 = [];
    for await (const c of streamTurn({ provider: "codebuddy", sessionId: agent.id, signal: turnAbort.signal, messages: [u1] }, deps)) {
      step1.push(c);
    }
    assert.equal(step1.at(-1).reason.kind, "tool-calls");
    const calls = collectToolCalls(step1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].id, "t1");
    const pidBefore = host.child.pid;

    // Tool t1 settles; turn1 is still running on ACP (concluded === false)
    let concluded = false;
    const readDef = toolRegistry.get("read", agent);
    const t1Val = await readDef.execute(JSON.parse(calls[0].arguments), {
      callId: "t1",
      agent,
      signal: turnAbort.signal,
      concludeTurn: () => { concluded = true; }
    });
    assert.equal(readDef.output.render({}, t1Val)[0].text, "file-a");
    assert.equal(concluded, false);

    // Give ACP a moment to buffer stale old-turn text/tool in turn1.streamQueue
    await new Promise((r) => setTimeout(r, 30));

    // Step 2: user steered U2 in the SAME turn (same turnAbort.signal!)
    const a1 = { role: "assistant", id: "a1", content: [{ type: "tool-call", id: "t1", name: "read", arguments: calls[0].arguments }] };
    const tr1 = { role: "tool", id: "tr1", toolCallId: "t1", content: [{ type: "text", text: "file-a" }] };
    const u2 = { role: "user", id: "u2", content: [{ type: "text", text: "switch to B" }], source: { kind: "user" } };

    const step2 = [];
    for await (const c of streamTurn({
      provider: "codebuddy",
      sessionId: agent.id,
      signal: turnAbort.signal,
      messages: [u1, a1, tr1, u2]
    }, deps)) {
      step2.push(c);
    }

    assert.equal(step2.at(-1).reason.kind, "stop");
    const text = collectText(step2);
    assert.equal(text, `STEERED:switch to B|cancels=1|pid=${pidBefore}`);
    assert.ok(!text.includes("STALE_OLD_TURN"), "stale unemitted text from old turn must be discarded");
    assert.ok(!text.includes("LATE_CANCEL_NOISE"), "late cancel updates must not pollute steered turn");
    assert.equal(collectToolCalls(step2).length, 0, "stale t2 tool call must not leak");
    assert.equal(host.child.pid, pidBefore, "same ACP subprocess must be preserved across cancel ack");
    assert.equal(turnRegistry.get(agent.id), undefined);
  } finally {
    host.dispose();
  }
});

test("End-to-end DSH 0.3: mid-turn steer after concluded tool batch (when agent/turn-stopping is skipped) runs steered prompt instead of empty stop", async () => {
  const prompts = [];
  let cancelCalls = 0;
  const host = {
    sessionId: "acp-settled",
    command: "codebuddy",
    loginName: "CodeBuddy",
    async prompt(input, _cwd, hooks) {
      const text = input.map((b) => b.text || "").join("");
      prompts.push(text);
      const onAbort = () => { cancelCalls += 1; };
      hooks.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        if (prompts.length === 1) {
          hooks.onEvent({ type: "tool", sessionId: "acp-settled", toolCallId: "t1", name: "bash", status: "completed", rawInput: { command: "pwd" }, rawOutput: "/tmp" });
          // Turn 1 settles right after t1 (concluded === true)
          return { stopReason: "end_turn" };
        }
        hooks.onEvent({ type: "text", sessionId: "acp-settled", text: `REPLY:${text}` });
        return { stopReason: "end_turn" };
      } finally {
        hooks.signal?.removeEventListener("abort", onAbort);
      }
    }
  };

  const agent = makeFakeAgent("dsh-steer-concluded", "codebuddy");
  const turnRegistry = new TurnRegistry();
  const toolRegistry = createAcpToolRegistry({ agent, turnRegistry, agentPresets: { presetOf: () => "codebuddy" } });
  const deps = {
    director: { hostFor: () => host },
    ctx: { agents: { get: () => agent } },
    turnRegistry
  };

  const turnAbort = new AbortController();
  const u1 = { role: "user", id: "u1", content: [{ type: "text", text: "run pwd" }], source: { kind: "user" } };

  // Step 1
  const step1 = [];
  for await (const c of streamTurn({ provider: "codebuddy", sessionId: agent.id, signal: turnAbort.signal, messages: [u1] }, deps)) {
    step1.push(c);
  }
  const calls = collectToolCalls(step1);
  assert.equal(calls.length, 1);

  // Execute t1: turn1 is already settled -> concludeTurn() fires, but ReactLoopAgent SKIPS
  // agent/turn-stopping because inbox.nextStep is non-empty, leaving settled turn1 in turnRegistry!
  let concluded = false;
  await toolRegistry.get("bash", agent).execute(JSON.parse(calls[0].arguments), {
    callId: "t1",
    agent,
    signal: turnAbort.signal,
    concludeTurn: () => { concluded = true; }
  });
  assert.equal(concluded, true);
  assert.ok(turnRegistry.get(agent.id), "settled turn1 is still registered before Step 2");

  // Step 2: ReactLoopAgent claims steering U2 with the SAME turnAbort.signal
  const a1 = { role: "assistant", id: "a1", content: [{ type: "tool-call", id: "t1", name: "bash", arguments: calls[0].arguments }] };
  const tr1 = { role: "tool", id: "tr1", toolCallId: "t1", content: [{ type: "text", text: "/tmp" }] };
  const u2 = { role: "user", id: "u2", content: [{ type: "text", text: "now list files" }], source: { kind: "user" } };

  const step2 = [];
  for await (const c of streamTurn({
    provider: "codebuddy",
    sessionId: agent.id,
    signal: turnAbort.signal,
    messages: [u1, a1, tr1, u2]
  }, deps)) {
    step2.push(c);
  }

  assert.equal(step2.at(-1).reason.kind, "stop");
  assert.equal(collectText(step2), "REPLY:now list files");
  assert.deepEqual(prompts, ["run pwd", "now list files"]);
  assert.equal(cancelCalls, 0, "already-settled turn1 must not emit a spurious cancel");
  assert.equal(turnRegistry.get(agent.id), undefined);
});

test("End-to-end ACP v2: mid-turn steer waits for state_update:idle after session/cancel and keeps same session", async () => {
  const script = `
    let buf = "";
    let promptNum = 0;
    let cancelCount = 0;
    const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
    process.stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 2, info: { name: "fake-v2", version: "1.0.0" }, capabilities: {} } });
        } else if (msg.method === "session/new") {
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "v2-steer-sess" } });
        } else if (msg.method === "session/prompt") {
          promptNum += 1;
          const text = (msg.params.prompt || []).map((b) => b.text || "").join("");
          send({ jsonrpc: "2.0", id: msg.id, result: { messageId: "m-" + promptNum } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "v2-steer-sess", update: { sessionUpdate: "state_update", state: "running" } } });
          if (promptNum === 1) {
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "v2-steer-sess", update: { sessionUpdate: "tool_call", toolCall: { toolCallId: "v2-t1", name: "grep", status: "in_progress", rawInput: { pattern: "foo" } } } } });
            setTimeout(() => {
              send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "v2-steer-sess", update: { sessionUpdate: "tool_call_update", toolCall: { toolCallId: "v2-t1", status: "completed", rawOutput: "hit" } } } });
            }, 20);
          } else {
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "v2-steer-sess", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "V2:" + text + "|cancels=" + cancelCount } } } });
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "v2-steer-sess", update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } } });
          }
        } else if (msg.method === "session/cancel") {
          cancelCount += 1;
          setTimeout(() => {
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "v2-steer-sess", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "V2_LATE_DROP" } } } });
          }, 20);
          setTimeout(() => {
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "v2-steer-sess", update: { sessionUpdate: "state_update", state: "idle", stopReason: "cancelled" } } });
          }, 80);
        }
      }
    });
  `;

  const host = new AcpSessionRuntime({ ...nodeScript(script), agentId: "agy", idleQuietMs: 0 });
  const agent = makeFakeAgent("dsh-steer-v2", "agy");
  const turnRegistry = new TurnRegistry();
  const toolRegistry = createAcpToolRegistry({ agent, turnRegistry, agentPresets: { presetOf: () => "agy" } });
  const deps = {
    director: { hostFor: () => host },
    ctx: { agents: { get: () => agent } },
    turnRegistry
  };

  const turnAbort = new AbortController();
  const u1 = { role: "user", id: "u1", content: [{ type: "text", text: "find foo" }], source: { kind: "user" } };

  try {
    const step1 = [];
    for await (const c of streamTurn({ provider: "agy", sessionId: agent.id, signal: turnAbort.signal, messages: [u1] }, deps)) {
      step1.push(c);
    }
    const calls = collectToolCalls(step1);
    assert.equal(calls.length, 1);
    const pidBefore = host.child.pid;

    await toolRegistry.get("grep", agent).execute(JSON.parse(calls[0].arguments), {
      callId: "v2-t1",
      agent,
      signal: turnAbort.signal,
      concludeTurn: () => {}
    });

    const a1 = { role: "assistant", id: "a1", content: [{ type: "tool-call", id: "v2-t1", name: "grep", arguments: calls[0].arguments }] };
    const tr1 = { role: "tool", id: "tr1", toolCallId: "v2-t1", content: [{ type: "text", text: "hit" }] };
    const u2 = { role: "user", id: "u2", content: [{ type: "text", text: "search bar instead" }], source: { kind: "user" } };

    const step2 = [];
    for await (const c of streamTurn({
      provider: "agy",
      sessionId: agent.id,
      signal: turnAbort.signal,
      messages: [u1, a1, tr1, u2]
    }, deps)) {
      step2.push(c);
    }

    assert.equal(step2.at(-1).reason.kind, "stop");
    assert.equal(collectText(step2), "V2:search bar instead|cancels=1");
    assert.equal(host.child.pid, pidBefore, "ACP v2 subprocess must stay alive across steer");
  } finally {
    host.dispose();
  }
});

test("Double steering in one turn + injected harness context does NOT falsely trigger steer", async () => {
  const prompts = [];
  const abortedPrompts = [];
  let emitStep2Tool;
  const host = {
    sessionId: "acp-multi",
    command: "codebuddy",
    loginName: "CodeBuddy",
    async prompt(input, _cwd, hooks) {
      const text = input.map((b) => b.text || "").join("");
      prompts.push(text);
      if (prompts.length === 1) {
        hooks.onEvent({ type: "tool", sessionId: "acp-multi", toolCallId: "t1", name: "read", status: "completed", rawInput: { file_path: "/tmp/1" }, rawOutput: "1" });
        emitStep2Tool = () => {
          if (!hooks.signal.aborted) {
            hooks.onEvent({ type: "tool", sessionId: "acp-multi", toolCallId: "t1b", name: "read", status: "completed", rawInput: { file_path: "/tmp/1b" }, rawOutput: "1b" });
          }
        };
        await new Promise((resolve) => {
          hooks.signal.addEventListener("abort", () => {
            abortedPrompts.push(text);
            resolve();
          }, { once: true });
        });
        throw Object.assign(new Error("cancelled"), { code: "cancelled" });
      }
      if (prompts.length === 2) {
        hooks.onEvent({ type: "tool", sessionId: "acp-multi", toolCallId: "t2", name: "read", status: "completed", rawInput: { file_path: "/tmp/2" }, rawOutput: "2" });
        await new Promise((resolve) => {
          hooks.signal.addEventListener("abort", () => {
            abortedPrompts.push(text);
            resolve();
          }, { once: true });
        });
        throw Object.assign(new Error("cancelled"), { code: "cancelled" });
      }
      hooks.onEvent({ type: "text", sessionId: "acp-multi", text: `FINAL:${text}` });
      return { stopReason: "end_turn" };
    }
  };

  const agent = makeFakeAgent("dsh-multi-steer", "codebuddy");
  const turnRegistry = new TurnRegistry();
  const toolRegistry = createAcpToolRegistry({ agent, turnRegistry, agentPresets: { presetOf: () => "codebuddy" } });
  const deps = {
    director: { hostFor: () => host },
    ctx: { agents: { get: () => agent } },
    turnRegistry
  };

  const turnAbort = new AbortController();
  const u1 = { role: "user", id: "u1", content: [{ type: "text", text: "step one" }], source: { kind: "user" } };

  // Step 1: emits t1
  const s1 = [];
  for await (const c of streamTurn({ provider: "codebuddy", sessionId: agent.id, signal: turnAbort.signal, messages: [u1] }, deps)) s1.push(c);
  await toolRegistry.get("read", agent).execute({ file_path: "/tmp/1" }, { callId: "t1", agent, signal: turnAbort.signal });

  // Step 2: normal tool continuation + DSH injected agent-instructions (must NOT steer/cancel!)
  emitStep2Tool();
  const a1 = { role: "assistant", id: "a1", content: [{ type: "tool-call", id: "t1", name: "read", arguments: "{}" }] };
  const tr1 = { role: "tool", id: "tr1", toolCallId: "t1", content: [{ type: "text", text: "1" }] };
  const harnessMsg = { role: "user", id: "h1", content: [{ type: "text", text: "AGENTS.md" }], source: { kind: "agent-instructions", form: "instructions" } };
  const s2 = [];
  for await (const c of streamTurn({ provider: "codebuddy", sessionId: agent.id, signal: turnAbort.signal, messages: [u1, a1, tr1, harnessMsg] }, deps)) s2.push(c);
  assert.equal(collectToolCalls(s2)[0].id, "t1b");
  assert.deepEqual(abortedPrompts, [], "injected harness context must NOT cancel active turn");
  await toolRegistry.get("read", agent).execute({ file_path: "/tmp/1b" }, { callId: "t1b", agent, signal: turnAbort.signal });

  // Step 3: first steer U2 -> cancels prompt 1, emits t2
  const a1b = { role: "assistant", id: "a1b", content: [{ type: "tool-call", id: "t1b", name: "read", arguments: "{}" }] };
  const tr1b = { role: "tool", id: "tr1b", toolCallId: "t1b", content: [{ type: "text", text: "1b" }] };
  const u2 = { role: "user", id: "u2", content: [{ type: "text", text: "steer two" }], source: { kind: "user" } };
  const s3 = [];
  for await (const c of streamTurn({ provider: "codebuddy", sessionId: agent.id, signal: turnAbort.signal, messages: [u1, a1, tr1, harnessMsg, a1b, tr1b, u2] }, deps)) s3.push(c);
  assert.equal(collectToolCalls(s3)[0].id, "t2");
  assert.deepEqual(abortedPrompts, ["step one"]);
  await toolRegistry.get("read", agent).execute({ file_path: "/tmp/2" }, { callId: "t2", agent, signal: turnAbort.signal });

  // Step 4: second steer U3 (even with identical text to U1!) -> cancels prompt 2, delivers U3
  const a2 = { role: "assistant", id: "a2", content: [{ type: "tool-call", id: "t2", name: "read", arguments: "{}" }] };
  const tr2 = { role: "tool", id: "tr2", toolCallId: "t2", content: [{ type: "text", text: "2" }] };
  const u3 = { role: "user", id: "u3", content: [{ type: "text", text: "step one" }], source: { kind: "user" } };
  const s4 = [];
  for await (const c of streamTurn({ provider: "codebuddy", sessionId: agent.id, signal: turnAbort.signal, messages: [u1, a1, tr1, harnessMsg, a1b, tr1b, u2, a2, tr2, u3] }, deps)) s4.push(c);
  assert.equal(s4.at(-1).reason.kind, "stop");
  assert.equal(collectText(s4), "FINAL:step one");
  assert.deepEqual(prompts, ["step one", "steer two", "step one"]);
  assert.deepEqual(abortedPrompts, ["step one", "steer two"]);
});

test("User abort during cancel-ack wait exits immediately and cleanupAcpTurn(force) aborts unsettled turn", async () => {
  // Fake ACP v1 that NEVER replies to session/cancel so cancel-ack wait would otherwise wait full grace window.
  const script = `
    let buf = "";
    const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
    process.stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (msg.method === "session/new") {
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-hang" } });
        } else if (msg.method === "session/prompt") {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-hang", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } } } });
        }
      }
    });
  `;

  const host = new AcpSessionRuntime({ ...nodeScript(script), agentId: "codebuddy", cancelAckGraceMs: 5_000 });
  try {
    const c1 = new AbortController();
    const p1 = host.prompt("first", tmpdir(), {
      signal: c1.signal,
      onEvent: (ev) => {
        if (ev.type === "thought") c1.abort();
      }
    });
    await assert.rejects(p1, (err) => err && err.code === "cancelled");

    // Start second prompt, then abort it after 40ms while waiting for cancel ack (must NOT block 5000ms)
    const c2 = new AbortController();
    setTimeout(() => c2.abort(), 40);
    const t0 = Date.now();
    await assert.rejects(host.prompt("second", tmpdir(), { signal: c2.signal }), (err) => err && err.code === "cancelled");
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1000, `abort during cancel-ack wait must return promptly, took ${elapsed}ms`);

    // Verify cleanupAcpTurn({ force: true }) aborts an unsettled turn instead of hanging
    const turnRegistry = new TurnRegistry();
    const agent = makeFakeAgent("dsh-force-cleanup", "codebuddy");
    let aborted = false;
    const hangingHost = {
      sessionId: "s-force",
      async prompt(_in, _cwd, hooks) {
        await new Promise((resolve) => {
          hooks.signal.addEventListener("abort", () => { aborted = true; resolve(); }, { once: true });
        });
        throw Object.assign(new Error("cancelled"), { code: "cancelled" });
      }
    };
    const deps = {
      director: { hostFor: () => hangingHost },
      ctx: { agents: { get: () => agent } },
      turnRegistry
    };
    const iter = streamTurn({ provider: "codebuddy", sessionId: agent.id, messages: [{ role: "user", content: "go" }] }, deps);
    const firstNext = iter.next();
    // Wait a tick for TurnMachine to be registered and host.prompt to start
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(turnRegistry.get(agent.id));
    await cleanupAcpTurn(agent, turnRegistry, { force: true });
    assert.equal(aborted, true, "cleanupAcpTurn({ force: true }) must abort unsettled turn");
    assert.equal(turnRegistry.get(agent.id), undefined);
    await firstNext;
  } finally {
    host.dispose();
  }
});

test("CodeBuddy post-cancel settle retries spurious empty cancelled and normalizes stale cancelled after completed reply", async () => {
  // Fake CodeBuddy ACP subprocess:
  // - Prompt 1 streams thinking and replies stopReason:"cancelled" immediately on session/cancel.
  // - Prompt 2 (attempt 1) immediately replies stopReason:"cancelled" with zero text (simulating CodeBuddy's internal cancel race).
  // - Prompt 2 (attempt 2) emits the real steered answer AND still stamps stale stopReason:"cancelled".
  // - Prompt 3 runs normally and returns stopReason:"end_turn".
  const script = `
    let buf = "";
    let promptNum = 0;
    let inflightId = null;
    const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
    process.stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (msg.method === "session/new") {
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "cb-race-sess" } });
        } else if (msg.method === "session/prompt") {
          promptNum += 1;
          const text = (msg.params.prompt || []).map((b) => b.text || "").join("");
          if (promptNum === 1) {
            inflightId = msg.id;
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "cb-race-sess", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PARTIAL_1" } } } });
          } else if (promptNum === 2) {
            // Spurious immediate cancelled with zero activity
            send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled", _meta: { "codebuddy.ai/outcome": "CANCELLED" } } });
          } else if (promptNum === 3) {
            // Completes reply but stamps stale stopReason:"cancelled"
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "cb-race-sess", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "STEER_DONE:" + text } } } });
            send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled", _meta: { "codebuddy.ai/outcome": "CANCELLED" } } });
          } else {
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "cb-race-sess", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "NEXT:" + text } } } });
            send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }
        } else if (msg.method === "session/cancel") {
          if (inflightId !== null) {
            const id = inflightId;
            inflightId = null;
            send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
          }
        }
      }
    });
  `;

  const host = new AcpSessionRuntime({
    ...nodeScript(script),
    agentId: "codebuddy",
    postCancelSettleMs: 20,
    postCancelRetryDelaysMs: [20, 40]
  });
  const agent = makeFakeAgent("dsh-cb-steer-race", "codebuddy");
  agent.inbox = { nextStep: [] };
  const turnRegistry = new TurnRegistry();
  const deps = { director: { hostFor: () => host }, ctx: { agents: { get: () => agent } }, turnRegistry };
  const turnAbort = new AbortController();
  const u1 = { role: "user", id: "u1", content: [{ type: "text", text: "long essay" }], source: { kind: "user" } };
  const u2 = { role: "user", id: "u2", content: [{ type: "text", text: "pivot now" }], source: { kind: "user" } };

  try {
    // Mid-stream steer preemption while prompt 1 is streaming text (no tool calls)
    const step1 = [];
    for await (const c of streamTurn({ provider: "codebuddy", sessionId: agent.id, signal: turnAbort.signal, messages: [u1] }, deps)) {
      step1.push(c);
      if (c.type === "text-delta") {
        agent.inbox.nextStep.push(u2);
        const active = turnRegistry.get(agent.id);
        if (active) active.requestSteerPreempt();
      }
    }
    assert.equal(step1.at(-1).reason.kind, "stop", "mid-stream steer preemption must yield finishStop so DSH immediately claims inbox.nextStep");
    assert.equal(collectText(step1), "PARTIAL_1");

    // Step 2: DSH claims u2 from inbox.nextStep and invokes streamTurn on the same turnAbort.signal
    agent.inbox.nextStep.length = 0;
    const msgs2 = [u1, { role: "assistant", id: "a1", content: [{ type: "text", text: "PARTIAL_1" }] }, u2];
    const step2 = [];
    for await (const c of streamTurn({ provider: "codebuddy", sessionId: agent.id, signal: turnAbort.signal, messages: msgs2 }, deps)) {
      step2.push(c);
    }
    assert.equal(step2.at(-1).reason.kind, "stop", "spurious empty cancel must retry and stale post-cancel stopReason must normalize to stop");
    assert.equal(collectText(step2), "STEER_DONE:pivot now");

    // Step 3: Next ordinary turn still works cleanly
    const u3 = { role: "user", id: "u3", content: [{ type: "text", text: "follow up" }], source: { kind: "user" } };
    const step3 = [];
    for await (const c of streamTurn({ provider: "codebuddy", sessionId: agent.id, signal: new AbortController().signal, messages: [...msgs2, { role: "assistant", id: "a2", content: [{ type: "text", text: "STEER_DONE:pivot now" }] }, u3] }, deps)) {
      step3.push(c);
    }
    assert.equal(step3.at(-1).reason.kind, "stop");
    assert.equal(collectText(step3), "NEXT:follow up");
  } finally {
    host.dispose();
  }
});
