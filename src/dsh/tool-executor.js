/**
 * Scoped DSH ToolExecutor and in-flight TurnRegistry.
 */

import { randomUUID } from "node:crypto";
import { createToolResultMessage as dshCreateToolResultMessage } from "@deepseek-ai/dsh-llm";
import { isAcpPreset, presetOf } from "./preset.js";
import { extractTodosFromCall, mapToolResult } from "./tool-mapper.js";

function buildToolResultMessage({ callId, content, isError }) {
  if (typeof dshCreateToolResultMessage === "function") {
    return dshCreateToolResultMessage({ callId, content, isError });
  }
  return {
    role: "tool",
    source: { kind: "tool", callId },
    toolCallId: callId,
    content,
    isError: Boolean(isError),
    id: randomUUID()
  };
}

export class TurnRegistry {
  constructor() {
    this.turns = new Map();
    this.interrupted = new Map();
  }

  get(sessionId) { return this.turns.get(String(sessionId)); }

  set(sessionId, handle) {
    const key = String(sessionId);
    this.interrupted.delete(key);
    this.turns.set(key, handle);
  }

  delete(sessionId, handle) {
    const key = String(sessionId);
    if (handle === undefined || this.turns.get(key) === handle) this.turns.delete(key);
  }

  consumeInterrupted(sessionId, signal) {
    const key = String(sessionId);
    const entry = this.interrupted.get(key);
    if (!entry) return undefined;
    if (signal !== undefined && entry.signal === signal) {
      this.interrupted.delete(key);
      return entry;
    }
    if (signal !== undefined && entry.signal !== signal) this.interrupted.delete(key);
    return undefined;
  }

  release(sessionId) {
    const key = String(sessionId);
    const handle = this.turns.get(key);
    this.turns.delete(key);
    if (handle) {
      if (handle.signal !== undefined) this.interrupted.set(key, { signal: handle.signal, reason: "disposed" });
      if (typeof handle.abort === "function") { try { handle.abort("disposed"); } catch {} }
    }
  }

  clear() {
    for (const [key, handle] of this.turns.entries()) {
      if (handle && handle.signal !== undefined) this.interrupted.set(key, { signal: handle.signal, reason: "disposed" });
      if (handle && typeof handle.abort === "function") { try { handle.abort("disposed"); } catch {} }
    }
    this.turns.clear();
  }
}

function sessionIdOf(agent) {
  if (!agent || typeof agent !== "object") return "";
  if (agent.id !== undefined && agent.id !== null) return String(agent.id);
  if (agent.session && agent.session.id !== undefined && agent.session.id !== null) return String(agent.session.id);
  return "";
}

export async function executeAcpToolBatch(input, turnRegistry) {
  const { calls = [], signal, agent, log } = input || {};
  const sessionId = sessionIdOf(agent);
  const turn = turnRegistry && sessionId !== "" ? turnRegistry.get(sessionId) : undefined;
  const session = agent && agent.session;
  const canLog = Boolean(log && session && typeof session.append === "function");

  const callSeqs = calls.map((block) => {
    if (!canLog) return undefined;
    return session.append("tool/call", {
      turn: log.turn,
      step: log.step,
      callId: block.id,
      name: block.name,
      arguments: block.arguments
    }).seq;
  });

  const settledEntries = await Promise.all(calls.map(async (block) => {
    if (turn && typeof turn.awaitTool === "function") {
      return turn.awaitTool(block.id, signal);
    }
    return { status: signal && signal.aborted ? "cancelled" : "completed" };
  }));

  const results = [];
  for (let i = 0; i < calls.length; i += 1) {
    const block = calls[i];
    const outcome = mapToolResult(settledEntries[i], block);
    if (canLog) {
      if (block.name === "todo_write" && !outcome.isError) {
        const todos = extractTodosFromCall(settledEntries[i], block);
        if (todos !== undefined) {
          session.append("todo/write", { todos });
        }
      }
      session.append("tool/result", {
        turn: log.turn,
        step: log.step,
        message: buildToolResultMessage({ callId: block.id, content: outcome.content, isError: outcome.isError }),
        ...(outcome.error && outcome.error.info ? { error: outcome.error.info } : {}),
        ...(outcome.meta !== undefined ? { meta: outcome.meta } : {})
      }, {
        surfaceOp: "append",
        ...(callSeqs[i] !== undefined ? { sourceEventSeqs: [callSeqs[i]] } : {})
      });
    }
    results.push({ callId: block.id, result: outcome });
  }

  const aborted = Boolean(signal && signal.aborted);
  const concluded = Boolean(turn && turn.settled && !turn.hasPendingOutput() && !turn.endError && !aborted);

  if ((aborted || concluded) && turn) {
    if (typeof turn.cleanup === "function") await turn.cleanup();
    if (turnRegistry && sessionId !== "") turnRegistry.delete(sessionId, turn);
  }

  return { results, additionalContexts: [], concluded };
}

export function createAcpToolExecutor({ agent, turnRegistry, rootTools, agentPresets, config }) {
  const isAcpActive = (targetAgent = agent) => {
    const id = sessionIdOf(targetAgent);
    if (id !== "" && turnRegistry && turnRegistry.get(id) !== undefined) return true;
    const preset = presetOf(targetAgent, typeof agentPresets === "function" ? agentPresets() : agentPresets);
    return isAcpPreset(preset, config);
  };

  let self;
  const fallback = (targetAgent = agent) => {
    const tools = typeof rootTools === "function" ? rootTools() : rootTools;
    if (!tools || typeof tools.selectExecutor !== "function") return undefined;
    const presets = typeof agentPresets === "function" ? agentPresets() : agentPresets;
    const parentScope = presets && typeof presets.generationFor === "function" && targetAgent && targetAgent.ctx
      ? presets.generationFor(targetAgent.ctx)?.key
      : undefined;
    if (parentScope !== undefined) {
      try {
        const scoped = tools.selectExecutor(parentScope);
        if (scoped && scoped !== self) return scoped;
      } catch {}
    }
    try {
      const root = tools.selectExecutor();
      if (root && root !== self) return root;
    } catch {}
    return undefined;
  };

  self = {
    describe(tools) {
      if (isAcpActive(agent)) return { schemas: [], knownNames: [] };
      const fb = fallback(agent);
      return fb && typeof fb.describe === "function" ? fb.describe(tools) : { schemas: [], knownNames: [] };
    },
    async execute(input) {
      const target = (input && input.agent) || agent;
      if (isAcpActive(target)) return executeAcpToolBatch(input, turnRegistry);
      const fb = fallback(target);
      if (fb && typeof fb.execute === "function") return fb.execute(input);
      throw new Error("No fallback tool executor available for non-ACP preset");
    }
  };
  return self;
}
