/**
 * Scoped official DSH `ToolExecutor` and in-flight ACP turn registry.
 *
 * ACP agents execute their own tools inside one `session/prompt` RPC. To render
 * official DSH tool cards, diffs, and collapsible turn process disclosures on
 * both Web and Mobile, `streamTurn()` emits official `tool-call` blocks and
 * yields `finish: { kind: "tool-calls" }`. The DSH agent loop immediately calls
 * this executor, which logs official `tool/call` and `tool/result` events on
 * `agent.session` as each ACP tool settles, then hands control back to the next
 * step of the same in-flight ACP turn.
 */

import { randomUUID } from "node:crypto";
import { createToolResultMessage as dshCreateToolResultMessage } from "@deepseek-ai/dsh-llm";
import { isAcpPreset } from "./catalog-scope.js";
import { presetOf } from "./preset.js";
import { mapToolResult } from "./tool-map.js";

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

/**
 * Tracks active in-flight ACP turns keyed by DSH sessionId so `streamTurn()`
 * and `AcpToolExecutor.execute()` share the exact same live ACP turn across
 * multiple DSH loop steps.
 */
export class AcpTurnRegistry {
  constructor() {
    this.turns = new Map();
    this.interrupted = new Map();
  }

  get(sessionId) {
    return this.turns.get(String(sessionId));
  }

  set(sessionId, handle) {
    const key = String(sessionId);
    this.interrupted.delete(key);
    this.turns.set(key, handle);
  }

  delete(sessionId, handle) {
    const key = String(sessionId);
    if (handle === undefined || this.turns.get(key) === handle) {
      this.turns.delete(key);
    }
  }

  /**
   * Consume a recorded mid-turn interruption if it matches the caller's active
   * turn `signal`. A new turn with a different signal clears any stale record.
   */
  consumeInterrupted(sessionId, signal) {
    const key = String(sessionId);
    const entry = this.interrupted.get(key);
    if (entry === undefined) return undefined;
    if (signal !== undefined && entry.signal === signal) {
      this.interrupted.delete(key);
      return entry;
    }
    if (signal !== undefined && entry.signal !== signal) {
      this.interrupted.delete(key);
    }
    return undefined;
  }

  release(sessionId) {
    const key = String(sessionId);
    const handle = this.turns.get(key);
    this.turns.delete(key);
    if (handle) {
      if (handle.signal !== undefined) {
        this.interrupted.set(key, { signal: handle.signal, reason: "disposed" });
      }
      if (typeof handle.abort === "function") {
        try { handle.abort("disposed"); } catch {}
      }
    }
  }

  clear() {
    for (const [key, handle] of this.turns.entries()) {
      if (handle && handle.signal !== undefined) {
        this.interrupted.set(key, { signal: handle.signal, reason: "disposed" });
      }
      if (handle && typeof handle.abort === "function") {
        try { handle.abort("disposed"); } catch {}
      }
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

/**
 * Execute one batch of ACP `tool-call` blocks by logging official `tool/call`,
 * awaiting each tool's settlement in the in-flight ACP turn, and logging
 * official `tool/result` (with diffs/errors when present).
 */
export async function executeAcpToolBatch(input, turnRegistry) {
  const { calls = [], signal, agent, log } = input || {};
  const sessionId = sessionIdOf(agent);
  const turn = turnRegistry && sessionId !== "" ? turnRegistry.get(sessionId) : undefined;
  const session = agent && agent.session;
  const canLog = Boolean(log && session && typeof session.append === "function");

  // 1. Log `tool/call` for every call up-front so official UIs immediately show
  //    all parallel running tool cards while ACP executes them.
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

  // 2. Await each tool's ACP settlement (in parallel) and commit `tool/result`
  //    in model order, matching `@deepseek-ai/dsh-tools` batch semantics.
  const settledEntries = await Promise.all(calls.map(async (block) => {
    if (turn && typeof turn.awaitTool === "function") {
      return await turn.awaitTool(block.id, signal);
    }
    return { status: signal && signal.aborted ? "cancelled" : "completed" };
  }));

  const results = [];
  for (let i = 0; i < calls.length; i += 1) {
    const block = calls[i];
    const entry = settledEntries[i];
    const outcome = mapToolResult(entry, block);
    if (canLog) {
      session.append("tool/result", {
        turn: log.turn,
        step: log.step,
        message: buildToolResultMessage({
          callId: block.id,
          content: outcome.content,
          isError: outcome.isError
        }),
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
  // Conclude directly only if the ACP turn already finished with no trailing
  // content, no pending usage, and no error to report in a follow-up step.
  const concluded = Boolean(
    turn
    && turn.settled
    && !turn.hasPendingOutput()
    && !turn.endError
    && !aborted
  );
  if (aborted && turn) {
    if (typeof turn.cleanup === "function") await turn.cleanup();
    if (turnRegistry && sessionId !== "") turnRegistry.delete(sessionId, turn);
  } else if (concluded && turnRegistry && sessionId !== "") {
    if (typeof turn.cleanup === "function") await turn.cleanup();
    turnRegistry.delete(sessionId, turn);
  }

  return {
    results,
    additionalContexts: [],
    concluded
  };
}

/**
 * Create a scoped `ToolExecutor` for an agent.
 *
 * When the agent's live preset is an ACP preset (or an ACP turn is active for
 * it), this executor exposes zero DSH tool schemas and settles ACP tool calls
 * via `executeAcpToolBatch`. If the user switches a blank session away from an
 * ACP preset to a standard preset, it transparently delegates back to the root
 * DSH tool executor.
 */
export function createAcpToolExecutor({ agent, turnRegistry, rootTools, agentPresets }) {
  const isAcpActive = (targetAgent = agent) => {
    const id = sessionIdOf(targetAgent);
    if (id !== "" && turnRegistry && turnRegistry.get(id) !== undefined) return true;
    const preset = presetOf(targetAgent, typeof agentPresets === "function" ? agentPresets() : agentPresets);
    return isAcpPreset(preset);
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
      if (isAcpActive(agent)) {
        return { schemas: [], knownNames: [] };
      }
      const fb = fallback(agent);
      if (fb && typeof fb.describe === "function") return fb.describe(tools);
      return { schemas: [], knownNames: [] };
    },
    async execute(input) {
      const target = (input && input.agent) || agent;
      if (isAcpActive(target)) {
        return executeAcpToolBatch(input, turnRegistry);
      }
      const fb = fallback(target);
      if (fb && typeof fb.execute === "function") return fb.execute(input);
      throw new Error("No fallback tool executor available for non-ACP preset");
    }
  };
  return self;
}
