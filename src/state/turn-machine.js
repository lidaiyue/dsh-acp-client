/**
 * Pure event-driven TurnMachine (T3 Runtime -> Zed Upsert -> DSH StreamChunk).
 *
 * Design highlights:
 * - ZERO magic subagent timers (`SUBAGENT_LABEL_WAIT_MS`, `MIRROR_SETTLE_QUIET_MS` removed).
 * - ZERO fake `background` receipts or duplicate `"子智能体 xxx 已完成"` text injections.
 * - Strict owner routing via SubagentRouter: root events drive DSH's main timeline;
 *   child events stream directly into the child's mirrored DSH Session in real time.
 * - Multi-turn child session reuse: child `state_update` idle closes the child's current
 *   turn cleanly without permanently locking it; a subsequent `session_message` or tool
 *   call re-opens the next turn seamlessly.
 */

import { serviceOf, trimmed } from "../util.js";
import {
  isCancelledError,
  kindOfOptionId,
  pickAllowOptionId,
  pickRejectOptionId,
  decisionNameForKind,
  answerFromQuestions,
  questionKey,
  elicitationToUserQuestions,
  elicitationValuesFromAnswers
} from "../protocol/permission.js";
import { WorkspaceError, explainAgentError } from "../protocol/runtime.js";
import { explainUnknownModelError, isUnknownModelError } from "../dsh/models.js";
import { SessionLoadError } from "../protocol/session-store.js";
import { ToolCallStore, isToolReady } from "./tool-store.js";
import { SubagentRouter } from "./subagent-router.js";
import {
  applyIncrementalTodo,
  createTaskBoard,
  detectOfficialName,
  extractOutputText,
  extractTodosFromCall,
  isIncrementalTodoTool,
  isOfficialSubagentTool,
  isTerminalStatus,
  isWeakSubagentEntry,
  mapToolCall,
  mapToolResult,
  normalizeTodos,
  subagentActivationName,
  subagentDescription,
  subagentPrompt
} from "../dsh/tool-mapper.js";
import { startMirroredSubagent } from "../dsh/subagent-mirror.js";
import { normalizeMappedCallForAgent } from "../dsh/tool-executor.js";
import { recordQuestionReply } from "../dsh/question-reply.js";
import { attachBackgroundJobs, ensureAcpJobController } from "../dsh/background-jobs.js";
import { createFileLinkNormalizer } from "../dsh/file-links.js";
import { combineUsage, estimateOutputTokens, scaleUsageOutput, usageWithOccupancy } from "../dsh/usage.js";
import {
  CONTINUATION_RETRY_PROMPT,
  MAX_NOTICE_CHARS,
  NO_WORKSPACE_MESSAGE,
  isHarnessSnapshot,
  isRetryableUpstreamNotice,
  startsWithNoticeStart,
  upstreamFailureFromError,
  upstreamFailureMessage,
  upstreamFailureNotice
} from "../dsh/prompt.js";
import { redact } from "../util.js";

const TAIL_TEXT_CAP = MAX_NOTICE_CHARS * 2;
const MAX_PROMPT_ATTEMPTS = 1;
const DEFAULT_RETRY_BACKOFF_MS = 800;
const MAX_LEADING_WHITESPACE_HOLD = 64;
/** Tiny micro-batching window only for concurrent sibling root tool calls. */
const SIBLING_TOOL_COALESCE_MS = 30;
/** Conditional guard ONLY for split-frame weak-titled subagent tool calls (0ms when title/input is rich). */
const WEAK_SUBAGENT_GUARD_MS = 150;
/** Idle fallback for streaming tool-call arguments (e.g. CodeBuddy partial JSON); resets on every update. */
const STREAMING_ARGS_GUARD_MS = 2_500;
/** Conservative prefill TTFT allowance used when estimating hidden decode time on buffered/thinking steps. */
const PREFILL_TTFT_ESTIMATE_MS = 1_500;
/** Brief grace on CodeBuddy handoffs so debounced Step-1 usage can land before tool execution begins. */
export const CODEBUDDY_STEP1_USAGE_GRACE_MS = 300;
export const FULL_ACCESS_PRESET = "danger-full-access";

function usageSignature(usage) {
  if (!usage || typeof usage !== "object") return "";
  const keys = ["inputTokens", "outputTokens", "totalTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"];
  const parts = [];
  for (const k of keys) {
    const v = usage[k];
    if (typeof v === "number" && Number.isFinite(v)) parts.push(`${k}:${v}`);
  }
  return parts.length > 0 ? parts.join(",") : "";
}

export function failureOf(message, code = "PROVIDER") {
  return { message: String(message), code: String(code) };
}
export function finishStop() {
  return { type: "finish", reason: { kind: "stop" } };
}
export function finishToolCalls() {
  return { type: "finish", reason: { kind: "tool-calls" } };
}
export function finishError(message, code = "PROVIDER") {
  return { type: "finish", reason: { kind: "error", failure: failureOf(message, code) } };
}
export function finishAborted(message = "cancelled", code = "ABORTED") {
  return { type: "finish", reason: { kind: "aborted", failure: failureOf(message, code) } };
}

export function hasPendingHumanSteer(agent) {
  const list = agent && agent.inbox && Array.isArray(agent.inbox.nextStep) ? agent.inbox.nextStep : [];
  return list.some((m) => m && typeof m === "object" && m.role === "user" && !isHarnessSnapshot(m));
}

function isFullAccessSession(ctx, agent) {
  const session = agent && typeof agent === "object" ? agent.session : undefined;
  if (!session) return false;
  const presets = serviceOf(ctx, "permissionPresets");
  if (presets && typeof presets.current === "function") {
    try { return presets.current(session) === FULL_ACCESS_PRESET; } catch { return false; }
  }
  return false;
}

function allowDecision(options, fallback = "allow-once") {
  const id = pickAllowOptionId(options);
  return id === undefined ? fallback : (decisionNameForKind(kindOfOptionId(options, id)) || fallback);
}

function rejectDecision(options, fallback = "reject") {
  const id = pickRejectOptionId(options);
  return id === undefined ? fallback : (decisionNameForKind(kindOfOptionId(options, id)) || fallback);
}

function toUserQuestionItems(questions) {
  return questions.map((q, index) => {
    const item = { id: questionKey(q, index), question: q.question };
    if (trimmed(q.header) !== "") item.header = trimmed(q.header);
    if (q.multiSelect === true) item.multiSelect = true;
    if (Array.isArray(q.options) && q.options.length > 0) {
      item.options = q.options.map((opt) => ({
        label: opt.label,
        ...(trimmed(opt.description) !== "" ? { description: trimmed(opt.description) } : {})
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
    const vals = Array.isArray(item.selected)
      ? item.selected.map((v) => String(v).trim()).filter(Boolean)
      : [];
    if (trimmed(item.custom) !== "") vals.push(trimmed(item.custom));
    if (vals.length > 0) map[item.id] = vals;
  }
  return map;
}

export async function decisionFromApproval(ctx, agent, event, signal, toolName, subagentLabel = "") {
  const options = event && Array.isArray(event.options) ? event.options : [];
  if (signal && signal.aborted) return "cancelled";
  if (!agent) return rejectDecision(options);

  if (event && Array.isArray(event.questions) && event.questions.length > 0) {
    const userQuestions = serviceOf(ctx, "userQuestions");
    if (!userQuestions || typeof userQuestions.ask !== "function") return "cancelled";
    try {
      const answer = await userQuestions.ask({
        agent,
        questions: toUserQuestionItems(event.questions),
        signal
      });
      recordQuestionReply(agent, {
        callId: event.toolCallId || event.id,
        questions: event.questions.map((q, index) => ({
          id: questionKey(q, index),
          question: q.question,
          header: q.header
        })),
        answers: answer && answer.answers
      });
      return answerFromQuestions(event, answersMapFromUserQuestions(answer));
    } catch {
      return "cancelled";
    }
  }

  if (isFullAccessSession(ctx, agent)) return allowDecision(options);

  const approval = serviceOf(ctx, "approval");
  if (!approval || typeof approval.request !== "function") return rejectDecision(options);

  const reasonParts = [];
  if (trimmed(subagentLabel) !== "") reasonParts.push(`[Subagent: ${trimmed(subagentLabel)}]`);
  if (trimmed(event && event.title) !== "") reasonParts.push(trimmed(event.title));
  if (trimmed(event && event.description) !== "") reasonParts.push(trimmed(event.description));

  const req = {
    agent,
    toolName: trimmed(toolName) || trimmed(event && event.title) || "tool",
    ...(event && event.toolCallId ? { callId: String(event.toolCallId) } : {}),
    ...(reasonParts.length > 0 ? { reason: reasonParts.join(" — ") } : {}),
    ...(signal !== undefined ? { signal } : {})
  };
  try {
    const outcome = await approval.request(req);
    if (outcome === "allowed-once") return allowDecision(options, "allow-once");
    if (outcome === "cancelled") return "cancelled";
    return rejectDecision(options, "reject");
  } catch (err) {
    if (isCancelledError(err, signal)) return "cancelled";
    return rejectDecision(options, "reject");
  }
}

export async function resolveElicitationViaUserQuestions(ctx, agent, event, signal) {
  if (signal && signal.aborted) return { decision: "cancelled" };
  const userQuestions = serviceOf(ctx, "userQuestions");
  const form = event && event.form;
  const questions = elicitationToUserQuestions(form);
  if (!agent || !userQuestions || typeof userQuestions.ask !== "function" || questions.length === 0) {
    return { decision: "cancelled" };
  }
  try {
    const answer = await userQuestions.ask({ agent, questions, signal });
    recordQuestionReply(agent, {
      callId: event.id,
      questions,
      answers: answer && answer.answers
    });
    const values = elicitationValuesFromAnswers(form, answer);
    return { reply: JSON.stringify(values) };
  } catch {
    return { decision: "cancelled" };
  }
}

export function errorMessageOf(err, command, loginName) {
  if (err instanceof WorkspaceError) {
    if (err.code === "cwd-required" || err.code === "cwd-missing" || err.code === "cwd-not-absolute" || err.code === "cwd-not-directory") {
      return NO_WORKSPACE_MESSAGE;
    }
    return redact(err.message);
  }
  return explainAgentError(err, command, loginName);
}

export function errorCodeOf(err) {
  if (err instanceof WorkspaceError) return "INVALID_ARGS";
  const text = err && err.message ? String(err.message) : String(err ?? "");
  if (/auth|login|unauthoriz|未登录/i.test(text)) return "AUTH";
  if (err && err.code === "ENOENT") return "AUTH";
  return "PROVIDER";
}

export class TurnMachine {
  constructor({ host, sessionId, agent, ctx, label, signal, registry, subagentRouter, weakSubagentGuardMs, streamingArgsGuardMs, stepUsageGraceMs, retryBackoffMs, maxPromptAttempts, prompt, promptKey, cwd, model, reasoningEffort, contextWindow, modelCatalog }) {
    this.host = host;
    this.sessionId = sessionId;
    this.agent = agent;
    this.ctx = ctx;
    this.label = label;
    this.signal = signal;
    this.turnAbort = new AbortController();
    this.turnSignal = this.turnAbort.signal;
    this.promptKey = typeof promptKey === "string" ? promptKey : "";
    this.registry = registry;
    this.rootAcpSessionId = host && host.sessionId ? String(host.sessionId) : "";

    this.streamQueue = [];
    this.rootTools = new ToolCallStore();
    this.planSeq = 0;
    this.lastTodoSnapshot = "";
    this.permissionTasks = [];
    this.pendingInteractions = new Map();
    this.weakSubagentTimers = new Map();
    this.weakSubagentGuardMs = Number.isFinite(weakSubagentGuardMs)
      ? Math.max(0, Number(weakSubagentGuardMs))
      : WEAK_SUBAGENT_GUARD_MS;
    this.streamingArgsGuardMs = Number.isFinite(streamingArgsGuardMs)
      ? Math.max(0, Number(streamingArgsGuardMs))
      : STREAMING_ARGS_GUARD_MS;
    this.terminalOutputs = new Map();

    const mirrorFactory = (info) => this.#createChildMirror(info);
    if (subagentRouter) {
      this.subagentRouter = subagentRouter;
      this.ownsSubagentRouter = false;
      this.subagentRouter.setMirrorFactory(mirrorFactory);
      if (this.rootAcpSessionId) this.subagentRouter.setRootSessionId(this.rootAcpSessionId);
    } else {
      this.subagentRouter = new SubagentRouter({
        createMirror: mirrorFactory,
        rootSessionId: this.rootAcpSessionId
      });
      this.ownsSubagentRouter = true;
    }
    if (!this.subagentRouter.rootTaskBoard) {
      this.subagentRouter.rootTaskBoard = createTaskBoard();
    } else if (
      this.subagentRouter.rootTaskBoard.items.size > 0
      && [...this.subagentRouter.rootTaskBoard.items.values()].every((t) => t.status === "completed")
    ) {
      this.subagentRouter.rootTaskBoard.items.clear();
      this.subagentRouter.rootTaskBoard.nextId = 1;
    }
    this.rootTaskBoard = this.subagentRouter.rootTaskBoard;

    this.tailText = "";
    this.heldText = "";
    this.hasEmittedText = false;
    this.attempts = 0;
    this.maxPromptAttempts = Number.isFinite(maxPromptAttempts)
      ? Math.max(1, Math.floor(Number(maxPromptAttempts)))
      : MAX_PROMPT_ATTEMPTS;
    this.retryBackoffMs = Number.isFinite(retryBackoffMs)
      ? Math.max(0, Number(retryBackoffMs))
      : DEFAULT_RETRY_BACKOFF_MS;
    this._retryTimer = undefined;
    this.upstreamNotice = undefined;

    this.settled = false;
    this.steerPreempted = false;
    this.endError = undefined;
    this.usage = undefined;
    this.usageSingleRequest = false;
    this.context = undefined;
    this.stepUsages = [];
    this.stepUsagesEmitted = 0;
    this.recentStepUsageSignatures = [];
    this.unbilledDecodeMs = 0;
    this.turnPromptSentAt = undefined;
    this.seedAttempted = false;
    this.usageEmitted = false;
    this.wake = undefined;
    this._stepUsageWakes = [];
    this.stepUsageGraceMs = Number.isFinite(stepUsageGraceMs)
      ? Math.max(0, Number(stepUsageGraceMs))
      : (host && host.agentId === "codebuddy" ? CODEBUDDY_STEP1_USAGE_GRACE_MS : 0);
    this.liveMetrics = {
      agentId: trimmed(host && host.agentId),
      model: trimmed(model),
      startedAt: Date.now(),
      firstTokenAt: undefined,
      lastTokenAt: undefined,
      stepFirstTokenAt: undefined,
      stepLastTokenAt: undefined,
      priorDecodeMs: 0,
      outputTokensEst: 0,
      steps: 0,
      contextWindow: typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0
        ? Math.round(contextWindow)
        : undefined
    };

    this.modelCatalog = modelCatalog && typeof modelCatalog === "object" ? modelCatalog : undefined;
    this.promptInput = prompt;
    this.promptCwd = cwd;
    this.promptHooks = {
      onEvent: (event) => this.onEvent(event),
      signal: this.turnSignal,
      model,
      reasoningEffort
    };

    const ownerId = agent && agent.id !== undefined && agent.id !== null
      ? String(agent.id)
      : String(sessionId || "");
    ensureAcpJobController(agent);
    this.backgroundJobs = attachBackgroundJobs(host, {
      jobs: serviceOf(agent && agent.ctx, "jobs") || serviceOf(ctx, "jobs"),
      owner: ownerId,
      logger: (ctx && ctx.logger) || (agent && agent.ctx && agent.ctx.logger)
    });

    this._onAbort = () => this.abort("cancelled");
    if (signal !== undefined) {
      if (signal.aborted) {
        this._onAbort();
        return;
      }
      signal.addEventListener("abort", this._onAbort, { once: true });
    }
    this.#startPrompt();
  }

  #createChildMirror({ name, label, prompt, cwd, acpSessionId }) {
    const agent = this.agent;
    const agentCtx = agent && agent.ctx;
    const sessions = serviceOf(this.ctx, "sessions") || serviceOf(agentCtx, "sessions");
    const sessionData = serviceOf(this.ctx, "sessionData") || serviceOf(agentCtx, "sessionData");
    const sessionPersistence = serviceOf(this.ctx, "sessionPersistence") || serviceOf(agentCtx, "sessionPersistence");
    const logger = serviceOf(this.ctx, "logger") || serviceOf(agentCtx, "logger");
    const parentSession = agent && agent.session;
    const resolvedCwd = trimmed(cwd) || (parentSession && parentSession.header && parentSession.header.cwd) || this.promptCwd || "";
    return startMirroredSubagent({
      sessions,
      sessionData,
      sessionPersistence,
      logger,
      parentSession,
      parentAgent: agent,
      cwd: resolvedCwd,
      name,
      label,
      agentLabel: this.label,
      prompt,
      acpSessionId
    });
  }

  #startPrompt(input = this.promptInput) {
    this.attempts += 1;
    this.promptPromise = this.host.prompt(input, this.promptCwd, this.promptHooks).then(
      (res) => {
        const stop = trimmed(res && res.stopReason).toLowerCase();
        if ((stop === "cancelled" || stop === "canceled") && !(this.turnSignal.aborted || (this.signal && this.signal.aborted))) {
          const who = trimmed(this.label) || "ACP";
          this.#finish(Object.assign(new Error(`${who} 已中止本轮回复`), { code: "cancelled" }));
          return;
        }
        this.#finish(undefined);
      },
      (err) => this.#finish(err)
    );
  }

  #clearRetryTimer() {
    if (this._retryTimer !== undefined) {
      clearTimeout(this._retryTimer);
      this._retryTimer = undefined;
    }
  }

  #bump() {
    if (this.wake !== undefined) {
      const fn = this.wake;
      this.wake = undefined;
      fn();
    }
  }

  #enqueueItem(item) {
    this.streamQueue.push(item);
    this.#bump();
    this.#wakeStepUsage();
  }

  #noteTailText(text) {
    this.tailText += text;
    if (this.tailText.length > TAIL_TEXT_CAP) {
      this.tailText = this.tailText.slice(-TAIL_TEXT_CAP);
    }
  }

  #holdMaybeNotice(text) {
    if (this.heldText !== "") {
      if (/^\s+$/.test(this.heldText)) {
        if (/^\s+$/.test(text) && this.heldText.length + text.length <= MAX_LEADING_WHITESPACE_HOLD) {
          this.heldText += text;
          return true;
        }
        if (startsWithNoticeStart(text) && this.heldText.length + text.length <= MAX_NOTICE_CHARS) {
          this.heldText += text;
          return true;
        }
        this.#releaseHeldText();
        return false;
      }
      if (this.heldText.length + text.length > MAX_NOTICE_CHARS) {
        this.#releaseHeldText();
        return false;
      }
      this.heldText += text;
      return true;
    }
    if (/^\s+$/.test(text) && this.tailText.trim() === "" && text.length <= MAX_LEADING_WHITESPACE_HOLD) {
      this.heldText = text;
      return true;
    }
    if (!startsWithNoticeStart(text)) return false;
    this.heldText = text;
    return true;
  }

  #releaseHeldText() {
    if (this.heldText === "") return;
    const text = this.heldText;
    this.heldText = "";
    this.hasEmittedText = true;
    this.#enqueueItem({ type: "text", text });
  }

  #extractUpstreamNotice(err) {
    if (this.heldText !== "") {
      const heldNotice = upstreamFailureNotice(this.heldText);
      if (heldNotice !== undefined) {
        this.heldText = "";
        return heldNotice;
      }
      this.#releaseHeldText();
    }
    if (err === undefined && this.tailText !== "") {
      const tailNotice = upstreamFailureNotice(this.tailText);
      if (tailNotice !== undefined) return tailNotice;
    }
    if (
      err !== undefined
      && !(err instanceof WorkspaceError)
      && !(err instanceof SessionLoadError)
      && err.code !== "exited"
      && !isCancelledError(err, this.turnSignal)
    ) {
      return upstreamFailureFromError(err);
    }
    return undefined;
  }

  #scheduleUpstreamRetry(notice) {
    if (!isRetryableUpstreamNotice(notice)) return false;
    if (this.attempts >= this.maxPromptAttempts) return false;
    if (this.turnSignal.aborted || (this.signal && this.signal.aborted)) return false;
    if (this.host && this.host.exited === true) return false;

    const shouldContinue = this.rootTools.size > 0 || this.hasEmittedText;
    if (this.rootTools.size > 0) {
      this.rootTools.finalizeAll({ cancelled: false, failed: true });
    }
    this.heldText = "";
    this.tailText = "";

    const detail = [notice.status, notice.reason].filter(Boolean).join(" ");
    const retryIndex = this.attempts;
    const maxRetries = Math.max(1, this.maxPromptAttempts - 1);
    const action = shouldContinue ? "正在自动续接重试" : "正在自动重试";
    this.#enqueueItem({
      type: "thought",
      text: `上游请求失败（${detail}），${action}（${retryIndex}/${maxRetries}）…\n`
    });

    const nextPrompt = shouldContinue ? CONTINUATION_RETRY_PROMPT : this.promptInput;
    const delayMs = this.retryBackoffMs > 0 ? this.retryBackoffMs * this.attempts : 0;
    if (delayMs === 0) {
      this.#startPrompt(nextPrompt);
      return true;
    }
    this.#clearRetryTimer();
    this._retryTimer = setTimeout(() => {
      this._retryTimer = undefined;
      if (this.settled || this.turnSignal.aborted || (this.signal && this.signal.aborted)) return;
      this.#startPrompt(nextPrompt);
    }, delayMs);
    if (typeof this._retryTimer.unref === "function") this._retryTimer.unref();
    return true;
  }

  #clearWeakSubagentTimer(callId) {
    const timer = this.weakSubagentTimers.get(callId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.weakSubagentTimers.delete(callId);
    }
  }

  #clearAllWeakSubagentTimers() {
    for (const timer of this.weakSubagentTimers.values()) clearTimeout(timer);
    this.weakSubagentTimers.clear();
  }

  #scheduleWeakSubagentEnqueue(track, { reset = false, delayMs = this.weakSubagentGuardMs } = {}) {
    if (!track || track.enqueued) return;
    if (delayMs <= 0) {
      track.streamingArgs = false;
      this.#enqueueRootTool(track);
      return;
    }
    if (reset) this.#clearWeakSubagentTimer(track.callId);
    if (this.weakSubagentTimers.has(track.callId)) return;
    const timer = setTimeout(() => {
      this.weakSubagentTimers.delete(track.callId);
      if (!track.enqueued && !this.settled) {
        track.streamingArgs = false;
        const node = this.subagentRouter.getByToolCallId(track.callId);
        if (node) {
          this.subagentRouter.ensureMirror(node);
          this.#attachNodeToTrack(track, node);
        }
        this.#enqueueRootTool(track);
      }
    }, delayMs);
    if (typeof timer.unref === "function") timer.unref();
    this.weakSubagentTimers.set(track.callId, timer);
  }

  #enqueueRootTool(track) {
    if (!track || track.enqueued) return;
    this.#clearWeakSubagentTimer(track.callId);
    const node = this.subagentRouter.getByToolCallId(track.callId);
    if (node) {
      this.subagentRouter.ensureMirror(node);
      this.#attachNodeToTrack(track, node);
    }
    if (detectOfficialName(track.entry) === "todo_write") {
      const todos = extractTodosFromCall(track.entry);
      if (todos !== undefined) {
        this.lastTodoSnapshot = todos.length > 0 ? JSON.stringify(todos) : "";
      }
    }
    track.enqueued = true;
    this.#releaseHeldText();
    this.tailText = "";
    this.#enqueueItem({ type: "tool", callId: track.callId });
  }

  #applyTerminalToStore(store, terminalId, output) {
    if (!store || !terminalId || !output) return;
    for (const track of store.values()) {
      const items = track && track.entry && Array.isArray(track.entry.content) ? track.entry.content : null;
      if (!items) continue;
      for (const item of items) {
        if (item && typeof item === "object" && item.type === "terminal" && trimmed(item.terminalId) === terminalId) {
          item.output = output;
        }
      }
    }
  }

  #enrichTerminalContent(entry, sessionId) {
    if (!entry || !Array.isArray(entry.content)) return;
    const sid = trimmed(sessionId) || this.rootAcpSessionId;
    for (const item of entry.content) {
      if (!item || typeof item !== "object" || item.type !== "terminal") continue;
      const tid = trimmed(item.terminalId);
      if (tid === "") continue;
      const cached = this.terminalOutputs.get(`${sid}::${tid}`)
        || this.terminalOutputs.get(`${this.rootAcpSessionId}::${tid}`)
        || (this.host && typeof this.host.terminalOutputOf === "function" ? this.host.terminalOutputOf(sid, tid) : "");
      if (cached !== "") item.output = cached;
    }
  }

  #createInteractionController(id) {
    const key = String(id ?? "");
    const controller = new AbortController();
    const state = { controller, closedExternally: false };
    const onTurnAbort = () => {
      const reason = this.turnSignal.reason !== undefined
        ? this.turnSignal.reason
        : (this.signal && this.signal.reason !== undefined ? this.signal.reason : "cancelled");
      try { controller.abort(reason); } catch {}
    };
    if (this.turnSignal.aborted) onTurnAbort();
    else this.turnSignal.addEventListener("abort", onTurnAbort, { once: true });
    if (key !== "") this.pendingInteractions.set(key, state);
    const dispose = () => {
      this.turnSignal.removeEventListener("abort", onTurnAbort);
      if (key !== "" && this.pendingInteractions.get(key) === state) this.pendingInteractions.delete(key);
    };
    return { state, signal: controller.signal, dispose };
  }

  #closeInteraction(id, reason = "cancelled") {
    const key = String(id ?? "");
    const state = this.pendingInteractions.get(key);
    if (!state) return;
    this.pendingInteractions.delete(key);
    state.closedExternally = true;
    try { state.controller.abort(reason); } catch {}
  }

  #closeAllInteractions(reason = "cancelled") {
    for (const [key, state] of [...this.pendingInteractions.entries()]) {
      this.pendingInteractions.delete(key);
      state.closedExternally = true;
      try { state.controller.abort(reason); } catch {}
    }
  }

  #resolvePermission(event) {
    const owner = this.subagentRouter.resolveOwner(event, this.rootAcpSessionId);
    const toolStore = owner.kind === "child" ? owner.node.tools : this.rootTools;
    const track = event && event.toolCallId ? toolStore.get(String(event.toolCallId)) : undefined;
    const mappedName = track && track.entry ? mapToolCall(track.entry).name : undefined;
    const subLabel = owner.kind === "child"
      ? (owner.node.label || owner.node.name)
      : this.subagentRouter.labelForSession(event && event.sessionId, this.rootAcpSessionId);

    const { state, signal, dispose } = this.#createInteractionController(event && event.id);
    const task = (async () => {
      try {
        let result = signal.aborted
          ? "cancelled"
          : await decisionFromApproval(this.ctx, this.agent, event, signal, mappedName, subLabel);
        if (state.closedExternally) return;
        if (result && typeof result === "object" && result.answers && typeof result.answers === "object") {
          const built = answerFromQuestions(event, result.answers);
          if (built && built.optionId) result = { ...built, answers: built.answers || result.answers };
        }
        const payload = result && typeof result === "object"
          ? {
              id: event.id,
              ...(trimmed(result.optionId) !== "" ? { optionId: trimmed(result.optionId) } : {}),
              ...(trimmed(result.decision) !== "" ? { decision: trimmed(result.decision) } : {}),
              ...(result.answers && typeof result.answers === "object" ? { answers: result.answers } : {}),
              ...(typeof result.reply === "string" ? { reply: result.reply } : {})
            }
          : { id: event.id, decision: result };
        try {
          await this.host.resolvePermission(payload);
        } catch {
          try { await this.host.resolvePermission({ id: event.id, decision: "cancelled" }); } catch {}
        }
      } finally {
        dispose();
      }
    })();
    this.permissionTasks.push(task);
  }

  #resolveElicitation(event) {
    const { state, signal, dispose } = this.#createInteractionController(event && event.id);
    const task = (async () => {
      try {
        const result = await resolveElicitationViaUserQuestions(this.ctx, this.agent, event, signal);
        if (state.closedExternally) return;
        try {
          await this.host.resolveElicitation({
            id: event.id,
            reply: result.reply,
            decision: result.decision
          });
        } catch {
          try { await this.host.resolveElicitation({ id: event.id, decision: "cancelled" }); } catch {}
        }
      } finally {
        dispose();
      }
    })();
    this.permissionTasks.push(task);
  }

  onEvent(event) {
    if (!event || typeof event !== "object") return;
    if (!this.rootAcpSessionId && this.host && this.host.sessionId) {
      this.rootAcpSessionId = String(this.host.sessionId);
      this.subagentRouter.setRootSessionId(this.rootAcpSessionId);
    }

    if (event.type === "interaction_closed") { this.#closeInteraction(event.id, event.reason); return; }
    if (event.type === "permission") { this.#resolvePermission(event); return; }
    if (event.type === "elicitation") { this.#resolveElicitation(event); return; }
    if (event.type === "terminal") {
      const sid = trimmed(event.sessionId) || this.rootAcpSessionId;
      const tid = trimmed(event.terminalId);
      const output = typeof event.output === "string" ? event.output : "";
      if (tid !== "" && output !== "") {
        this.terminalOutputs.set(`${sid}::${tid}`, output);
        const owner = this.subagentRouter.resolveOwner(event, this.rootAcpSessionId);
        this.#applyTerminalToStore(owner.kind === "child" ? owner.node.tools : this.rootTools, tid, output);
      }
      return;
    }
    if (event.type === "usage") {
      if (event.usage) {
        this.usage = event.usage;
        this.usageSingleRequest = event.singleRequest === true;
      }
      return;
    }
    if (event.type === "step_usage") {
      if (event.usage) {
        const sig = usageSignature(event.usage);
        const duplicate = sig !== "" && (
          this.recentStepUsageSignatures.includes(sig)
          || this.stepUsages.some((sample) => usageSignature(sample) === sig)
        );
        if (!duplicate) {
          this.stepUsages.push(event.usage);
          this.#wakeStepUsage();
        }
      }
      return;
    }
    if (event.type === "context") {
      const used = typeof event.used === "number" && Number.isFinite(event.used) && event.used >= 0 ? Math.round(event.used) : undefined;
      const size = typeof event.size === "number" && Number.isFinite(event.size) && event.size > 0 ? Math.round(event.size) : undefined;
      if (used !== undefined || size !== undefined) {
        this.context = {
          used: used !== undefined ? used : (this.context && this.context.used),
          size: size !== undefined ? size : (this.context && this.context.size)
        };
      }
      if (size !== undefined) {
        this.liveMetrics.contextWindow = size;
        try {
          const session = this.agent && this.agent.session;
          if (session && typeof session.requestContext === "function" && typeof session.append === "function") {
            const prev = session.requestContext();
            if (prev && prev.provider && prev.model && prev.contextWindow !== size) {
              session.append("request/context", { ...prev, contextWindow: size });
            }
          }
        } catch {}
      }
      return;
    }
    if (event.type === "user") {
      const sid = trimmed(event.sessionId);
      if (sid === "" || !this.rootAcpSessionId || sid === this.rootAcpSessionId) {
        this.turnPromptSentAt = Date.now();
        return;
      }
      if (typeof event.text === "string" && event.text !== "") {
        const linked = this.subagentRouter.linkSessionByExactPrompt(sid, event.text, this.rootAcpSessionId);
        if (!linked) {
          const existing = this.subagentRouter.getBySessionId(sid);
          if (existing && existing.mirror) existing.mirror.appendUserMessage(event.text);
        }
      }
      return;
    }
    if (event.type === "done" || event.type === "error" || event.type === "replay_complete") {
      return;
    }

    if (event.type === "subagent") {
      this.#onSubagentUpdate(event);
      return;
    }
    if (event.type === "subagent_state") {
      this.#onSubagentState(event);
      return;
    }
    if (event.type === "session_message") {
      this.#onSessionMessage(event);
      return;
    }

    // Strict owner resolution for thought / text / plan / tool / notice / compaction.
    const owner = this.subagentRouter.resolveOwner(event, this.rootAcpSessionId);

    if (event.type === "thought" || event.type === "text") {
      const text = typeof event.text === "string" ? event.text : "";
      if (text === "") return;
      if (owner.kind === "child") {
        const mirror = this.subagentRouter.ensureMirror(owner.node);
        if (mirror) {
          if (event.type === "thought") mirror.appendThought(text);
          else mirror.appendAssistantChunk(text);
        }
        return;
      }
      if (event.type === "text") {
        this.#noteTailText(text);
        if (this.#holdMaybeNotice(text)) return;
        this.#releaseHeldText();
        this.hasEmittedText = true;
        this.#enqueueItem({ type: "text", text });
        return;
      }
      this.#enqueueItem({ type: "thought", text });
      return;
    }

    if (event.type === "notice" || event.type === "compaction") {
      const text = trimmed(event.text);
      if (text === "") return;
      if (owner.kind === "child") {
        const mirror = this.subagentRouter.ensureMirror(owner.node);
        if (mirror) mirror.appendThought(`${text}\n`);
        return;
      }
      this.#releaseHeldText();
      this.#enqueueItem({ type: "thought", text: `${text}\n` });
      return;
    }

    if (event.type === "plan") {
      const isRemove = event.action === "remove";
      const todos = isRemove ? [] : normalizeTodos(event.plan && event.plan.entries);
      const prevSnap = owner.kind === "child" ? (owner.node.lastTodoSnapshot || "") : this.lastTodoSnapshot;
      if (todos.length === 0) {
        if (prevSnap === "") return;
      }
      const nextSnap = todos.length > 0 ? JSON.stringify(todos) : "";
      if (nextSnap === prevSnap) return;
      if (owner.kind === "child") owner.node.lastTodoSnapshot = nextSnap;
      else this.lastTodoSnapshot = nextSnap;

      this.planSeq += 1;
      const callId = `plan:${event.planId || "default"}:${this.planSeq}`;
      const mapped = mapToolCall({ toolCallId: callId, name: "todo_write", rawInput: { todos }, status: "completed" });
      if (owner.kind === "child") {
        const mirror = this.subagentRouter.ensureMirror(owner.node);
        if (mirror) mirror.recordTool(mapped, mapToolResult({ status: "completed" }, mapped), true);
        return;
      }
      const track = this.rootTools.recordSynthetic(callId, {
        name: "todo_write",
        status: "completed",
        rawInput: { todos },
        plan: event.plan
      });
      this.#enqueueRootTool(track);
      return;
    }

    if (event.type === "tool") {
      if (owner.kind === "child") {
        this.#onChildToolEvent(owner.node, event);
      } else {
        this.#onRootToolEvent(event);
      }
    }
  }

  #onRootToolEvent(event) {
    const { track, inputChanged, newlyLinkedSessionIds } = this.rootTools.upsert(event);
    const entry = track.entry;
    this.#enrichTerminalContent(entry, event.sessionId);

    // CodeBuddy / Claude incremental task tools (TaskCreate / TaskUpdate / TaskDelete)
    // synthesize the full canonical DSH `todo_write` snapshot upon completion.
    if (isIncrementalTodoTool(entry) && isTerminalStatus(entry.status) && !track.taskBoardApplied) {
      track.taskBoardApplied = true;
      if (entry.status === "completed") {
        const todos = applyIncrementalTodo(this.rootTaskBoard, entry);
        entry.name = "todo_write";
        entry.rawInput = { todos };
        track.streamingArgs = false;
      }
    }

    // Explicit ACP v2 `{ type: "session", sessionId }` (or Grok `<subagent_meta>id=...`) links 1:1 to a child session!
    let explicitChildSid = newlyLinkedSessionIds.length > 0 ? newlyLinkedSessionIds[0] : "";
    if (explicitChildSid === "" && isOfficialSubagentTool(entry)) {
      const out = extractOutputText(entry);
      const m = out.match(/<subagent_meta>\s*id=([A-Za-z0-9_.:-]+)/) || out.match(/(?:^|\n)subagent_id:\s*([A-Za-z0-9_.:-]+)/);
      if (m && m[1]) explicitChildSid = m[1];
    }
    if (explicitChildSid !== "") {
      const node = this.subagentRouter.linkToolToSession(track.callId, explicitChildSid, {
        name: subagentActivationName(entry, ""),
        label: subagentDescription(entry),
        prompt: subagentPrompt(entry)
      });
      if (node) {
        this.#attachNodeToTrack(track, node);
      }
    } else if (isOfficialSubagentTool(entry)) {
      const deferMirror = track.streamingArgs || isWeakSubagentEntry(entry);
      const node = this.subagentRouter.ensureForToolCall(track.callId, {
        name: subagentActivationName(entry, ""),
        label: subagentDescription(entry),
        prompt: subagentPrompt(entry)
      }, { deferMirror });
      if (node) {
        this.#attachNodeToTrack(track, node);
      }
    }

    if (
      track.streamingArgs
      && !track.enqueued
      && !track.startEmitted
      && !isIncrementalTodoTool(entry)
      && detectOfficialName(entry) !== "todo_write"
      && (trimmed(entry.name) !== "" || trimmed(entry.title) !== "")
    ) {
      track.startEmitted = true;
      this.#releaseHeldText();
      this.tailText = "";
      this.#enqueueItem({ type: "tool_start", callId: track.callId });
    }

    if (isToolReady(entry) && !track.enqueued) {
      if (track.streamingArgs) {
        this.#scheduleWeakSubagentEnqueue(track, {
          delayMs: this.streamingArgsGuardMs,
          reset: Boolean(inputChanged || (Array.isArray(event.content) && event.content.length > 0))
        });
      } else if (isWeakSubagentEntry(entry)) {
        this.#scheduleWeakSubagentEnqueue(track, { delayMs: this.weakSubagentGuardMs });
      } else {
        this.#enqueueRootTool(track);
      }
    }

    // If this root tool IS a subagent card and just reached terminal status, close its current mirror turn.
    if (isTerminalStatus(entry.status)) {
      const node = this.subagentRouter.getByToolCallId(track.callId);
      if (node) {
        const outText = extractOutputText(entry) || node.summary;
        const failed = entry.status === "failed" || entry.status === "rejected";
        const cancelled = entry.status === "cancelled";
        node.status = cancelled ? "cancelled" : (failed ? "failed" : "done");
        if (outText) node.summary = outText;
        if (node.mirror) {
          node.mirror.endTurn({ text: outText, failed, cancelled });
        }
      }
    }
  }

  #onChildToolEvent(node, event) {
    const { track } = node.tools.upsert(event);
    this.#enrichTerminalContent(track.entry, event.sessionId);
    if (isIncrementalTodoTool(track.entry) && isTerminalStatus(track.entry.status) && !track.taskBoardApplied) {
      track.taskBoardApplied = true;
      if (track.entry.status === "completed") {
        if (!node.taskBoard) node.taskBoard = createTaskBoard();
        const todos = applyIncrementalTodo(node.taskBoard, track.entry);
        track.entry.name = "todo_write";
        track.entry.rawInput = { todos };
        track.streamingArgs = false;
      }
    }
    const mirror = this.subagentRouter.ensureMirror(node);
    if (!mirror) return;
    const terminal = isTerminalStatus(track.entry.status);
    // Hold streaming-args child tool frames (e.g. CodeBuddy partial file_path) until complete or terminal.
    if (terminal || (!track.streamingArgs && isToolReady(track.entry))) {
      const mapped = mapToolCall(track.entry);
      if (mapped.name === "todo_write") {
        const todos = extractTodosFromCall(track.entry, mapped);
        if (todos !== undefined) node.lastTodoSnapshot = todos.length > 0 ? JSON.stringify(todos) : "";
      }
      const outcome = terminal ? mapToolResult(track.entry, mapped) : undefined;
      mirror.recordTool(mapped, outcome, terminal);
    }
  }

  #onSubagentUpdate(event) {
    const childSid = trimmed(event.childSessionId);
    if (childSid === "") return;

    const node = this.subagentRouter.patchAssociation(childSid, {
      ...event,
      parentSessionId: trimmed(event.sessionId),
      rootSessionId: this.rootAcpSessionId
    });
    if (!node) return;

    // If this subagent was NOT already represented by an explicit parent tool_call (e.g. pure
    // `subagent_update`-only agent), synthesize one standard `subagent` tool track on root.
    let track = node.parentToolCallId ? this.rootTools.get(node.parentToolCallId) : undefined;
    const hasStateUpdate = event.hasState === true || (typeof event.status === "string" && event.status !== "");
    if (!track) {
      const syntheticId = `subagent:${childSid}`;
      const status = node.status === "done"
        ? "completed"
        : (node.status === "failed" ? "failed" : (node.status === "cancelled" ? "cancelled" : "in_progress"));
      const up = this.rootTools.upsert({
        toolCallId: syntheticId,
        name: "subagent",
        title: node.title || node.label,
        status,
        rawInput: {
          description: node.title || node.description || node.label,
          ...(node.description ? { prompt: node.description } : {})
        },
        ...(node.error ? { error: node.error } : {})
      });
      track = up.track;
      this.subagentRouter.linkToolToSession(syntheticId, childSid);
      this.#attachNodeToTrack(track, node);
      if (!track.enqueued) this.#enqueueRootTool(track);
    } else {
      // If a real parent subagent tool card was waiting on weak-title guard and just received a rich label, release immediately.
      if (!track.enqueued && node.label && node.label !== node.name && isWeakSubagentEntry(track.entry)) {
        track.entry.description = node.label;
        this.#enqueueRootTool(track);
      }
      if (hasStateUpdate && (node.status === "done" || node.status === "failed" || node.status === "cancelled")) {
        // Only update synthetic `subagent:` tracks from subagent_update; real Agent tool_calls settle via their own tool_call_update.
        if (track.callId === `subagent:${childSid}`) {
          const status = node.status === "done" ? "completed" : node.status;
          this.rootTools.upsert({
            toolCallId: track.callId,
            status,
            ...(node.summary ? { rawOutput: node.summary } : {}),
            ...(node.error ? { error: node.error } : {})
          });
        }
      }
    }

    if (hasStateUpdate && (node.status === "done" || node.status === "failed" || node.status === "cancelled")) {
      if (node.mirror) {
        node.mirror.endTurn({
          text: node.summary,
          failed: node.status === "failed",
          cancelled: node.status === "cancelled"
        });
      }
    }
  }

  #onSubagentState(event) {
    const childSid = trimmed(event.sessionId);
    if (childSid === "") return;
    const node = this.subagentRouter.getBySessionId(childSid);
    if (!node) return;

    node.status = event.status || node.status;
    if (event.error) node.error = event.error;

    if (event.status === "done" || event.status === "failed" || event.status === "cancelled") {
      if (node.mirror) {
        node.mirror.endTurn({
          text: node.summary,
          failed: event.status === "failed",
          cancelled: event.status === "cancelled"
        });
      }
      if (node.parentToolCallId === `subagent:${childSid}`) {
        this.rootTools.upsert({
          toolCallId: node.parentToolCallId,
          status: event.status === "done" ? "completed" : event.status,
          ...(node.summary ? { rawOutput: node.summary } : {}),
          ...(event.error ? { error: event.error } : {})
        });
      }
    }
  }

  #onSessionMessage(event) {
    const sender = trimmed(event.senderSessionId);
    const recipient = trimmed(event.recipientSessionId);
    const text = typeof event.text === "string" ? event.text : "";
    if (text === "") return;

    // Determine which side is the child session.
    const incomingToChild = recipient !== "" && recipient !== this.rootAcpSessionId;
    const childSid = incomingToChild ? recipient : (sender !== "" && sender !== this.rootAcpSessionId ? sender : "");
    if (childSid === "") return;

    const node = this.subagentRouter.ensureForSession(childSid);
    if (!node) return;
    const mirror = this.subagentRouter.ensureMirror(node);

    if (incomingToChild) {
      if (event.append && node.prompt) node.prompt += text;
      else node.prompt = text;
      if (mirror) mirror.appendUserMessage(text, { append: event.append === true });
    } else {
      if (event.append && node.summary) node.summary += text;
      else node.summary = text;
      if (mirror) mirror.appendAssistantChunk(text);
    }
  }

  #attachNodeToTrack(track, node) {
    track.entry.activationName = node.name;
    if (node.mirror && node.mirror.childId) {
      track.entry.subagentId = node.mirror.childId;
    }
  }

  #finish(err) {
    if (this.settled) return;
    const incomingCancelled = isCancelledError(err ?? this.endError, this.turnSignal);
    if (!incomingCancelled && this.endError === undefined) {
      const notice = this.#extractUpstreamNotice(err);
      if (notice !== undefined) {
        if (this.#scheduleUpstreamRetry(notice)) return;
        this.upstreamNotice = notice;
        if (err !== undefined) err = undefined;
      }
    }
    if (err !== undefined && this.endError === undefined) this.endError = err;
    if (isUnknownModelError(this.endError) && this.modelCatalog && typeof this.modelCatalog.refresh === "function") {
      try { Promise.resolve(this.modelCatalog.refresh({ force: true })).catch(() => {}); } catch {}
    }
    this.#clearAllWeakSubagentTimers();
    this.#clearRetryTimer();
    const cancelled = isCancelledError(this.endError, this.turnSignal);
    if (cancelled) this.heldText = "";
    else this.#releaseHeldText();
    const failed = Boolean(this.endError && !cancelled);
    if (cancelled || failed) this.#closeAllInteractions(cancelled ? "cancelled" : "failed");

    this.rootTools.finalizeAll({ cancelled, failed });
    for (const track of this.rootTools.values()) {
      if (!cancelled && !track.enqueued) this.#enqueueRootTool(track);
    }
    this.settled = true;
    this.#wakeStepUsage();
    this.#bump();
  }

  #wakeStepUsage() {
    if (!this._stepUsageWakes || this._stepUsageWakes.length === 0) return;
    const wakes = this._stepUsageWakes.splice(0, this._stepUsageWakes.length);
    for (const fn of wakes) {
      try { fn(); } catch {}
    }
  }

  async waitForStepUsage(timeoutMs) {
    if (
      this.stepUsages.length > 0
      || this.streamQueue.length > 0
      || this.settled
      || this.turnSignal.aborted
      || (this.signal && this.signal.aborted)
      || !(typeof timeoutMs === "number" && timeoutMs > 0)
    ) {
      return;
    }
    await new Promise((resolve) => {
      let timer;
      let onAbort;
      const done = () => {
        if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
        if (onAbort) {
          try { this.turnSignal.removeEventListener("abort", onAbort); } catch {}
          onAbort = undefined;
        }
        const idx = this._stepUsageWakes.indexOf(done);
        if (idx !== -1) this._stepUsageWakes.splice(idx, 1);
        resolve();
      };
      this._stepUsageWakes.push(done);
      onAbort = () => done();
      this.turnSignal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(done, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
    });
  }

  noteLiveStepStart() {
    this.liveMetrics.stepFirstTokenAt = undefined;
    this.liveMetrics.stepLastTokenAt = undefined;
  }

  noteLiveDelta(text) {
    if (typeof text !== "string" || text.length === 0) return;
    const now = Date.now();
    this.liveMetrics.outputTokensEst += estimateOutputTokens(text);
    if (this.liveMetrics.firstTokenAt === undefined) this.liveMetrics.firstTokenAt = now;
    this.liveMetrics.lastTokenAt = now;
    if (this.liveMetrics.stepFirstTokenAt === undefined) this.liveMetrics.stepFirstTokenAt = now;
    this.liveMetrics.stepLastTokenAt = now;
  }

  noteLiveStepEnd() {
    const first = this.liveMetrics.stepFirstTokenAt;
    const last = this.liveMetrics.stepLastTokenAt;
    if (first !== undefined && last !== undefined) {
      this.liveMetrics.priorDecodeMs += Math.max(1, last - first);
    }
    this.liveMetrics.stepFirstTokenAt = undefined;
    this.liveMetrics.stepLastTokenAt = undefined;
    this.liveMetrics.steps += 1;
  }

  liveStatsSnapshot(now = Date.now()) {
    const first = this.liveMetrics.stepFirstTokenAt;
    const last = this.liveMetrics.stepLastTokenAt;
    let activeStepDecodeMs = 0;
    if (first !== undefined && last !== undefined) {
      const tailAt = now - last <= 1_500 && !this.settled ? now : last;
      activeStepDecodeMs = Math.max(1, tailAt - first);
    }
    const decodeMs = this.liveMetrics.priorDecodeMs + activeStepDecodeMs;
    const estimatedOutputTokens = Math.round(this.liveMetrics.outputTokensEst);
    const tps = decodeMs >= 150 && estimatedOutputTokens > 0
      ? Math.round((estimatedOutputTokens / (decodeMs / 1000)) * 10) / 10
      : null;
    const promptSentAt = typeof this.turnPromptSentAt === "number" ? this.turnPromptSentAt : this.liveMetrics.startedAt;
    const anchorAt = this.liveMetrics.firstTokenAt !== undefined
      ? (this.liveMetrics.firstTokenAt >= promptSentAt ? promptSentAt : this.liveMetrics.startedAt)
      : undefined;
    const ttftMs = this.liveMetrics.firstTokenAt !== undefined && anchorAt !== undefined
      ? Math.max(0, this.liveMetrics.firstTokenAt - anchorAt)
      : null;
    const contextUsed = this.context && Number.isFinite(this.context.used) ? this.context.used : null;
    const contextSize = (this.context && Number.isFinite(this.context.size)
      ? this.context.size
      : this.liveMetrics.contextWindow) ?? null;
    const contextPercent = contextUsed !== null && contextSize !== null && contextSize > 0
      ? Math.min(100, Math.round((contextUsed / contextSize) * 100))
      : null;
    return {
      sessionId: this.sessionId,
      agentId: this.liveMetrics.agentId,
      model: this.liveMetrics.model,
      running: !this.settled,
      steps: this.liveMetrics.steps,
      estimatedOutputTokens,
      decodeMs,
      tps,
      ttftMs,
      contextUsed,
      contextSize,
      contextPercent,
      hasExactUsage: Boolean(this.usage || this.stepUsagesEmitted > 0),
      updatedAt: now
    };
  }

  requestSteerPreempt() {
    if (this.settled || this.steerPreempted || (this.signal && this.signal.aborted)) return false;
    this.steerPreempted = true;
    this.abort("superseded");
    return true;
  }

  abort(reason = "cancelled") {
    this.#clearRetryTimer();
    if (this.signal !== undefined) this.signal.removeEventListener("abort", this._onAbort);
    if (this.endError === undefined) {
      this.endError = Object.assign(new Error(reason), { code: "cancelled" });
    }
    if (!this.turnAbort.signal.aborted) {
      try { this.turnAbort.abort(this.endError); } catch {}
    }
    this.#finish(this.endError);
  }

  async awaitTool(callId, signal) {
    return this.rootTools.awaitSettlement(callId, signal);
  }

  hasPendingOutput() {
    if (this.streamQueue.length > 0) return true;
    if (this.upstreamNotice !== undefined || upstreamFailureNotice(this.tailText) !== undefined) return true;
    if (!this.usageEmitted) {
      if (this.stepUsages.length > 0) return true;
      if (this.stepUsagesEmitted === 0 && usageWithOccupancy(this.usage, this.context) !== null) return true;
    }
    return false;
  }

  async waitForQueue(timeoutMs) {
    if (this.streamQueue.length > 0 || this.settled) return;
    await new Promise((resolve) => {
      let timer;
      const done = () => {
        if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
        if (this.wake === done) this.wake = undefined;
        resolve();
      };
      this.wake = done;
      if (typeof timeoutMs === "number" && timeoutMs >= 0) {
        timer = setTimeout(done, timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
      }
    });
  }

  async cleanup() {
    this.#clearRetryTimer();
    this.#clearAllWeakSubagentTimers();
    if (this.signal !== undefined) this.signal.removeEventListener("abort", this._onAbort);
    if (this.permissionTasks.length > 0) await Promise.allSettled(this.permissionTasks);
    try { await this.promptPromise; } catch {}

    const cancelled = isCancelledError(this.endError, this.turnSignal);
    const failed = Boolean(this.endError && !cancelled);
    if (this.ownsSubagentRouter) {
      await this.subagentRouter.closeAll({ failed, cancelled });
    } else {
      if (cancelled || failed) {
        this.subagentRouter.terminalizeRunning({ failed, cancelled });
      }
      await this.subagentRouter.flushAll();
    }
    if (this.registry) {
      if (typeof this.registry.rememberStats === "function") {
        this.registry.rememberStats(this.sessionId, this.liveStatsSnapshot());
      }
      this.registry.delete(this.sessionId, this);
    }
  }
}

// ── StreamChunk generator driving DSH's multi-step loop ──────────────────

function* emitStepUsage(turn, state) {
  if (!turn.stepUsages || turn.stepUsages.length === 0) return false;
  const count = turn.stepUsages.length;
  const rawSamples = turn.stepUsages.splice(0, count);
  for (const sample of rawSamples) {
    const sig = usageSignature(sample);
    if (sig === "" || !Array.isArray(turn.recentStepUsageSignatures)) continue;
    if (!turn.recentStepUsageSignatures.includes(sig)) {
      turn.recentStepUsageSignatures.push(sig);
      while (turn.recentStepUsageSignatures.length > 16) turn.recentStepUsageSignatures.shift();
    }
  }
  let usage = rawSamples.length === 1 ? rawSamples[0] : combineUsage(rawSamples);
  if (!usage) return false;
  const rawDecodeMs = stepDecodeWindowMs(state);
  const estDecodeMs = stepEffectiveDecodeMs(turn, state, rawDecodeMs);
  let trueDecodeMs = rawDecodeMs;
  if (count === 1 && turn.unbilledDecodeMs > 0) {
    // Late per-step usage (e.g. CodeBuddy's ~250ms debounce) arrived after the
    // previous step handed off unbilled. Scale outputTokens to this step's
    // share so DSH's tok/s doesn't charge a long unbilled step to a tiny step.
    trueDecodeMs = turn.unbilledDecodeMs + estDecodeMs;
  } else if (state && !state.streamedContent && estDecodeMs > rawDecodeMs * 2) {
    trueDecodeMs = estDecodeMs;
  }
  if (rawDecodeMs > 0 && trueDecodeMs > rawDecodeMs) {
    usage = scaleUsageOutput(usage, rawDecodeMs / trueDecodeMs);
  }
  turn.unbilledDecodeMs = 0;
  turn.stepUsagesEmitted += 1;
  yield { type: "usage", usage };
  return true;
}

function* emitStaleContextSeed(turn) {
  if (turn.seedAttempted) return false;
  turn.seedAttempted = true;
  let surface = 0;
  try {
    const meter = serviceOf(turn.ctx, "tokenMeter");
    const session = turn.agent && turn.agent.session;
    if (!meter || !session) return false;
    const current = typeof meter.contextPressure === "function" ? meter.contextPressure(session) : undefined;
    if (current && typeof current.pressureTokens === "number" && current.pressureTokens > 0) return false;
    const measured = typeof meter.measure === "function" ? meter.measure(session) : undefined;
    surface = measured && Number.isFinite(measured.surfaceTokens) ? Math.round(measured.surfaceTokens) : 0;
  } catch {
    return false;
  }
  if (surface < 1024) return false;
  yield { type: "usage", usage: { inputTokens: surface, outputTokens: 0, totalTokens: surface } };
  return true;
}

function stepDecodeWindowMs(state) {
  if (!state || state.firstTokenAt === undefined) return 0;
  return Math.max(1, Date.now() - state.firstTokenAt);
}

function stepWallWindowMs(turn, state) {
  if (!state || state.stepStartedAt === undefined) return 0;
  const promptSentAt = turn && typeof turn.turnPromptSentAt === "number" ? turn.turnPromptSentAt : 0;
  const startedAt = Math.max(state.stepStartedAt, promptSentAt);
  return Math.max(0, Date.now() - startedAt);
}

function stepEffectiveDecodeMs(turn, state, rawDecodeMs) {
  const wallMs = stepWallWindowMs(turn, state);
  if (wallMs <= rawDecodeMs) return rawDecodeMs;
  const prefill = Math.min(PREFILL_TTFT_ESTIMATE_MS, wallMs * 0.5);
  return Math.max(rawDecodeMs, Math.round(wallMs - prefill));
}

function* emitTurnUsage(turn, state) {
  if (turn.usageEmitted || turn.stepUsagesEmitted > 0) return false;
  const rawDecodeMs = stepDecodeWindowMs(state);
  const estDecodeMs = stepEffectiveDecodeMs(turn, state, rawDecodeMs);
  const wallMs = stepWallWindowMs(turn, state);
  let trueDecodeMs = rawDecodeMs;
  if (!turn.usageSingleRequest && rawDecodeMs > 0) {
    if (turn.unbilledDecodeMs > 0) {
      trueDecodeMs = turn.unbilledDecodeMs + estDecodeMs;
    } else if (
      (state && !state.streamedContent && estDecodeMs > rawDecodeMs * 2)
      || (wallMs - rawDecodeMs > PREFILL_TTFT_ESTIMATE_MS * 2)
    ) {
      trueDecodeMs = estDecodeMs;
    }
  }
  const decodeShare = !turn.usageSingleRequest && rawDecodeMs > 0 && trueDecodeMs > rawDecodeMs
    ? rawDecodeMs / trueDecodeMs
    : undefined;
  const u = usageWithOccupancy(turn.usage, turn.context, {
    singleRequest: turn.usageSingleRequest,
    decodeShare
  });
  if (!u) return false;
  turn.usageEmitted = true;
  yield { type: "usage", usage: u };
  return true;
}

function* emitHandoffUsage(turn, state) {
  if (turn.usageEmitted) return;
  if (yield* emitStepUsage(turn, state)) return;
  const rawDecodeMs = stepDecodeWindowMs(state);
  const closing = turn.settled && turn.streamQueue.length === 0;
  if (closing) {
    if (yield* emitTurnUsage(turn, state)) return;
    if (turn.stepUsagesEmitted === 0 && (yield* emitStaleContextSeed(turn))) return;
    return;
  }
  // Do not emit synthetic { inputTokens: 0, outputTokens: 0 } placeholders on
  // intermediate steps: last-wins contextPressure would drop the context ring
  // to 0% mid-turn, and aborted/failed turns would dilute session tok/s with
  // zero-token decode windows. Instead, record this step's effective decode
  // window (capturing hidden thinking & buffered tool-arg generation) so both
  // turn-rollup providers and late per-step usage scale outputTokens accurately.
  const effectiveDecodeMs = stepEffectiveDecodeMs(turn, state, rawDecodeMs);
  if (effectiveDecodeMs > 0) {
    turn.unbilledDecodeMs += effectiveDecodeMs;
  }
}

function noteFirstToken(state) {
  if (state.firstTokenAt === undefined) state.firstTokenAt = Date.now();
}

function* closeBlock(state, which, turn) {
  if ((which === "thought" || which === "all") && state.thought !== undefined) {
    yield { type: "block-end", index: state.thought.index, block: { type: "reasoning", text: state.thought.text } };
    state.thought = undefined;
  }
  if ((which === "text" || which === "all") && state.text !== undefined) {
    const tail = state.text.normalizer ? state.text.normalizer.flush() : "";
    if (tail !== "") {
      state.text.text += tail;
      noteFirstToken(state);
      if (turn && typeof turn.noteLiveDelta === "function") turn.noteLiveDelta(tail);
      yield { type: "text-delta", index: state.text.index, text: tail };
    }
    yield { type: "block-end", index: state.text.index, block: { type: "text", text: state.text.text } };
    state.text = undefined;
  }
}

function* emitPlainText(state, text, turn) {
  if (typeof text !== "string" || text === "") return;
  yield* closeBlock(state, "thought", turn);
  if (state.text === undefined) {
    state.text = { index: state.nextIndex++, text: "", normalizer: createFileLinkNormalizer() };
    yield { type: "block-start", index: state.text.index, blockType: "text" };
  }
  const normalized = state.text.normalizer.push(text);
  if (normalized !== "") {
    state.text.text += normalized;
    state.streamedContent = true;
    noteFirstToken(state);
    if (turn && typeof turn.noteLiveDelta === "function") turn.noteLiveDelta(normalized);
    yield { type: "text-delta", index: state.text.index, text: normalized };
  }
}

async function* flushHandoffUsage(turn, state) {
  if (
    (!turn.stepUsages || turn.stepUsages.length === 0)
    && (!turn.streamQueue || turn.streamQueue.length === 0)
    && !turn.usageEmitted
    && turn.stepUsageGraceMs > 0
    && !turn.settled
    && typeof turn.waitForStepUsage === "function"
  ) {
    await turn.waitForStepUsage(turn.stepUsageGraceMs);
  }
  // Sibling tool/text frames that arrived while waiting for the debounced usage
  // belong to the same provider response; let drainTurnStep continue with them
  // instead of finalizing this step prematurely.
  if (turn.streamQueue && turn.streamQueue.length > 0) return;
  yield* emitHandoffUsage(turn, state);
  if (typeof turn.noteLiveStepEnd === "function") turn.noteLiveStepEnd();
}

export async function* drainTurnStep(turn, signal, label) {
  if (typeof turn.noteLiveStepStart === "function") turn.noteLiveStepStart();
  const state = {
    nextIndex: 0,
    text: undefined,
    thought: undefined,
    openTools: new Map(),
    stepStartedAt: Date.now(),
    firstTokenAt: undefined,
    streamedContent: false
  };
  let emittedTools = 0;
  let emittedTodoWrite = false;

  while (true) {
    if (!(signal && signal.aborted) && !turn.steerPreempted && hasPendingHumanSteer(turn.agent)) {
      if (typeof turn.requestSteerPreempt === "function") turn.requestSteerPreempt();
    }
    if ((signal && signal.aborted) || turn.steerPreempted || (turn.settled && isCancelledError(turn.endError, signal))) break;

    if (turn.streamQueue.length === 0) {
      if (state.openTools.size > 0 && !turn.settled) {
        await turn.waitForQueue();
        continue;
      }
      if (emittedTools > 0) {
        if (!turn.settled) await turn.waitForQueue(SIBLING_TOOL_COALESCE_MS);
        if (turn.streamQueue.length > 0) continue;
        yield* closeBlock(state, "all", turn);
        if (turn.streamQueue.length === 0 && turn.usage && !turn.settled) await Promise.resolve();
        if (turn.streamQueue.length > 0) continue;
        yield* flushHandoffUsage(turn, state);
        if (turn.streamQueue.length > 0) continue;
        yield finishToolCalls();
        return;
      }
      if (turn.settled) break;
      await turn.waitForQueue();
      continue;
    }

    const next = turn.streamQueue[0];
    if (emittedTools > 0 && state.openTools.size === 0 && next.type !== "tool" && next.type !== "tool_start") {
      yield* closeBlock(state, "all", turn);
      yield* flushHandoffUsage(turn, state);
      yield finishToolCalls();
      return;
    }
    if (emittedTodoWrite && next.type === "tool") {
      const peek = turn.rootTools.get(next.callId);
      if (peek && !peek.emitted && detectOfficialName(peek.entry) === "todo_write") {
        yield* closeBlock(state, "all", turn);
        yield* flushHandoffUsage(turn, state);
        yield finishToolCalls();
        return;
      }
    }

    turn.streamQueue.shift();

    if (next.type === "thought") {
      yield* closeBlock(state, "text", turn);
      if (state.thought === undefined) {
        state.thought = { index: state.nextIndex++, text: "" };
        yield { type: "block-start", index: state.thought.index, blockType: "reasoning" };
      }
      state.thought.text += next.text;
      if (next.text !== "") {
        state.streamedContent = true;
        noteFirstToken(state);
        if (typeof turn.noteLiveDelta === "function") turn.noteLiveDelta(next.text);
      }
      yield { type: "reasoning-delta", index: state.thought.index, text: next.text };
      continue;
    }

    if (next.type === "text") {
      yield* emitPlainText(state, next.text, turn);
      continue;
    }

    if (next.type === "tool_start") {
      const track = turn.rootTools.get(next.callId);
      if (!track || track.emitted || state.openTools.has(next.callId)) continue;
      yield* closeBlock(state, "all", turn);
      const mapped = normalizeMappedCallForAgent(mapToolCall(track.entry), turn.agent);
      const index = state.nextIndex++;
      state.openTools.set(next.callId, { index, id: mapped.id, name: mapped.name });
      state.streamedContent = true;
      yield { type: "block-start", index, blockType: "tool-call" };
      noteFirstToken(state);
      yield { type: "tool-call-delta", index, id: mapped.id, name: mapped.name, argumentsDelta: "" };
      continue;
    }

    if (next.type === "tool") {
      const track = turn.rootTools.get(next.callId);
      if (!track || track.emitted) continue;
      yield* closeBlock(state, "all", turn);
      const mapped = normalizeMappedCallForAgent(mapToolCall(track.entry), turn.agent);
      const open = state.openTools.get(next.callId);
      track.emitted = true;
      emittedTools += 1;
      if (mapped.name === "todo_write") emittedTodoWrite = true;
      if (open !== undefined) {
        state.openTools.delete(next.callId);
        if (typeof turn.noteLiveDelta === "function" && mapped.arguments !== "") turn.noteLiveDelta(mapped.arguments);
        yield {
          type: "tool-call-delta",
          index: open.index,
          id: mapped.id,
          ...(mapped.name !== open.name ? { name: mapped.name } : {}),
          argumentsDelta: mapped.arguments
        };
        yield { type: "block-end", index: open.index, block: { type: "tool-call", id: mapped.id, name: mapped.name, arguments: mapped.arguments } };
      } else {
        const index = state.nextIndex++;
        yield { type: "block-start", index, blockType: "tool-call" };
        noteFirstToken(state);
        if (typeof turn.noteLiveDelta === "function" && mapped.arguments !== "") turn.noteLiveDelta(mapped.arguments);
        yield { type: "tool-call-delta", index, id: mapped.id, name: mapped.name, argumentsDelta: mapped.arguments };
        yield { type: "block-end", index, block: { type: "tool-call", id: mapped.id, name: mapped.name, arguments: mapped.arguments } };
      }
    }
  }

  if (turn.steerPreempted && !(signal && signal.aborted)) {
    if (state.openTools.size > 0) {
      for (const open of state.openTools.values()) {
        yield { type: "tool-call-delta", index: open.index, id: open.id, argumentsDelta: "{}" };
        yield { type: "block-end", index: open.index, block: { type: "tool-call", id: open.id, name: open.name, arguments: "{}" } };
      }
      state.openTools.clear();
      emittedTools += 1;
    }
    yield* closeBlock(state, "all", turn);
    if (emittedTools > 0) {
      yield* flushHandoffUsage(turn, state);
      yield finishToolCalls();
      return;
    }
    await turn.cleanup();
    if (!turn.usageEmitted) {
      const stepEmitted = yield* emitStepUsage(turn, state);
      if (!stepEmitted && !(yield* emitTurnUsage(turn, state)) && turn.stepUsagesEmitted === 0) {
        yield* emitStaleContextSeed(turn);
      }
    }
    if (typeof turn.noteLiveStepEnd === "function") turn.noteLiveStepEnd();
    yield finishStop();
    return;
  }

  await turn.cleanup();

  if (turn.endError instanceof SessionLoadError) {
    yield* emitPlainText(state, turn.endError.userMessage("zh"), turn);
  }
  yield* closeBlock(state, "all", turn);

  if (!turn.usageEmitted) {
    const stepEmitted = yield* emitStepUsage(turn, state);
    if (!stepEmitted && !(yield* emitTurnUsage(turn, state)) && turn.stepUsagesEmitted === 0) {
      yield* emitStaleContextSeed(turn);
    }
  }
  if (typeof turn.noteLiveStepEnd === "function") turn.noteLiveStepEnd();

  if (isCancelledError(turn.endError, signal)) {
    const rawReason = turn.endError && turn.endError.message ? String(turn.endError.message) : "cancelled";
    yield finishAborted(rawReason === "disposed" ? "ACP 会话已释放，请重试" : redact(rawReason));
    return;
  }
  if (turn.endError instanceof SessionLoadError) {
    yield finishError(turn.endError.userMessage("zh"), "PROVIDER");
    return;
  }
  if (turn.endError) {
    const modelMessage = explainUnknownModelError(turn.endError, {
      label,
      modelId: turn.liveMetrics && turn.liveMetrics.model,
      catalog: turn.modelCatalog
    });
    yield finishError(modelMessage || errorMessageOf(turn.endError, turn.host.command, turn.host.loginName || label), errorCodeOf(turn.endError));
    return;
  }
  const upstream = turn.upstreamNotice || upstreamFailureNotice(turn.tailText);
  if (upstream) {
    yield finishError(upstreamFailureMessage(label, upstream, turn.attempts), "PROVIDER");
    return;
  }
  yield finishStop();
}
