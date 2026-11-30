import { WorkspaceError, explainAgentError, redact } from "./acp.js";
import {
  isCancelledError,
  kindOfOptionId,
  pickAllowOptionId,
  pickRejectOptionId,
  decisionNameForKind
} from "./permission.js";
import { mergeToolContent } from "./session-update.js";
import { answerFromQuestions, questionKey } from "./questions.js";
import { SessionLoadError } from "./session-store.js";
import {
  isGenericTitle,
  isTerminalStatus,
  isToolReady,
  looksLikeToolName,
  mapToolCall,
  normalizeTodos
} from "./tool-map.js";
import { AcpTurnRegistry } from "./tool-executor.js";
import { CODEBUDDY_ID, agentByPreset, agentByProvider } from "./agents.js";
import { ImagePromptError, acpPromptFromContent, acpPromptHasContent } from "./images.js";
import { createFileLinkNormalizer } from "./file-links.js";
import { NO_WORKSPACE_MESSAGE, IMAGE_READ_ERROR, hasUserPrompt, interruptedTurnMessage, isToolContinuation, messageText, noPromptMessage, userPromptOf, userTurnContent } from "./prompt.js";
import { PROVIDER, presetOf, workspaceOf } from "./preset.js";
import { placeholderStepUsage, usageWithOccupancy } from "./usage.js";

const DEFAULT_REGISTRY = new AcpTurnRegistry();

export function failureOf(message, code = "PROVIDER") {
  return { message: String(message), code: String(code) };
}

export function finishStop() {
  return { type: "finish", reason: { kind: "stop" } };
}

export function finishToolCalls() {
  return { type: "finish", reason: { kind: "tool-calls" } };
}

/**
 * Usage for a step that is handing off at a tool call.
 * The provider sample stays on the last step that still has tokens to
 * decode, so a trailing answer keeps the real output. A handoff before
 * that sample exists gets a zero sample so its decode window still counts.
 */
function usageToYield(turn) {
  return usageWithOccupancy(turn.usage, turn.context);
}

function* emitHandoffUsage(turn) {
  if (turn.usageEmitted) return;
  if (turn.usage && turn.settled && turn.streamQueue.length === 0) {
    turn.usageEmitted = true;
    yield { type: "usage", usage: usageToYield(turn) };
    return;
  }
  yield { type: "usage", usage: placeholderStepUsage() };
}

export function finishError(message, code = "PROVIDER") {
  return { type: "finish", reason: { kind: "error", failure: failureOf(message, code) } };
}

export function finishAborted(message = "cancelled", code = "ABORTED") {
  return { type: "finish", reason: { kind: "aborted", failure: failureOf(message, code) } };
}

/**
 * Model id chosen in the DSH picker / loop config.
 */
export function selectedModelId(options) {
  const config = options && options.config && typeof options.config === "object" ? options.config : undefined;
  const fromConfig = config && typeof config.model === "string" ? config.model.trim() : "";
  if (fromConfig !== "") return fromConfig;
  const fromOptions = options && typeof options.model === "string" ? options.model.trim() : "";
  return fromOptions;
}

/**
 * Read a Cordis service off `ctx` without letting a reflect/inject throw escape.
 */
export function serviceOf(ctx, name) {
  if (ctx === undefined || ctx === null || typeof ctx !== "object") return undefined;
  if (typeof ctx.get === "function") {
    try {
      const got = ctx.get(name);
      if (got !== undefined) return got;
    } catch {}
  }
  try {
    return ctx[name];
  } catch {
    return undefined;
  }
}

/**
 * Reasoning effort chosen in the DSH composer picker.
 */
export function selectedReasoningEffort(options) {
  const fromOptions = options && typeof options.reasoningEffort === "string" ? options.reasoningEffort.trim() : "";
  if (fromOptions !== "") return fromOptions;
  const config = options && options.config && typeof options.config === "object" ? options.config : undefined;
  const fromConfig = config && typeof config.reasoningEffort === "string" ? config.reasoningEffort.trim() : "";
  return fromConfig;
}

export function agentOf(ctx, options) {
  const agents = serviceOf(ctx, "agents");
  if (agents && typeof agents.currentInitiator === "function") {
    const current = agents.currentInitiator();
    if (current) return current;
  }
  const sessionId = options && options.sessionId;
  if (agents && typeof agents.get === "function" && sessionId !== undefined && sessionId !== null) {
    const found = agents.get(sessionId);
    if (found) return found;
  }
  return undefined;
}

export const FULL_ACCESS_PRESET = "danger-full-access";

export function isFullAccessSession(ctx, agent) {
  const session = agent && typeof agent === "object" ? agent.session : undefined;
  if (session === undefined || session === null) return false;
  const presets = serviceOf(ctx, "permissionPresets");
  if (presets && typeof presets.current === "function") {
    try {
      return presets.current(session) === FULL_ACCESS_PRESET;
    } catch {
      return false;
    }
  }
  return false;
}

export function displayNameOf(agent, options, fallback = "CodeBuddy") {
  const preset = presetOf(agent);
  const fromPreset = agentByPreset(preset);
  if (fromPreset) return fromPreset.name;
  const provider = options && typeof options.provider === "string" ? options.provider : "";
  const fromProvider = agentByProvider(provider);
  if (fromProvider) return fromProvider.name;
  return typeof fallback === "string" && fallback !== "" ? fallback : "CodeBuddy";
}

export function agentIdOf(agent, options) {
  const preset = presetOf(agent);
  const fromPreset = agentByPreset(preset);
  if (fromPreset) return fromPreset.id;
  const provider = options && typeof options.provider === "string" ? options.provider : "";
  const fromProvider = agentByProvider(provider);
  if (fromProvider) return fromProvider.id;
  return CODEBUDDY_ID;
}

export function allowDecisionForOptions(options, fallback = "allow-once") {
  const optionId = pickAllowOptionId(options);
  if (optionId === undefined) return fallback;
  return decisionNameForKind(kindOfOptionId(options, optionId)) || fallback;
}

export function rejectDecisionForOptions(options, fallback = "reject") {
  const optionId = pickRejectOptionId(options);
  if (optionId === undefined) return fallback;
  return decisionNameForKind(kindOfOptionId(options, optionId)) || fallback;
}

function toUserQuestionItems(questions) {
  return questions.map((q, index) => {
    const item = {
      id: questionKey(q, index),
      question: q.question
    };
    if (typeof q.header === "string" && q.header.trim() !== "") item.header = q.header.trim();
    if (q.multiSelect === true) item.multiSelect = true;
    if (Array.isArray(q.options) && q.options.length > 0) {
      item.options = q.options.map((opt) => ({
        label: opt.label,
        ...(typeof opt.description === "string" && opt.description.trim() !== "" ? { description: opt.description.trim() } : {})
      }));
    }
    return item;
  });
}

function answersMapFromUserQuestions(result) {
  const map = {};
  const list = result && Array.isArray(result.answers) ? result.answers : [];
  for (const item of list) {
    if (!item || typeof item !== "object" || typeof item.id !== "string") continue;
    const values = Array.isArray(item.selected)
      ? item.selected.map((v) => String(v).trim()).filter(Boolean)
      : [];
    if (typeof item.custom === "string" && item.custom.trim() !== "") {
      values.push(item.custom.trim());
    }
    if (values.length > 0) map[item.id] = values;
  }
  return map;
}

/**
 * Resolve an ACP permission or question request through official DSH services:
 * - Question prompts -> `ctx.userQuestions.ask(...)`
 * - Tool permissions -> `danger-full-access` auto-allows; otherwise
 *   `ctx.approval.request(...)` (fails closed when unavailable or rejected).
 */
export async function decisionFromApproval(ctx, agent, event, signal, toolName) {
  const options = event && Array.isArray(event.options) ? event.options : [];
  if (signal !== undefined && signal.aborted) return "cancelled";
  if (!agent) return rejectDecisionForOptions(options);

  const hasQuestions = event && Array.isArray(event.questions) && event.questions.length > 0;
  if (hasQuestions) {
    const userQuestions = serviceOf(ctx, "userQuestions");
    if (!userQuestions || typeof userQuestions.ask !== "function") return "cancelled";
    try {
      const answer = await userQuestions.ask({
        agent,
        questions: toUserQuestionItems(event.questions),
        signal
      });
      const mapped = answersMapFromUserQuestions(answer);
      return answerFromQuestions(event, mapped);
    } catch (err) {
      if (isCancelledError(err, signal) || (err && err.code === "ASK_ABORTED")) return "cancelled";
      return "cancelled";
    }
  }

  if (isFullAccessSession(ctx, agent)) {
    return allowDecisionForOptions(options);
  }

  const approval = serviceOf(ctx, "approval");
  if (!approval || typeof approval.request !== "function") {
    return rejectDecisionForOptions(options);
  }

  const reasonParts = [];
  if (event && typeof event.title === "string" && event.title.trim() !== "") reasonParts.push(event.title.trim());
  if (event && typeof event.description === "string" && event.description.trim() !== "") {
    reasonParts.push(event.description.trim());
  }
  const req = {
    agent,
    toolName: (typeof toolName === "string" && toolName.trim() !== "") ? toolName.trim() : ((event && event.title) || "tool"),
    ...(event && event.toolCallId ? { callId: String(event.toolCallId) } : {}),
    ...(reasonParts.length > 0 ? { reason: reasonParts.join(" — ") } : {}),
    ...(signal !== undefined ? { signal } : {})
  };

  try {
    const outcome = await approval.request(req);
    if (outcome === "allowed-once") return allowDecisionForOptions(options, "allow-once");
    if (outcome === "cancelled") return "cancelled";
    return rejectDecisionForOptions(options, "reject");
  } catch (err) {
    if (isCancelledError(err, signal)) return "cancelled";
    return rejectDecisionForOptions(options, "reject");
  }
}

/**
 * Resolve an ACP v2 `elicitation/create` form through official `ctx.userQuestions.ask()`.
 */
async function resolveElicitationViaUserQuestions(ctx, agent, event, signal) {
  if (signal !== undefined && signal.aborted) return { decision: "cancelled" };
  const userQuestions = serviceOf(ctx, "userQuestions");
  const fields = event && event.form && Array.isArray(event.form.fields) ? event.form.fields : [];
  if (!agent || !userQuestions || typeof userQuestions.ask !== "function" || fields.length === 0) {
    return { decision: "cancelled" };
  }
  const questions = fields.map((field) => {
    const item = {
      id: field.name,
      question: field.title || field.name
    };
    if (field.description) item.detail = field.description;
    if (field.kind === "choices") item.multiSelect = true;
    if (field.kind === "boolean") {
      item.options = [{ label: "true" }, { label: "false" }];
    } else if (Array.isArray(field.options) && field.options.length > 0) {
      item.options = field.options.map((opt) => ({
        label: opt.label || opt.value,
        ...(opt.description ? { description: opt.description } : {})
      }));
    }
    return item;
  });
  try {
    const answer = await userQuestions.ask({ agent, questions, signal });
    const rawMap = answersMapFromUserQuestions(answer);
    const values = {};
    for (const field of fields) {
      const picked = rawMap[field.name];
      if (!picked || picked.length === 0) continue;
      const toValue = (label) => {
        const match = (field.options || []).find((opt) => opt.label === label || opt.value === label);
        return match ? match.value : label;
      };
      values[field.name] = field.kind === "choices" ? picked.map(toValue) : toValue(picked[0]);
    }
    return { reply: JSON.stringify(values) };
  } catch {
    return { decision: "cancelled" };
  }
}

function errorMessage(err, command, loginName) {
  if (err instanceof WorkspaceError) {
    if (err.code === "cwd-required" || err.code === "cwd-missing" || err.code === "cwd-not-absolute" || err.code === "cwd-not-directory") {
      return NO_WORKSPACE_MESSAGE;
    }
    return redact(err.message);
  }
  return explainAgentError(err, command, loginName);
}

function errorCode(err) {
  if (err instanceof WorkspaceError) return "INVALID_ARGS";
  const text = err && err.message ? String(err.message) : String(err ?? "");
  if (/auth|login|unauthoriz|未登录/i.test(text)) return "AUTH";
  if (err && err.code === "ENOENT") return "AUTH";
  return "PROVIDER";
}

function takeField(target, key, value) {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return false;
    if (key === "title" && isGenericTitle(trimmed)) return false;
    if (key === "name" && !looksLikeToolName(trimmed)) return false;
    if (target[key] === trimmed) return false;
    target[key] = trimmed;
    return true;
  }
  if (key === "rawInput") {
    if (target.rawInput === value) return false;
    target.rawInput = value;
    return true;
  }
  if (key === "locations") {
    if (!Array.isArray(value) || value.length === 0) return false;
    target.locations = value;
    return true;
  }
  return false;
}

function emptyToolEntry(toolCallId = "") {
  return {
    toolCallId,
    title: "",
    name: "",
    kind: "",
    status: "",
    rawInput: undefined,
    locations: undefined,
    content: undefined,
    rawOutput: undefined
  };
}

function mergeToolEntry(prev, event) {
  const next = prev === undefined ? emptyToolEntry() : prev;
  takeField(next, "name", event.name);
  if (next.name === "" && looksLikeToolName(event.title)) next.name = event.title.trim();
  if (next.name === "" && looksLikeToolName(next.title)) next.name = next.title;
  takeField(next, "title", event.title);
  takeField(next, "kind", event.kind);
  takeField(next, "rawInput", event.rawInput);
  takeField(next, "locations", event.locations);
  if (event.toolCallId !== undefined && event.toolCallId !== null && String(event.toolCallId).trim() !== "") {
    next.toolCallId = String(event.toolCallId).trim();
  }
  if (typeof event.status === "string" && event.status.trim() !== "") {
    next.status = event.status.trim();
  }
  mergeToolContent(next, event);
  return next;
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

/**
 * Owns one in-flight ACP `host.prompt()` execution across multiple DSH loop
 * steps (`streamTurn` <-> `AcpToolExecutor.execute`).
 */
class AcpTurnHandle {
  constructor({ host, sessionId, agent, ctx, label, signal, registry, prompt, cwd, model, reasoningEffort, mode }) {
    this.host = host;
    this.sessionId = sessionId;
    this.agent = agent;
    this.ctx = ctx;
    this.label = label;
    this.signal = signal;
    this.registry = registry;
    this.parentSessionId = host && host.sessionId ? String(host.sessionId) : "";

    this.streamQueue = [];
    this.tools = new Map();
    this.subagents = new Map();
    this.planSeq = 0;
    this.anonTools = 0;
    this.permissionTasks = [];

    this.settled = false;
    this.endError = undefined;
    this.usage = undefined;
    this.context = undefined;
    this.usageEmitted = false;
    this.wake = undefined;

    this._onAbort = () => this.abort("cancelled");
    if (signal !== undefined) {
      if (signal.aborted) this._onAbort();
      else signal.addEventListener("abort", this._onAbort, { once: true });
    }

    this.promptPromise = host.prompt(prompt, cwd, {
      onEvent: (event) => this.onEvent(event),
      signal,
      model,
      reasoningEffort,
      mode
    }).then(
      () => this.#finish(undefined),
      (err) => this.#finish(err)
    );
  }

  #bump() {
    if (this.wake !== undefined) {
      const fn = this.wake;
      this.wake = undefined;
      fn();
    }
  }

  #createTrack(callId, entry) {
    const gate = deferred();
    const track = {
      callId,
      entry,
      emitted: false,
      enqueued: false,
      settled: false,
      gate,
      settle: () => {
        if (track.settled) return;
        track.settled = true;
        gate.resolve(track.entry);
      }
    };
    this.tools.set(callId, track);
    return track;
  }

  #childSessionId(event) {
    const sid = event && typeof event.sessionId === "string" ? event.sessionId.trim() : "";
    if (sid === "") return "";
    if (this.parentSessionId && sid === this.parentSessionId) return "";
    if (this.subagents.has(sid)) return sid;
    if (this.parentSessionId && sid !== this.parentSessionId) return sid;
    return "";
  }

  #toolCallKey(event) {
    if (event && event.toolCallId !== undefined && event.toolCallId !== null && String(event.toolCallId).trim() !== "") {
      return String(event.toolCallId).trim();
    }
    this.anonTools += 1;
    return `acp-tool-${this.anonTools}`;
  }

  #enqueueItem(item) {
    this.streamQueue.push(item);
    this.#bump();
  }

  #resolvePermission(event) {
    const track = event && event.toolCallId ? this.tools.get(String(event.toolCallId)) : undefined;
    const mappedName = track && track.entry ? mapToolCall(track.entry).name : undefined;
    const task = (async () => {
      let result = this.signal && this.signal.aborted
        ? "cancelled"
        : await decisionFromApproval(this.ctx, this.agent, event, this.signal, mappedName);
      if (result && typeof result === "object" && result.answers && typeof result.answers === "object") {
        const built = answerFromQuestions(event, result.answers);
        if (built && built.optionId) result = { ...built, answers: built.answers || result.answers };
      }
      const payload = result && typeof result === "object"
        ? {
            id: event.id,
            ...(typeof result.optionId === "string" && result.optionId.trim() !== "" ? { optionId: result.optionId.trim() } : {}),
            ...(typeof result.decision === "string" && result.decision.trim() !== "" ? { decision: result.decision.trim() } : {}),
            ...(result.answers && typeof result.answers === "object" ? { answers: result.answers } : {}),
            ...(typeof result.reply === "string" ? { reply: result.reply } : {})
          }
        : { id: event.id, decision: result };
      try {
        await this.host.resolvePermission(payload);
      } catch {
        try { await this.host.resolvePermission({ id: event.id, decision: "cancelled" }); } catch {}
      }
    })();
    this.permissionTasks.push(task);
  }

  #resolveElicitation(event) {
    const task = (async () => {
      const result = await resolveElicitationViaUserQuestions(this.ctx, this.agent, event, this.signal);
      try {
        await this.host.resolveElicitation({
          id: event.id,
          reply: result.reply,
          decision: result.decision
        });
      } catch {
        try { await this.host.resolveElicitation({ id: event.id, decision: "cancelled" }); } catch {}
      }
    })();
    this.permissionTasks.push(task);
  }

  onEvent(event) {
    if (!event || typeof event !== "object") return;
    if (!this.parentSessionId && this.host && this.host.sessionId) {
      this.parentSessionId = String(this.host.sessionId);
    }

    if (event.type === "permission") {
      this.#resolvePermission(event);
      return;
    }
    if (event.type === "elicitation") {
      this.#resolveElicitation(event);
      return;
    }
    if (event.type === "usage") {
      if (event.usage) this.usage = event.usage;
      return;
    }
    if (event.type === "context") {
      const used = typeof event.used === "number" && Number.isFinite(event.used) && event.used >= 0
        ? Math.round(event.used)
        : undefined;
      const size = typeof event.size === "number" && Number.isFinite(event.size) && event.size > 0
        ? Math.round(event.size)
        : undefined;
      if (used !== undefined || size !== undefined) {
        this.context = {
          used: used !== undefined ? used : (this.context && this.context.used),
          size: size !== undefined ? size : (this.context && this.context.size)
        };
      }
      return;
    }
    if (event.type === "user" || event.type === "done" || event.type === "error" || event.type === "replay_complete") {
      return;
    }
    if (event.type === "thought" || event.type === "text") {
      const text = typeof event.text === "string" ? event.text : "";
      if (text !== "") this.#enqueueItem({ type: event.type, text });
      return;
    }
    if (event.type === "notice" || event.type === "compaction") {
      const text = typeof event.text === "string" ? event.text.trim() : "";
      if (text !== "") this.#enqueueItem({ type: "thought", text: `${text}\n` });
      return;
    }
    if (event.type === "plan") {
      if (event.action === "remove") return;
      const todos = normalizeTodos(event.plan && event.plan.entries);
      if (todos.length === 0) return;
      this.planSeq += 1;
      const callId = `plan:${event.planId || "default"}:${this.planSeq}`;
      const entry = {
        ...emptyToolEntry(callId),
        name: "todo_write",
        status: "completed",
        rawInput: { todos },
        plan: event.plan
      };
      const track = this.#createTrack(callId, entry);
      track.enqueued = true;
      track.settle();
      this.#enqueueItem({ type: "tool", callId });
      return;
    }
    if (event.type === "subagent") {
      const id = typeof event.id === "string" ? event.id.trim() : "";
      if (id === "") return;
      const callId = `subagent:${id}`;
      let track = this.tools.get(callId);
      const entry = track ? track.entry : { ...emptyToolEntry(callId), name: "subagent", status: "in_progress" };
      if (typeof event.title === "string" && event.title.trim() !== "") entry.title = event.title.trim();
      if (typeof event.description === "string" && event.description.trim() !== "") entry.description = event.description.trim();
      if (typeof event.error === "string" && event.error !== "") entry.error = event.error;
      if (event.status === "done" || event.status === "completed") entry.status = "completed";
      else if (event.status === "failed") entry.status = "failed";
      else if (event.status === "cancelled") entry.status = "cancelled";
      else entry.status = "in_progress";
      if (!track) {
        track = this.#createTrack(callId, entry);
        this.subagents.set(id, track);
      }
      if (!track.enqueued) {
        track.enqueued = true;
        this.#enqueueItem({ type: "tool", callId });
      }
      if (isTerminalStatus(entry.status)) track.settle();
      return;
    }
    if (event.type === "session_message") {
      const childId = event.recipientSessionId && this.subagents.has(event.recipientSessionId)
        ? event.recipientSessionId
        : (event.senderSessionId && this.subagents.has(event.senderSessionId) ? event.senderSessionId : "");
      if (childId === "") return;
      const track = this.subagents.get(childId);
      if (!track) return;
      const text = typeof event.text === "string" ? event.text : "";
      const field = event.recipientSessionId === childId ? "prompt" : "subagentSummary";
      if (event.append === true && typeof track.entry[field] === "string") track.entry[field] += text;
      else track.entry[field] = text;
      return;
    }
    if (event.type === "tool") {
      const childId = this.#childSessionId(event);
      if (childId !== "") {
        const sub = this.subagents.get(childId);
        if (sub && typeof event.title === "string" && event.title.trim() !== "") {
          sub.entry.subagentSummary = sub.entry.subagentSummary || event.title.trim();
        }
        return;
      }
      const callId = this.#toolCallKey(event);
      let track = this.tools.get(callId);
      const entry = mergeToolEntry(track ? track.entry : undefined, event);
      if (!entry.toolCallId) entry.toolCallId = callId;
      if (!track) {
        track = this.#createTrack(callId, entry);
      } else {
        track.entry = entry;
      }
      if (isTerminalStatus(entry.status)) {
        track.settle();
      }
      if (!track.enqueued && isToolReady(entry)) {
        track.enqueued = true;
        this.#enqueueItem({ type: "tool", callId });
      }
    }
  }

  #finish(err) {
    if (err !== undefined && this.endError === undefined) this.endError = err;
    // Flush any tool that was seen before settlement even if its title was generic.
    for (const track of this.tools.values()) {
      if (!track.enqueued) {
        track.enqueued = true;
        this.streamQueue.push({ type: "tool", callId: track.callId });
      }
      if (isCancelledError(this.endError, this.signal) && !isTerminalStatus(track.entry.status)) {
        track.entry.status = "cancelled";
      } else if (!isTerminalStatus(track.entry.status)) {
        track.entry.status = this.endError ? "failed" : "completed";
      }
      track.settle();
    }
    this.settled = true;
    this.#bump();
  }

  abort(reason = "cancelled") {
    if (this.signal !== undefined) {
      this.signal.removeEventListener("abort", this._onAbort);
    }
    if (this.endError === undefined) {
      this.endError = Object.assign(new Error(reason), { code: "cancelled" });
    }
    this.#finish(this.endError);
  }

  async awaitTool(callId, signal) {
    const track = this.tools.get(String(callId));
    if (!track) return { status: signal && signal.aborted ? "cancelled" : "completed" };
    if (track.settled) return track.entry;
    if (signal && signal.aborted) {
      if (!isTerminalStatus(track.entry.status)) track.entry.status = "cancelled";
      track.settle();
      return track.entry;
    }
    if (!signal) return await track.gate.promise;
    return await new Promise((resolve) => {
      const onAbort = () => {
        if (!isTerminalStatus(track.entry.status)) track.entry.status = "cancelled";
        track.settle();
        resolve(track.entry);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      track.gate.promise.then((entry) => {
        signal.removeEventListener("abort", onAbort);
        resolve(entry);
      });
    });
  }

  hasPendingOutput() {
    return this.streamQueue.length > 0;
  }

  async waitForQueue() {
    if (this.streamQueue.length > 0 || this.settled) return;
    await new Promise((resolve) => { this.wake = resolve; });
  }

  async cleanup() {
    if (this.signal !== undefined) {
      this.signal.removeEventListener("abort", this._onAbort);
    }
    if (this.permissionTasks.length > 0) {
      await Promise.allSettled(this.permissionTasks);
    }
    try { await this.promptPromise; } catch {}
    if (this.registry) this.registry.delete(this.sessionId, this);
  }
}

function* closeBlock(state, which) {
  if ((which === "thought" || which === "all") && state.thought !== undefined) {
    yield { type: "block-end", index: state.thought.index, block: { type: "reasoning", text: state.thought.text } };
    state.thought = undefined;
  }
  if ((which === "text" || which === "all") && state.text !== undefined) {
    const tail = state.text.normalizer ? state.text.normalizer.flush() : "";
    if (tail !== "") {
      state.text.text += tail;
      yield { type: "text-delta", index: state.text.index, text: tail };
    }
    yield { type: "block-end", index: state.text.index, block: { type: "text", text: state.text.text } };
    state.text = undefined;
  }
}

function* emitPlainText(state, text) {
  if (typeof text !== "string" || text === "") return;
  yield* closeBlock(state, "thought");
  if (state.text === undefined) {
    state.text = { index: state.nextIndex++, text: "", normalizer: createFileLinkNormalizer() };
    yield { type: "block-start", index: state.text.index, blockType: "text" };
  }
  const normalized = state.text.normalizer.push(text);
  if (normalized !== "") {
    state.text.text += normalized;
    yield { type: "text-delta", index: state.text.index, text: normalized };
  }
}

/** DSH frames the source messages as a JSON array after this sentence. */
const TITLE_FRAME = /\[\s*\{[\s\S]*$|\[\s*\]\s*$|^\s*\[[\s\S]*$/;

export function titleMessagesOf(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const message = list[i];
    if (message === undefined || message === null || typeof message !== "object") continue;
    if (message.role !== "user") continue;
    const text = messageText(message.content);
    const match = TITLE_FRAME.exec(text);
    if (match === null) continue;
    let decoded;
    try {
      decoded = JSON.parse(match[0]);
    } catch {
      continue;
    }
    if (!Array.isArray(decoded)) continue;
    const out = [];
    for (const item of decoded) {
      if (item === undefined || item === null || typeof item !== "object") continue;
      if (typeof item.text !== "string" || item.text.trim() === "") continue;
      const entry = { text: item.text };
      if (typeof item.seq === "number" && Number.isSafeInteger(item.seq) && item.seq >= 0) entry.seq = item.seq;
      out.push(entry);
    }
    return out;
  }
  return null;
}

const TITLE_MAX_CJK = 10;
const TITLE_MAX_WORDS = 5;
const TITLE_MAX_CHARS = 24;
const TITLE_MAX_BYTES = 80;

function titlePlainText(input) {
  return String(input)
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_#>]+/g, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function stripLeadingMentions(text) {
  let rest = String(text ?? "").trim();
  const re = /^@(?:"[^"]*"|'[^']*'|[^\s]+)\s*/;
  while (re.test(rest)) {
    const next = rest.replace(re, "").trim();
    if (next === "") break;
    rest = next;
  }
  return rest;
}

function clampTitleBytes(input) {
  const chars = Array.from(input).slice(0, TITLE_MAX_CHARS);
  let title = "";
  let used = 0;
  for (const character of chars) {
    const bytes = Buffer.byteLength(character, "utf8");
    if (used + bytes > TITLE_MAX_BYTES) break;
    title += character;
    used += bytes;
  }
  return title.trim();
}

function titleFromText(input) {
  const rawClean = titlePlainText(input);
  if (rawClean === "") return "";
  const clean = stripLeadingMentions(rawClean) || rawClean;
  const leading = /^[^\s\u3400-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]+/.exec(clean);
  if (leading !== null && leading[0].length <= 24) {
    const prefix = leading[0].trimEnd();
    const rest = clean.slice(leading[0].length);
    const suffix = /^[\u3400-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]+/.exec(rest);
    const tail = suffix === null
      ? rest.split(" ").filter(Boolean).slice(0, TITLE_MAX_WORDS - 1).join(" ")
      : Array.from(suffix[0]).slice(0, TITLE_MAX_CJK - 2).join("");
    return clampTitleBytes([prefix, tail].filter(Boolean).join(" "));
  }
  const out = /[\u3400-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/.test(clean)
    ? Array.from(clean).slice(0, TITLE_MAX_CJK).join("")
    : clean.split(" ").filter(Boolean).slice(0, TITLE_MAX_WORDS).join(" ");
  return clampTitleBytes(out);
}

export function titleFromTitleRequest(options) {
  const decoded = titleMessagesOf(options && options.messages);
  const candidates = decoded === null
    ? [userPromptOf(options && options.messages)]
    : decoded.map((item) => item.text);
  for (let i = candidates.length - 1; i >= 0; i--) {
    const title = titleFromText(candidates[i]);
    if (title !== "") return title;
  }
  return "";
}

async function* emitTitle(options, label = "CodeBuddy") {
  const who = typeof label === "string" && label.trim() !== "" ? label.trim() : "CodeBuddy";
  const title = titleFromTitleRequest(options) || who;
  yield { type: "block-start", index: 0, blockType: "text" };
  yield { type: "text-delta", index: 0, text: title };
  yield { type: "block-end", index: 0, block: { type: "text", text: title } };
  yield finishStop();
}

/**
 * Drive one DSH model step through ACP and yield official StreamChunks.
 *
 * When an ACP turn invokes tools, `streamTurn` emits official `tool-call`
 * blocks and closes the step with `finish: { kind: "tool-calls" }`. The DSH
 * agent loop then invokes `AcpToolExecutor` (logging official `tool/call` and
 * `tool/result`) and immediately calls `streamTurn` again to resume the exact
 * same in-flight ACP turn for the next step.
 */
export async function* streamTurn(options, deps = {}) {
  const signal = options && options.signal;
  const ctx = deps.ctx;
  const agent = agentOf(ctx, options);
  const registry = deps.turnRegistry || DEFAULT_REGISTRY;
  const sessionId = agent && agent.id !== undefined
    ? String(agent.id)
    : String(options && options.sessionId ? options.sessionId : "default");

  if (signal !== undefined && signal.aborted) {
    const stale = registry.get(sessionId);
    if (stale) {
      stale.abort("cancelled");
      await stale.cleanup();
    }
    yield finishAborted();
    return;
  }
  const label = displayNameOf(agent, options);
  const agentId = agentIdOf(agent, options);

  const purpose = options && options.purpose !== undefined && options.purpose !== null ? String(options.purpose) : "";
  if (purpose !== "") {
    if (purpose !== "session-title") {
      yield finishError(label + " cannot serve the " + purpose + " request", "UNSUPPORTED");
      return;
    }
    yield* emitTitle(options, label);
    return;
  }

  let turn = registry.get(sessionId);
  // Reuse an in-flight turn only if it belongs to the same turn lifetime (same signal).
  if (turn !== undefined && turn.signal !== signal) {
    turn.abort("superseded");
    await turn.cleanup();
    turn = undefined;
  }

  if (turn === undefined) {
    const interrupted = typeof registry.consumeInterrupted === "function"
      ? registry.consumeInterrupted(sessionId, signal)
      : undefined;
    if (interrupted !== undefined) {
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
    if (director === undefined || typeof director.hostFor !== "function") {
      yield finishError(label + " adapter is not initialized", "PROVIDER");
      return;
    }

    let prompt;
    try {
      prompt = await acpPromptFromContent(content, {
        attachments: serviceOf(ctx, "attachments"),
        signal
      });
    } catch (err) {
      const message = err instanceof ImagePromptError ? err.message : IMAGE_READ_ERROR;
      yield finishError(message, "INVALID_ARGS");
      return;
    }
    if (!acpPromptHasContent(prompt)) {
      yield finishError(noPromptMessage(label), "INVALID_ARGS");
      return;
    }

    const host = director.hostFor(sessionId, agentId);
    const model = selectedModelId(options);
    const reasoningEffort = selectedReasoningEffort(options);
    const mode = typeof director.modeFor === "function" ? director.modeFor(sessionId, agentId) : "";
    turn = new AcpTurnHandle({
      host,
      sessionId,
      agent,
      ctx,
      label,
      signal,
      registry,
      prompt,
      cwd,
      model,
      reasoningEffort,
      mode
    });
    registry.set(sessionId, turn);
  }

  const state = { nextIndex: 0, text: undefined, thought: undefined };
  let emittedToolCalls = 0;

  while (true) {
    if (turn.streamQueue.length === 0) {
      // Hand off to AcpToolExecutor as soon as we have emitted tool calls and
      // the current synchronous burst pauses, so live tool cards appear immediately.
      if (emittedToolCalls > 0) {
        yield* closeBlock(state, "all");
        // prompt() records usage and then settles in a microtask. Drain that
        // before deciding, so a prompt that ended on this tool keeps its
        // sample here instead of on a following empty step.
        if (turn.streamQueue.length === 0 && turn.usage && !turn.settled) {
          await Promise.resolve();
        }
        yield* emitHandoffUsage(turn);
        yield finishToolCalls();
        return;
      }
      if (turn.settled) break;
      await turn.waitForQueue();
      continue;
    }

    const next = turn.streamQueue[0];
    // Text or thought arriving after tool calls belongs to the next step so
    // official TurnProcessNodeView folds the tool step and keeps final text clean.
    if (emittedToolCalls > 0 && next.type !== "tool") {
      yield* closeBlock(state, "all");
      yield* emitHandoffUsage(turn);
      yield finishToolCalls();
      return;
    }

    turn.streamQueue.shift();

    if (next.type === "thought") {
      yield* closeBlock(state, "text");
      if (state.thought === undefined) {
        state.thought = { index: state.nextIndex++, text: "" };
        yield { type: "block-start", index: state.thought.index, blockType: "reasoning" };
      }
      state.thought.text += next.text;
      yield { type: "reasoning-delta", index: state.thought.index, text: next.text };
      continue;
    }

    if (next.type === "text") {
      yield* emitPlainText(state, next.text);
      continue;
    }

    if (next.type === "tool") {
      const track = turn.tools.get(next.callId);
      if (!track || track.emitted) continue;
      yield* closeBlock(state, "all");
      const mapped = mapToolCall(track.entry);
      const index = state.nextIndex++;
      track.emitted = true;
      emittedToolCalls += 1;
      yield { type: "block-start", index, blockType: "tool-call" };
      yield { type: "tool-call-delta", index, id: mapped.id, name: mapped.name, argumentsDelta: mapped.arguments };
      yield { type: "block-end", index, block: { type: "tool-call", id: mapped.id, name: mapped.name, arguments: mapped.arguments } };
    }
  }

  // Final step: ACP turn has settled and queue is drained.
  await turn.cleanup();

  if (turn.endError instanceof SessionLoadError) {
    yield* emitPlainText(state, turn.endError.userMessage("zh"));
  }
  yield* closeBlock(state, "all");

  if (!turn.usageEmitted) {
    const usage = usageToYield(turn);
    if (usage) {
      turn.usageEmitted = true;
      yield { type: "usage", usage };
    }
  }
  if (isCancelledError(turn.endError, signal)) {
    yield finishAborted(redact((turn.endError && turn.endError.message) || "cancelled"));
    return;
  }
  if (turn.endError instanceof SessionLoadError) {
    yield finishError(turn.endError.userMessage("zh"), "PROVIDER");
    return;
  }
  if (turn.endError) {
    yield finishError(errorMessage(turn.endError, turn.host.command, turn.host.loginName || label), errorCode(turn.endError));
    return;
  }
  yield finishStop();
}

export { PROVIDER };
