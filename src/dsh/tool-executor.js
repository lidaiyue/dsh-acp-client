/**
 * Scoped DSH ToolExecutor (<=0.2) / ToolRegistry (0.3+) and in-flight TurnRegistry.
 */

import { randomUUID } from "node:crypto";
import { HarnessError, createToolResultMessage as dshCreateToolResultMessage } from "@deepseek-ai/dsh-llm";
import { isAcpPreset, presetOf } from "./preset.js";
import { extractTodosFromCall, mapToolResult } from "./tool-mapper.js";

/**
 * Tool names pre-declared by the DSH 0.3 ACP root registry.
 *
 * DSH 0.3 captures `ToolStep` (the set of callable tool names) BEFORE
 * `AcpLlmAdapter.stream()` runs, and rejects any tool call whose name was not
 * declared in that step as `UNKNOWN_TOOL`. Keeping this set fixed covers all
 * official DSH tool cards plus common ACP kinds with zero spurious
 * `tool-addition` developer messages between steps; any other custom/MCP tool
 * name falls back to `"tool"` with its original name preserved in arguments.
 */
export const ACP_BRIDGED_TOOL_NAMES = Object.freeze([
  "bash",
  "read",
  "write",
  "edit",
  "grep",
  "glob",
  "web_search",
  "web_fetch",
  "todo_write",
  "subagent",
  "tool",
  "think",
  "switch_mode",
  "delete",
  "move",
  "other"
]);

const ACP_BRIDGED_TOOL_NAME_SET = new Set(ACP_BRIDGED_TOOL_NAMES);
const ROOT_REGISTRY_AGENTS = new WeakSet();

export function markRootRegistryAgent(agent) {
  if (agent && typeof agent === "object") ROOT_REGISTRY_AGENTS.add(agent);
}

export function isRootRegistryAgent(agent) {
  return Boolean(agent && typeof agent === "object" && ROOT_REGISTRY_AGENTS.has(agent));
}

export function normalizeMappedCallForAgent(mapped, agent) {
  if (!mapped || !isRootRegistryAgent(agent)) return mapped;
  if (ACP_BRIDGED_TOOL_NAME_SET.has(mapped.name)) return mapped;
  let parsed = {};
  if (typeof mapped.arguments === "string" && mapped.arguments.trim() !== "") {
    try {
      const candidate = JSON.parse(mapped.arguments);
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) parsed = candidate;
      else parsed = { input: candidate };
    } catch {
      parsed = { input: mapped.arguments };
    }
  }
  const wrapped = parsed.tool === undefined ? { tool: mapped.name, ...parsed } : parsed;
  return {
    id: mapped.id,
    name: "tool",
    arguments: JSON.stringify(wrapped)
  };
}

class AcpToolExecutionError extends HarnessError {
  constructor(message, code = "TOOL_FAILED", name = "ToolError") {
    super(message || "Tool execution failed", code);
    this.name = name;
  }
}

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
    this.lastStats = new Map();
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

  rememberStats(sessionId, snapshot) {
    if (!snapshot || typeof snapshot !== "object") return;
    const key = String(sessionId);
    if (this.lastStats.has(key)) this.lastStats.delete(key);
    this.lastStats.set(key, { ...snapshot, running: false });
    while (this.lastStats.size > 64) {
      const oldest = this.lastStats.keys().next().value;
      if (oldest === undefined) break;
      this.lastStats.delete(oldest);
    }
  }

  liveStats(sessionId) {
    const key = String(sessionId);
    const turn = this.turns.get(key);
    if (turn && typeof turn.liveStatsSnapshot === "function") {
      return turn.liveStatsSnapshot();
    }
    return this.lastStats.get(key) ?? null;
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
    this.lastStats.delete(key);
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
    this.lastStats.clear();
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
      // DSH 0.3 removed `selectExecutor()`, so this fallback no longer finds the
      // host executor; name the cause instead of reporting a generic miss.
      throw new Error("No fallback tool executor available for non-ACP preset (DSH 0.3 removed ctx.tools.selectExecutor(); use createAcpToolRegistry with ctx.tools.setRoot())");
    }
  };
  return self;
}

export async function cleanupAcpTurn(agent, turnRegistry, { force = false } = {}) {
  const sessionId = sessionIdOf(agent);
  if (sessionId === "" || !turnRegistry) return;
  const turn = turnRegistry.get(sessionId);
  if (!turn) return;
  const concluded = Boolean(turn.settled && !turn.hasPendingOutput() && !turn.endError);
  if (!force && !concluded) return;
  if (force && !turn.settled && typeof turn.abort === "function") {
    try { turn.abort("cancelled"); } catch {}
  }
  if (typeof turn.cleanup === "function") await turn.cleanup();
  turnRegistry.delete(sessionId, turn);
}

/**
 * Create a DSH 0.3+ scoped root `ToolRegistry` for one ACP agent.
 *
 * Installed via `agent.ctx.tools.setRoot(registry)` (per-agent scope, so it
 * never collides with the host's unscoped `NativeToolRegistry`). When the agent
 * is running an ACP preset, it exposes virtual tool definitions that await the
 * ACP CLI's own tool settlement from `TurnRegistry` instead of executing local
 * DSH tools. If a blank session switches away to a non-ACP preset, lookups
 * transparently delegate to the registrations `ctx.tools.setRoot()` included.
 */
export function createAcpToolRegistry({ agent, turnRegistry, agentPresets, config, failedOutcomes = new WeakMap() }) {
  const isAcpActive = (targetAgent = agent) => {
    const target = targetAgent || agent;
    const id = sessionIdOf(target);
    if (id !== "" && turnRegistry && turnRegistry.get(id) !== undefined) return true;
    const preset = presetOf(target, typeof agentPresets === "function" ? agentPresets() : agentPresets);
    return isAcpPreset(preset, config);
  };

  const own = new Map();
  const sources = [];

  const makeDefinition = (toolName) => ({
    name: toolName,
    description: `ACP bridged tool (${toolName})`,
    parameters: { type: "object", properties: {} },
    host: "independent",
    output: {
      schema: {},
      render(_args, value) {
        return value && Array.isArray(value.content) ? value.content : [{ type: "text", text: "" }];
      },
      presentationMeta(_args, value) {
        return value && value.meta !== undefined ? value.meta : null;
      }
    },
    isConcurrencySafe() {
      return true;
    },
    async execute(args, exec) {
      const target = (exec && exec.agent) || agent;
      const callId = exec && exec.callId !== undefined ? String(exec.callId) : "";
      const signal = exec && exec.signal;
      const sessionId = sessionIdOf(target);
      const turn = turnRegistry && sessionId !== "" ? turnRegistry.get(sessionId) : undefined;
      const settled = turn && typeof turn.awaitTool === "function"
        ? await turn.awaitTool(callId, signal)
        : { status: signal && signal.aborted ? "cancelled" : "completed" };

      const serializedArgs = typeof args === "string"
        ? args
        : (() => { try { return JSON.stringify(args ?? {}); } catch { return "{}"; } })();
      const block = { id: callId, name: toolName, arguments: serializedArgs };
      const outcome = mapToolResult(settled, block);

      if (toolName === "todo_write" && !outcome.isError) {
        const session = target && target.session;
        if (session && typeof session.append === "function") {
          const todos = extractTodosFromCall(settled, block);
          if (todos !== undefined) {
            session.append("todo/write", { todos });
          }
        }
      }

      if (outcome.isError) {
        const errInfo = outcome.error && outcome.error.info;
        const errMsg = (outcome.error && outcome.error.message)
          || (outcome.content && outcome.content[0] && outcome.content[0].text)
          || "Tool execution failed";
        if (exec && exec.token !== undefined && failedOutcomes) {
          failedOutcomes.set(exec.token, {
            isError: true,
            content: outcome.content,
            error: outcome.error || { message: errMsg },
            ...(outcome.meta !== undefined ? { meta: outcome.meta } : {})
          });
        }
        throw new AcpToolExecutionError(
          errMsg,
          (errInfo && errInfo.code) || "TOOL_FAILED",
          (errInfo && errInfo.name) || "ToolError"
        );
      }

      const aborted = Boolean(signal && signal.aborted);
      const concluded = Boolean(turn && turn.settled && !turn.hasPendingOutput() && !turn.endError && !aborted);
      if (concluded && exec && typeof exec.concludeTurn === "function") {
        exec.concludeTurn();
      }

      return {
        content: outcome.content,
        meta: outcome.meta !== undefined ? outcome.meta : null
      };
    }
  });

  const bridgedByName = new Map();
  const bridgedList = [];
  for (const toolName of ACP_BRIDGED_TOOL_NAMES) {
    const def = makeDefinition(toolName);
    bridgedByName.set(toolName, def);
    bridgedList.push(def);
  }

  return {
    isAcpActive,
    failedOutcomes,
    register(tool) {
      if (!tool || typeof tool.name !== "string") throw new TypeError("tool definition must have a name");
      if (own.has(tool.name)) throw new Error(`tool "${tool.name}" is already registered in ACP tool registry`);
      own.set(tool.name, tool);
      return () => {
        if (own.get(tool.name) === tool) own.delete(tool.name);
      };
    },
    include(registry) {
      sources.push(registry);
      return () => {
        const idx = sources.indexOf(registry);
        if (idx !== -1) sources.splice(idx, 1);
      };
    },
    get(name, scope) {
      if (isAcpActive(scope || agent)) {
        return bridgedByName.get(name);
      }
      if (own.has(name)) return own.get(name);
      for (const source of sources) {
        const found = source.get(name, scope);
        if (found !== undefined) return found;
      }
      return undefined;
    },
    getAll(scope) {
      if (isAcpActive(scope || agent)) {
        return bridgedList.slice();
      }
      const list = [...own.values()];
      for (const source of sources) {
        list.push(...source.getAll(scope));
      }
      return list;
    }
  };
}
