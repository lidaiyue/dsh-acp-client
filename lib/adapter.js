import { LlmAdapter } from "@deepseek-ai/dsh-llm";

import { agentByProvider, loginNameOf } from "./agents.js";
import { isWellFormedModelId } from "./models.js";
import { MODEL_NAME, PROVIDER } from "./preset.js";
import { streamTurn } from "./stream.js";

export class CodeBuddyAdapter extends LlmAdapter {
  constructor({ director, ctx, catalog, catalogs, turnRegistry } = {}) {
    super();
    this.director = director;
    this.ctx = ctx;
    this.catalog = catalog;
    this.catalogs = catalogs;
    this.turnRegistry = turnRegistry;
  }

  catalogOf(provider) {
    if (this.catalogs) {
      if (typeof this.catalogs.get === "function") {
        const found = this.catalogs.get(provider);
        if (found) return found;
      } else if (provider && this.catalogs[provider]) {
        return this.catalogs[provider];
      }
      return undefined;
    }
    return this.catalog;
  }

  contextWindow(provider, modelInfo) {
    const reported = this.director && typeof this.director.contextWindowOf === "function"
      ? this.director.contextWindowOf(provider)
      : (this.director && this.director.reportedContextWindow);
    if (typeof reported === "number" && Number.isFinite(reported) && reported > 0) return Math.round(reported);
    if (modelInfo && typeof modelInfo.contextWindow === "number" && Number.isFinite(modelInfo.contextWindow) && modelInfo.contextWindow > 0) {
      return Math.round(modelInfo.contextWindow);
    }
    // Do not invent a window (the previous 1_000_000 fallback made the
    // occupancy meter show a fake percentage, often 100% when billing
    // usage was a summed tool-loop total). Omit capacity until the agent
    // reports usage_update.size or the catalog discloses one.
    return undefined;
  }

  providerInfo(provider) {
    const agent = agentByProvider(provider);
    return { id: provider, name: agent ? agent.name : (provider === PROVIDER ? MODEL_NAME : loginNameOf(provider)) };
  }

  async listModels(provider) {
    const catalog = this.catalogOf(provider);
    if (catalog && typeof catalog.scheduleRefresh === "function") {
      catalog.scheduleRefresh();
    }
    const models = catalog && typeof catalog.list === "function" ? catalog.list() : [];
    // Official buildModelCatalog omits empty groups and only surfaces a
    // picker failure when listModels throws. Throw after a failed or empty
    // refresh so the provider is not silently dropped. Keep a previous
    // successful list when it still exists.
    if (models.length === 0 && catalog && typeof catalog.failure === "function") {
      const failure = catalog.failure();
      if (typeof failure === "string" && failure.trim() !== "") {
        throw new Error(failure);
      }
    }
    return models.map((model) => {
      const entry = {
        provider,
        id: model.id,
        name: model.name,
        description: model.description,
        inputModalities: ["text", "image"]
      };
      if (model.badge && typeof model.badge === "object" && model.badge.text) {
        entry.badge = { text: model.badge.text, tone: model.badge.tone };
      }
      return entry;
    });
  }

  async resolveModel(provider, model) {
    const id = typeof model === "string" ? model.trim() : "";
    if (!isWellFormedModelId(id)) return undefined;
    const catalog = this.catalogOf(provider);
    const found = catalog && typeof catalog.list === "function"
      ? catalog.list().find((item) => item.id === id)
      : undefined;
    const contextWindow = this.contextWindow(provider, found);
    const resolved = {
      provider,
      id,
      name: found ? found.name : id,
      description: found ? found.description : undefined,
      inputModalities: ["text", "image"]
    };
    if (contextWindow !== undefined) {
      resolved.context = { contextWindow };
    }
    const modelReasoning = found && found.reasoning && Array.isArray(found.reasoning.efforts) && found.reasoning.efforts.length > 0
      ? found.reasoning
      : undefined;
    const reasoning = modelReasoning || (catalog && typeof catalog.reasoning === "function"
      ? catalog.reasoning()
      : undefined);
    if (reasoning && Array.isArray(reasoning.efforts) && reasoning.efforts.length > 0) {
      resolved.reasoning = reasoning;
    }
    return resolved;
  }

  async *stream(options) {
    yield* streamTurn(options, {
      director: this.director,
      ctx: this.ctx,
      turnRegistry: this.turnRegistry
    });
  }
}

export { PROVIDER };
