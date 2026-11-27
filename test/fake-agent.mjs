#!/usr/bin/env node
/**
 * A tiny ACP stdio agent for unit tests. It never talks to CodeBuddy.
 *
 * FAKE_ACP_PROTOCOL=1|2  — v1 answers session/prompt with stopReason;
 *                          v2 answers early and ends on state_update idle.
 * FAKE_ACP_TRACE=path    — append JSON lines of received methods / permission outcomes.
 * FAKE_ACP_NO_SET_CONFIG=1 — session/set_config_option returns -32601.
 * FAKE_ACP_NO_CATALOG=1    — session/new omits models / configOptions.
 * FAKE_ACP_LOAD_SESSION=1  — advertise and implement session/load.
 * FAKE_ACP_LOAD_FAIL=1     — session/load returns an error.
 */
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { CATALOG_FIXTURE, CURRENT_MODEL_ID, THOUGHT_LEVEL_OPTION } from "./catalog-fixture.mjs";

const protocol = process.env.FAKE_ACP_PROTOCOL === "2" ? 2 : 1;
const tracePath = process.env.FAKE_ACP_TRACE || "";
const sessionId = "sess-fake-1";
const noSetConfig = process.env.FAKE_ACP_NO_SET_CONFIG === "1";
const noCatalog = process.env.FAKE_ACP_NO_CATALOG === "1";
const loadSession = process.env.FAKE_ACP_LOAD_SESSION === "1";
const loadFail = process.env.FAKE_ACP_LOAD_FAIL === "1";
let currentModel = CURRENT_MODEL_ID;
let currentThought = THOUGHT_LEVEL_OPTION.currentValue;
let currentMode = "default";
let prompts = 0;
const pending = new Map();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function trace(entry) {
  if (tracePath === "") return;
  try { appendFileSync(tracePath, JSON.stringify(entry) + "\n"); } catch {}
}

function update(payload, sid = sessionId) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: payload } });
}

function textOfPrompt(params) {
  const first = params && Array.isArray(params.prompt) ? params.prompt[0] : undefined;
  return first && typeof first.text === "string" ? first.text : "";
}

function usageForPrompt() {
  const raw = process.env.FAKE_ACP_USAGE_TURNS;
  if (!raw) return undefined;
  try {
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return undefined;
    return list[prompts - 1];
  } catch {
    return undefined;
  }
}

function usageUpdatePayload() {
  const raw = process.env.FAKE_ACP_USAGE_UPDATE;
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === "object" ? value : undefined;
  } catch {
    return undefined;
  }
}

async function runPrompt(id, params) {
  prompts += 1;
  const text = textOfPrompt(params);
  if (protocol === 2) {
    // A leftover idle snapshot can arrive before the agent takes the prompt in.
    if (text.includes("stale-idle")) {
      update({ sessionUpdate: "state_update", state: "idle" });
    }
    update({ sessionUpdate: "user_message", messageId: "u" + prompts, content: params.prompt });
    update({ sessionUpdate: "state_update", state: "running" });
    const early = { messageId: "u" + prompts };
    // Some v2 agents (including CodeBuddy's projector path) may still put a
    // v1-style stopReason on the immediate accept. The turn is not done yet.
    if (text.includes("early-stop")) early.stopReason = "end_turn";
    send({ jsonrpc: "2.0", id, result: early });
  }
  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello " } });

  if (text.includes("permission")) {
    update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Run ls", status: "pending" });
    const permId = 9000 + prompts;
    const useAlways = text.includes("always");
    const useSubject = text.includes("subject");
    const options = useAlways
      ? [
          { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" }
        ]
      : [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" },
          { optionId: "reject-always", name: "Reject always", kind: "reject_always" }
        ];
    const params = useSubject
      ? {
          sessionId,
          title: "Approve file edit?",
          description: "Allow the Agent to run ls",
          subject: { type: "tool_call", toolCall: { toolCallId: "t1", title: "Run ls" } },
          options
        }
      : {
          sessionId,
          toolCall: { toolCallId: "t1", title: "Run ls" },
          options
        };
    let outcome;
    if (text.includes("cancel-request")) {
      const outcomePromise = new Promise((resolve) => pending.set(permId, resolve));
      send({ jsonrpc: "2.0", id: permId, method: "session/request_permission", params });
      send({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: permId } });
      outcome = await outcomePromise;
    } else if (text.includes("live-permission")) {
      const outcomePromise = new Promise((resolve) => pending.set(permId, resolve));
      send({ jsonrpc: "2.0", id: permId, method: "session/request_permission", params });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working while we wait " } });
      outcome = await outcomePromise;
    } else {
      outcome = await new Promise((resolve) => {
        pending.set(permId, resolve);
        send({ jsonrpc: "2.0", id: permId, method: "session/request_permission", params });
      });
    }
    trace({ type: "permission-outcome", outcome, prompts });
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      title: "Run ls",
      status: outcome && outcome.outcome && outcome.outcome.outcome === "selected" ? "completed" : "cancelled"
    });
    const chosen = outcome && outcome.outcome && outcome.outcome.optionId ? outcome.outcome.optionId : "cancelled";
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `chose ${chosen}` } });
  } else if (text.includes("early-stop")) {
    await new Promise((resolve) => setTimeout(resolve, 40));
    update({
      sessionUpdate: "tool_call",
      toolCallId: "t-view",
      name: "ViewImage",
      title: "ViewImage：「请描述图片」",
      status: "pending"
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "t-view",
      title: "ViewImage：「请描述图片」",
      status: "completed"
    });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I can see the image." } });
  } else if (text.includes("stale-idle")) {
    await new Promise((resolve) => setTimeout(resolve, 30));
    update({
      sessionUpdate: "tool_call",
      toolCallId: "t-search",
      name: "WebSearch",
      title: "WebSearch：「query」",
      status: "pending"
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "t-search",
      title: "WebSearch：「query」",
      status: "completed"
    });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "found it" } });
  } else if (text.includes("idle-then-complete")) {
    update({
      sessionUpdate: "tool_call",
      toolCallId: "t-search",
      name: "WebSearch",
      title: "WebSearch：「query」",
      status: "in_progress"
    });
    update({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "t-search",
      title: "WebSearch：「query」",
      status: "completed"
    });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "search done" } });
    return;
  } else if (text.includes("idle-then-slow-complete")) {
    update({
      sessionUpdate: "tool_call",
      toolCallId: "t-search",
      name: "WebSearch",
      title: "WebSearch：「query」",
      status: "in_progress"
    });
    update({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
    // Longer than the test idleToolGraceMs (80) so a grace expiry must not
    // end the turn while the tool is still running.
    await new Promise((resolve) => setTimeout(resolve, 200));
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "t-search",
      title: "WebSearch：「query」",
      status: "completed"
    });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "slow search done" } });
    return;
  } else if (text.includes("idle-then-stuck")) {
    update({
      sessionUpdate: "tool_call",
      toolCallId: "t-stuck",
      name: "WebSearch",
      title: "WebSearch：「stuck」",
      status: "in_progress"
    });
    update({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
    return;
  } else if (text.includes("dup-message")) {
    update({
      sessionUpdate: "agent_message_chunk",
      messageId: "m1",
      content: { type: "text", text: "hello " }
    });
    update({
      sessionUpdate: "agent_message",
      messageId: "m1",
      content: { type: "text", text: "hello world" }
    });
  } else if (text.includes("idle-then-more")) {
    update({
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      name: "WebSearch",
      title: "WebSearch：「one」",
      status: "completed"
    });
    update({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    update({ sessionUpdate: "state_update", state: "running" });
    update({
      sessionUpdate: "tool_call",
      toolCallId: "t2",
      name: "WebFetch",
      title: "WebFetch：「two」",
      status: "in_progress"
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "t2",
      title: "WebFetch：「two」",
      status: "completed"
    });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "second wave" } });
  } else if (text.includes("hang-prompt")) {
    // Stay open until the client sends session/cancel or kills the process.
    return;
  } else if (text.includes("show-plan")) {
    update({
      sessionUpdate: "plan_update",
      plan: {
        type: "items",
        planId: "p1",
        entries: [
          { content: "write tests", priority: "medium", status: "in_progress" },
          { content: "ship", priority: "low", status: "pending" }
        ]
      }
    });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "plan ready" } });
  } else if (text.includes("notice-me")) {
    update({ sessionUpdate: "notice", content: { type: "text", text: "agent notice" } });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "noted" } });
  } else if (text.includes("compact-me")) {
    update({ sessionUpdate: "compaction_update", status: "completed", content: { type: "text", text: "compacted" } });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "after compact" } });
  } else if (text.includes("subagent-me")) {
    update({ sessionUpdate: "subagent_update", sessionId: "child-1", title: "Explore", state: "running" });
    update({
      sessionUpdate: "tool_call",
      toolCallId: "child-read",
      title: "Read：「src/a.ts」",
      status: "completed"
    }, "child-1");
    update({
      sessionUpdate: "session_message",
      senderSessionId: "child-1",
      recipientSessionId: sessionId,
      content: { type: "text", text: "child done" }
    });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "parent after child" } });
  } else if (text.includes("elicit-me")) {
    const elicitId = 8000 + prompts;
    const outcome = await new Promise((resolve) => {
      pending.set(elicitId, resolve);
      send({
        jsonrpc: "2.0",
        id: elicitId,
        method: "elicitation/create",
        params: {
          sessionId,
          mode: "form",
          message: "Pick a color",
          requestedSchema: {
            type: "object",
            required: ["color"],
            properties: {
              color: { type: "string", title: "Color", enum: ["red", "blue"] }
            }
          }
        }
      });
    });
    trace({ type: "elicitation-outcome", outcome, prompts });
    const action = outcome && outcome.action ? outcome.action : "missing";
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `form ${action}` } });
  } else if (text.includes("ask-questions")) {
    update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "AskUserQuestion", status: "pending" });
    const permId = 9000 + prompts;
    const outcome = await new Promise((resolve) => {
      pending.set(permId, resolve);
      send({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "t1", title: "AskUserQuestion" },
          options: [
            { optionId: "allow-once", name: "Submit", kind: "allow_once" },
            { optionId: "reject-once", name: "Reject", kind: "reject_once" }
          ],
          _meta: {
            questions: [
              { question: "Which file?", header: "File", options: [{ label: "a.ts" }, { label: "b.ts" }] }
            ]
          }
        }
      });
    });
    trace({ type: "permission-outcome", outcome, prompts });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "asked" } });
  } else {
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `world (${prompts})` } });
  }

  const occupancy = usageUpdatePayload();
  if (occupancy && (occupancy.used !== undefined || occupancy.size !== undefined)) {
    const payload = { sessionUpdate: "usage_update" };
    if (occupancy.used !== undefined) payload.used = occupancy.used;
    if (occupancy.size !== undefined) payload.size = occupancy.size;
    update(payload);
  }
  const usage = usageForPrompt();
  if (protocol === 2) {
    const idle = { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" };
    if (usage !== undefined) idle.usage = usage;
    update(idle);
    return;
  }
  const result = { stopReason: "end_turn" };
  if (usage !== undefined) {
    if (process.env.FAKE_ACP_USAGE_META === "1") result._meta = { usage };
    else result.usage = usage;
  }
  send({ jsonrpc: "2.0", id, result });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (Object.hasOwn(message, "result") || Object.hasOwn(message, "error")) {
    const waiter = pending.get(message.id);
    if (waiter !== undefined) {
      pending.delete(message.id);
      waiter(message.result !== undefined ? message.result : { error: message.error });
    }
    return;
  }
  const { id, method, params } = message;
  if (typeof method === "string") trace({ type: "request", method, params });
  if (method === "session/cancel") {
    for (const [permId, waiter] of pending) {
      pending.delete(permId);
      waiter({ outcome: { outcome: "cancelled" } });
    }
    return;
  }
  if (id === undefined) return;
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: protocol === 2
        ? {
            protocolVersion: 2,
            info: { name: "fake-acp", version: "0.0.1" },
            capabilities: { session: { prompt: { image: {} }, ...(loadSession ? { load: {} } : {}) } }
          }
        : {
            protocolVersion: 1,
            agentCapabilities: { loadSession: loadSession === true },
            agentInfo: { name: "fake-acp", version: "0.0.1" }
          }
    });
    return;
  }
  if (method === "session/load" || method === "session/resume") {
    if (loadFail) {
      send({ jsonrpc: "2.0", id, error: { code: -32000, message: "session not found" } });
      return;
    }
    const loadedId = params && typeof params.sessionId === "string" && params.sessionId.trim() !== ""
      ? params.sessionId.trim()
      : sessionId;
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed-history" } });
    update({ sessionUpdate: "tool_call", toolCallId: "replay-tool", title: "Bash：「echo replay」", status: "completed" });
    update({ sessionUpdate: "replay_complete" });
    const result = noCatalog
      ? { sessionId: loadedId }
      : {
          sessionId: loadedId,
          ...CATALOG_FIXTURE,
          models: { ...CATALOG_FIXTURE.models, currentModelId: currentModel },
          configOptions: CATALOG_FIXTURE.configOptions.map((option) => {
            if (option.id === "model") return { ...option, currentValue: currentModel };
            if (option.id === "thought_level") return { ...option, currentValue: currentThought };
            return option;
          })
        };
    send({ jsonrpc: "2.0", id, result });
    return;
  }
  if (method === "session/new") {
    const result = noCatalog
      ? { sessionId }
      : {
          sessionId,
          ...CATALOG_FIXTURE,
          models: { ...CATALOG_FIXTURE.models, currentModelId: currentModel },
          configOptions: CATALOG_FIXTURE.configOptions.map((option) => {
            if (option.id === "model") return { ...option, currentValue: currentModel };
            if (option.id === "thought_level") return { ...option, currentValue: currentThought };
            return option;
          })
        };
    send({ jsonrpc: "2.0", id, result });
    return;
  }
  if (method === "session/set_config_option") {
    if (noSetConfig) {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } });
      return;
    }
    // ACP v2 requires a tagged value ({type: "id"|"boolean", value}).
    // The real SDK rejects the flat v1 shape with -32602 before the agent
    // handler runs, so mirror that contract here.
    if (protocol === 2 && params && params.type !== "id" && params.type !== "boolean") {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "Invalid params", data: { type: "Invalid input: expected \"id\" or \"boolean\"" } }
      });
      return;
    }
    if (params && params.configId !== "model" && params.configId !== "thought_level" && params.configId !== "mode") {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: `Invalid params: Unknown config option: ${params.configId}` }
      });
      return;
    }
    if (params && params.configId === "mode" && typeof params.value === "string") {
      currentMode = params.value;
      send({
        jsonrpc: "2.0",
        id,
        result: {
          id: "mode",
          category: "mode",
          type: "select",
          currentValue: currentMode,
          options: [
            { value: "default", name: "Default" },
            { value: "plan", name: "Plan" },
            { value: "auto", name: "Auto" }
          ]
        }
      });
      return;
    }
    if (params && params.configId === "model" && typeof params.value === "string") {
      currentModel = params.value;
      send({
        jsonrpc: "2.0",
        id,
        result: {
          id: "model",
          category: "model",
          type: "select",
          currentValue: currentModel
        }
      });
      return;
    }
    if (params && params.configId === "thought_level" && typeof params.value === "string") {
      currentThought = params.value;
      send({
        jsonrpc: "2.0",
        id,
        result: {
          ...THOUGHT_LEVEL_OPTION,
          currentValue: currentThought
        }
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id,
      result: {
        id: params && params.configId,
        currentValue: params && params.value
      }
    });
    return;
  }
  if (method === "session/set_model") {
    if (params && typeof params.model === "string") currentModel = params.model;
    send({ jsonrpc: "2.0", id, result: { currentModelId: currentModel } });
    return;
  }
  if (method === "session/set_mode") {
    if (params && typeof params.modeId === "string") currentMode = params.modeId;
    send({ jsonrpc: "2.0", id, result: { currentModeId: currentMode } });
    return;
  }
  if (method === "session/prompt") {
    runPrompt(id, params || {}).catch((err) => {
      send({ jsonrpc: "2.0", id, error: { code: -32603, message: String(err && err.message ? err.message : err) } });
    });
    return;
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } });
});
