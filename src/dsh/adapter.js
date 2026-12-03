/**
 * DSH LlmAdapter implementation driving TurnMachine over AcpSessionRuntime.
 */

import { LlmAdapter } from "@deepseek-ai/dsh-llm";
import { CODEBUDDY_ID, agentByPreset, agentByProvider, loginNameOf } from "./agents.js";
import { isWellFormedModelId } from "./models.js";
import { presetOf, workspaceOf } from "./preset.js";
import {
  IMAGE_READ_ERROR,
  ImagePromptError,
  NO_WORKSPACE_MESSAGE,
  acpPromptFromContent,
  acpPromptHasContent,
  hasUserPrompt,
  interruptedTurnMessage,
  isToolContinuation,
  noPromptMessage,
  titleFromTitleRequest,
  userTurnContent
} from "./prompt.js";
import { TurnRegistry } from "./tool-executor.js";
import {
  TurnMachine,
  drainTurnStep,
  finishAborted,
  finishError,
  finishStop
} from "../state/turn-machine.js";
import { serviceOf, trimmed } from "../util.js";

const DEFAULT_REGISTRY = new TurnRegistry();

function agentOf(ctx, options) {
  const agents = serviceOf(ctx, "agents");
  if (agents && typeof agents.currentInitiator === "function") {
    const cur = agents.currentInitiator();
    if (cur) return cur;
  }
  const sid = options && options.sessionId;
  if (agents && typeof agents.get === "function" && sid !== undefined && sid !== null) {
    const found = agents.get(sid);
    if (found) return found;
  }
  return undefined;
}

function selectedModelId(options) {
  const fromCfg = trimmed(options && options.config && options.config.model);
  return fromCfg || trimmed(options && options.model);
}

function selectedReasoningEffort(options) {
  return trimmed(options && options.reasoningEffort) || trimmed(options && options.config && options.config.reasoningEffort);
}

function displayNameOf(agent, options, config) {
  const fromPreset = agentByPreset(presetOf(agent), config);
  if (fromPreset) return fromPreset.name;
  const fromProvider = agentByProvider(options && options.provider, config);
  if (fromProvider) return fromProvider.name;
  return "ACP";
}

function agentIdOf(agent, options, config) {
  const fromPreset = agentByPreset(presetOf(agent), config);
  if (fromPreset) return fromPreset.id;
  const fromProvider = agentByProvider(options && options.provider, config);
  if (fromProvider) return fromProvider.id;
  return CODEBUDDY_ID;
}

async function* emitTitle(options, label = "ACP") {
  const title = titleFromTitleRequest(options) || trimmed(label) || "ACP";
  yield { type: "block-start", index: 0, blockType: "text" };
  yield { type: "text-delta", index: 0, text: title };
  yield { type: "block-end", index: 0, block: { type: "text", text: title } };
  yield finishStop();
}

export async function* streamTurn(options, deps = {}) {
  const signal = options && options.signal;
  const ctx = deps.ctx;
  const config = deps.config || {};
  const agent = agentOf(ctx, options);
  const registry = deps.turnRegistry || DEFAULT_REGISTRY;
  const sessionId = agent && agent.id !== undefined
    ? String(agent.id)
    : String(options && options.sessionId ? options.sessionId : "default");

  if (signal !== undefined && signal.aborted) {
    const stale = registry.get(sessionId);
    if (stale) { stale.abort("cancelled"); await stale.cleanup(); }
    yield finishAborted();
    return;
  }

  const label = displayNameOf(agent, options, config);
  const agentId = agentIdOf(agent, options, config);

  const purpose = options && options.purpose !== undefined && options.purpose !== null ? String(options.purpose) : "";
  if (purpose !== "") {
    if (purpose !== "session-title") {
      yield finishError(`${label} cannot serve the ${purpose} request`, "UNSUPPORTED");
      return;
    }
    yield* emitTitle(options, label);
    return;
  }

  let turn = registry.get(sessionId);
  if (turn !== undefined && turn.signal !== signal) {
    turn.abort("superseded");
    await turn.cleanup();
    turn = undefined;
  }

  if (turn === undefined) {
    if (typeof registry.consumeInterrupted === "function" && registry.consumeInterrupted(sessionId, signal) !== undefined) {
      yield finishAborted(interruptedTurnMessage(label));
      return;
    }
    const content = userTurnContent(options && options.messages);
    if (!hasUserPrompt(content)) {
      if (isToolContinuation(options && options.messages)) {
        yield finishAborted(interruptedTurnMessage(label));
        return;
      }
      yield finishError(noPromptMessage(label), "INVALID_ARGS");
      return;
    }
    const director = deps.director;
    const cwd = workspaceOf(agent);
    if (cwd === "") {
      yield finishError(NO_WORKSPACE_MESSAGE, "INVALID_ARGS");
      return;
    }
    if (!director || typeof director.hostFor !== "function") {
      yield finishError(`${label} adapter is not initialized`, "PROVIDER");
      return;
    }

    let prompt;
    try {
      prompt = await acpPromptFromContent(content, { attachments: serviceOf(ctx, "attachments"), signal });
    } catch (err) {
      yield finishError(err instanceof ImagePromptError ? err.message : IMAGE_READ_ERROR, "INVALID_ARGS");
      return;
    }
    if (!acpPromptHasContent(prompt)) {
      yield finishError(noPromptMessage(label), "INVALID_ARGS");
      return;
    }

    const host = director.hostFor(sessionId, agentId);
    const subagentRouter = typeof director.routerFor === "function"
      ? director.routerFor(sessionId, agentId)
      : undefined;
    turn = new TurnMachine({
      host,
      sessionId,
      agent,
      ctx,
      label,
      signal,
      registry,
      subagentRouter,
      ...(Number.isFinite(config.retryBackoffMs) ? { retryBackoffMs: config.retryBackoffMs } : {}),
      ...(Number.isFinite(config.maxPromptAttempts) ? { maxPromptAttempts: config.maxPromptAttempts } : {}),
      prompt,
      cwd,
      model: selectedModelId(options),
      reasoningEffort: selectedReasoningEffort(options)
    });
    registry.set(sessionId, turn);
  }

  yield* drainTurnStep(turn, signal, label);
}

export class AcpLlmAdapter extends LlmAdapter {
  constructor({ director, ctx, catalogs, turnRegistry, config } = {}) {
    super();
    this.director = director;
    this.ctx = ctx;
    this.catalogs = catalogs;
    this.turnRegistry = turnRegistry;
    this.config = config || {};
  }

  catalogOf(provider) {
    if (!this.catalogs) return undefined;
    return typeof this.catalogs.get === "function" ? this.catalogs.get(provider) : this.catalogs[provider];
  }

  contextWindow(provider, modelInfo) {
    const reported = this.director && typeof this.director.contextWindowOf === "function"
      ? this.director.contextWindowOf(provider)
      : (this.director && this.director.reportedContextWindow);
    if (typeof reported === "number" && Number.isFinite(reported) && reported > 0) return Math.round(reported);
    if (modelInfo && typeof modelInfo.contextWindow === "number" && Number.isFinite(modelInfo.contextWindow) && modelInfo.contextWindow > 0) {
      return Math.round(modelInfo.contextWindow);
    }
    return undefined;
  }

  providerInfo(provider) {
    const agent = agentByProvider(provider, this.config);
    return { id: provider, name: agent ? agent.name : loginNameOf(provider, this.config) };
  }

  async listModels(provider) {
    const catalog = this.catalogOf(provider);
    if (catalog && typeof catalog.scheduleRefresh === "function") catalog.scheduleRefresh();
    const models = catalog && typeof catalog.list === "function" ? catalog.list() : [];
    if (models.length === 0 && catalog && typeof catalog.failure === "function") {
      const failure = catalog.failure();
      if (trimmed(failure) !== "") throw new Error(failure);
    }
    return models.map((m) => ({
      provider,
      id: m.id,
      name: m.name,
      description: m.description,
      inputModalities: ["text", "image"],
      ...(m.badge && m.badge.text ? { badge: { text: m.badge.text, tone: m.badge.tone } } : {})
    }));
  }

  async resolveModel(provider, model) {
    const id = trimmed(model);
    if (!isWellFormedModelId(id)) return undefined;
    const catalog = this.catalogOf(provider);
    const found = catalog && typeof catalog.list === "function" ? catalog.list().find((m) => m.id === id) : undefined;
    const contextWindow = this.contextWindow(provider, found);
    const reasoning = (found && found.reasoning && Array.isArray(found.reasoning.efforts) && found.reasoning.efforts.length > 0)
      ? found.reasoning
      : (catalog && typeof catalog.reasoning === "function" ? catalog.reasoning() : undefined);
    return {
      provider,
      id,
      name: found ? found.name : id,
      description: found ? found.description : undefined,
      inputModalities: ["text", "image"],
      ...(contextWindow !== undefined ? { context: { contextWindow } } : {}),
      ...(reasoning && Array.isArray(reasoning.efforts) && reasoning.efforts.length > 0 ? { reasoning } : {})
    };
  }

  async *stream(options) {
    yield* streamTurn(options, {
      director: this.director,
      ctx: this.ctx,
      turnRegistry: this.turnRegistry,
      config: this.config
    });
  }
}
