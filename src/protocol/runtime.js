/**
 * T3-style AcpSessionRuntime: owns one ACP child process, JSON-RPC transport,
 * session lifecycle (`initialize` -> `session/new` | `session/load` | `session/resume`),
 * and STRICT `sessionId` demultiplexing between the root session and child subagent sessions.
 *
 * Key invariants (per ACP v2 spec & T3 Code's AcpSessionRuntime):
 * 1. Only root-session `state_update`, `replay_complete`, `usage_update`, and `openTools`
 *    affect the root turn lifecycle or root context occupancy.
 * 2. Child-session `state_update` is emitted as `{ type: "subagent_state", sessionId, ... }`
 *    and NEVER settles the root turn prematurely.
 * 3. Every emitted event carries explicit `sessionId` and normalized `parentToolCallId` (if any).
 * 4. `onSessionEvent` sees every dispatched `session/update`, including after the turn
 *    goes idle, so background work can keep moving.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import { deferred, isAbs, isObject, redact, sleep, textOf, trimmed } from "../util.js";
import { FrameDecoder, MAX_FRAME_BYTES, StderrRing } from "./framing.js";
import { createUpdateNormalizer, negotiateInitialize } from "./dialect.js";
import { PendingSessionUpdates, applyTerminalUpdate } from "./terminal-staging.js";
import {
  collectMeta,
  eventFromParsed,
  extractParentToolCallId,
  normalizeSubagentStatus,
  parseSessionUpdate
} from "./schema.js";
import {
  answerForm,
  cancelledOutcome,
  formOf,
  isCancelledError,
  normalizeQuestion,
  optionForDecision,
  permissionEvent,
  permissionView,
  pickAllowOptionId,
  selectedOutcome
} from "./permission.js";
import { REPLAY_GRACE_MS, SessionLoadError, isReplayConversationUpdate } from "./session-store.js";
import {
  DUMMY_MODEL,
  catalogFromUpdate,
  isWellFormedModelId,
  parseModelCatalog,
  parseThoughtLevel
} from "../dsh/models.js";
import { parseAvailableCommands } from "../dsh/commands.js";
import { extractPromptUsage, readRequestUsage, readUsageUpdate, settleUsage } from "../dsh/usage.js";
import { acpPromptHasContent, asAcpPromptInput, promptPreview } from "../dsh/prompt.js";

export const CLIENT_INFO = Object.freeze({ name: "dsh-acp-client", version: "0.4.0" });
export const DEFAULT_COMMAND = "codebuddy";
export const DEFAULT_ARGS = Object.freeze(["--acp"]);
export const DEFAULT_PERMISSION_TIMEOUT_MS = 0;

const MAX_WRITE_BUFFER = 16 * 1024 * 1024;
const INIT_TIMEOUT_MS = 20_000;
const CANCEL_WAIT_MS = 2_000;
const CANCEL_ACK_GRACE_MS = 2_500;
const CODEBUDDY_POST_CANCEL_SETTLE_MS = 650;
const POST_CANCEL_RETRY_WINDOW_MS = 10_000;
const POST_CANCEL_RETRY_DELAYS_MS = Object.freeze([400, 700, 1000]);
const ACTIVITY_EVENT_TYPES = new Set(["text", "thought", "tool", "subagent", "plan", "notice", "permission", "elicitation"]);

const TERMINAL_TOOL_STATUS = new Set(["completed", "failed", "cancelled", "rejected"]);

const ENV_PASSTHROUGH = [
  /^PATH$/i,
  /^HOME$/i,
  /^USER$/i,
  /^LOGNAME$/i,
  /^SHELL$/i,
  /^PWD$/i,
  /^TERM.*$/i,
  /^COLORTERM$/i,
  /^LANG$/i,
  /^LC_[A-Z]+$/i,
  /^TZ$/i,
  /^TMPDIR$/i,
  /^TEMP$/i,
  /^TMP$/i,
  /^XDG_[A-Z_]+$/i,
  /^EDITOR$/i,
  /^VISUAL$/i,
  /^SSH_AUTH_SOCK$/i,
  /^NODE_EXTRA_CA_CERTS$/i,
  /^HTTPS?_PROXY$/i,
  /^ALL_PROXY$/i,
  /^NO_PROXY$/i,
  /^SystemRoot$/i,
  /^SystemDrive$/i,
  /^COMSPEC$/i,
  /^PATHEXT$/i,
  /^USERPROFILE$/i,
  /^APPDATA$/i,
  /^LOCALAPPDATA$/i,
  /^PROGRAMDATA$/i,
  /^PROGRAMFILES(?:\(X86\))?$/i,
  /^HOMEDRIVE$/i,
  /^HOMEPATH$/i,
  /^(?:ANTHROPIC|OPENAI|GEMINI|GOOGLE|XAI|GROK|CLAUDE|CODEBUDDY|CODEX|ANTIGRAVITY|VERTEX)_/i
];

export function agentEnv(source, extra) {
  const env = {};
  for (const [key, value] of Object.entries(source || {})) {
    if (value === undefined) continue;
    if (ENV_PASSTHROUGH.some((re) => re.test(key))) env[key] = value;
  }
  if (isObject(extra)) {
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined) env[key] = value;
    }
  }
  return env;
}

export class WorkspaceError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "WorkspaceError";
    this.code = code;
  }
}

export function explainAgentError(err, command = DEFAULT_COMMAND, loginName = "ACP") {
  const text = err && typeof err === "object" && err.message ? String(err.message) : String(err ?? "");
  const code = err && typeof err === "object" && err.code ? String(err.code) : "";
  const who = trimmed(loginName) || "ACP";
  if (code === "ENOENT" || /无法启动/.test(text)) {
    return `无法启动 ${command}，请确认已安装并在 PATH 中。请先在终端使用官方 CLI 登录 ${who}。`;
  }
  if (/auth|login|unauthoriz|unauthenticated|sign[- ]?in|not logged|未登录|凭证|credential/i.test(text)) {
    return `${who} 未能通过认证。请先在终端使用官方 CLI 登录后再试（不会从桌面端读取登录态）。`;
  }
  return text;
}

export function resolveRuntimeConfig(config = {}) {
  const command = trimmed(config.command) || DEFAULT_COMMAND;
  const args = Array.isArray(config.args) && config.args.every((item) => typeof item === "string")
    ? config.args.slice()
    : DEFAULT_ARGS.slice();
  let env;
  if (isObject(config.env)) {
    env = {};
    for (const [k, v] of Object.entries(config.env)) {
      if (typeof k === "string" && typeof v === "string") env[k] = v;
    }
  }
  return { command, args, env };
}

export function initializeParams(agentId = "") {
  const elicitation = { form: {} };
  const clientCapabilities = {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
    session: { notices: {}, compaction: {} },
    subagents: {},
    elicitation
  };
  if (trimmed(agentId) === "codebuddy") {
    clientCapabilities._meta = {
      "codebuddy.ai": {
        terminalOutput: true,
        terminalOutputChunk: true,
        question: true
      }
    };
  }
  return {
    protocolVersion: 2,
    info: CLIENT_INFO,
    capabilities: { elicitation },
    clientCapabilities,
    clientInfo: CLIENT_INFO
  };
}

export function formatProcessExit({ code = null, signal = null, spawnFailure = "", stderr = "" } = {}) {
  if (trimmed(stderr) !== "") return stderr;
  if (trimmed(spawnFailure) !== "") return spawnFailure;
  if (typeof signal === "string" && signal !== "") return `agent exited after signal ${signal}`;
  if (code !== null && code !== undefined) return `agent exited with code ${code}`;
  return "agent exited";
}

export function isMethodNotFound(err) {
  const text = err && err.message ? String(err.message) : String(err ?? "");
  return /-32601\b/.test(text) || /method not found/i.test(text);
}

export async function assertWorkspace(cwd) {
  if (trimmed(cwd) === "") {
    throw new WorkspaceError("cwd-required", "workspace path is required");
  }
  const dir = cwd.trim();
  if (!isAbs(dir) && !isAbsolute(dir)) {
    throw new WorkspaceError("cwd-not-absolute", "workspace path must be an absolute directory");
  }
  let info;
  try { info = await stat(dir); } catch {
    throw new WorkspaceError("cwd-missing", "workspace directory does not exist");
  }
  if (!info.isDirectory()) {
    throw new WorkspaceError("cwd-not-directory", "workspace path is not a directory");
  }
  return dir;
}

function unwrapUpdateParams(params) {
  if (!isObject(params)) return { sessionId: "", update: {} };
  const sessionId = trimmed(params.sessionId);
  if (isObject(params.update)) return { sessionId, update: params.update };
  const update = { ...params };
  delete update.sessionId;
  return { sessionId, update };
}

let nextConnSeq = 1;
function mintConnectionId(dshSessionId, agentId) {
  const s = trimmed(dshSessionId) || "session";
  const a = trimmed(agentId) || "agent";
  return `${s}::${a}::${nextConnSeq++}-${randomBytes(3).toString("hex")}`;
}

export class AcpSessionRuntime {
  constructor(config = {}, hooks = {}) {
    const resolved = resolveRuntimeConfig(config);
    this.command = resolved.command;
    this.args = resolved.args;
    this.env = resolved.env;
    this.agentId = trimmed(hooks.agentId) || trimmed(config.agentId);
    this.loginName = trimmed(config.loginName) || "ACP";
    this.dshSessionId = trimmed(hooks.dshSessionId) || trimmed(config.dshSessionId);
    this.connectionId = mintConnectionId(this.dshSessionId, this.agentId);

    this.child = null;
    this.writer = null;
    this.exited = true;
    this.stderr = new StderrRing(redact);
    this._spawnFailure = "";

    this.cwd = null;
    this.sessionId = null;
    this.sessionResult = null;
    this.generation = 1;
    this.loadSessionSupported = false;
    this.sessionResumeMethod = "session/load";
    this.childSessions = new Map(); // childSessionId -> { cancellable: boolean }
    this.terminals = new Map(); // `${sessionId}::${terminalId}` -> terminal state
    this.pendingUpdates = new PendingSessionUpdates();
    this.replayCompleted = new Set();
    this.mcpServers = Array.isArray(config.mcpServers) ? config.mcpServers.slice() : [];
    this.debugTrace = config.debugTrace === true || hooks.debugTrace === true;
    this._traceDirReady = false;
    this.onTermination = typeof hooks.onTermination === "function" ? hooks.onTermination : undefined;

    this.currentModelId = "";
    this.currentThoughtLevel = "";
    this.thoughtConfigId = "thought_level";
    this.thoughtConfigSeen = false;
    this.modelSwitchMethod = null;
    this.configOptionSupported = null;

    this.normalizer = createUpdateNormalizer();
    this.nextId = 1;
    this.pending = new Map();
    this.permissions = new Map();
    this.permissionOutcomes = new Map();
    this.elicitations = new Map();

    this.busy = false;
    this.lastActivityAt = Date.now();
    this.lastError = null;
    this.usageBaseline = null;
    this.reportedContextWindow = undefined;

    this.replaying = false;
    this._replayDone = null;
    this._inflightPromptId = null;
    this._awaitingCancelAck = null;
    this._cancelAckWake = null;
    this._lastCancelAt = 0;
    this._lastCancelAckAt = 0;
    this._v2TurnActive = false;
    this._v2Idle = undefined;
    this._updateHandler = null;
    this._onPermission = undefined;
    this.onSessionEvent = undefined;
    this.backgroundJobs = null;

    this.idleToolGraceMs = Number.isFinite(config.idleToolGraceMs) ? Math.max(0, Number(config.idleToolGraceMs)) : 1_500;
    this.idleQuietMs = Number.isFinite(config.idleQuietMs) ? Math.max(0, Number(config.idleQuietMs)) : 200;
    this.idleToolFallbackMs = Number.isFinite(config.idleToolFallbackMs) ? Math.max(0, Number(config.idleToolFallbackMs)) : 15_000;
    this.cancelAckGraceMs = Number.isFinite(config.cancelAckGraceMs) ? Math.max(0, Number(config.cancelAckGraceMs)) : CANCEL_ACK_GRACE_MS;
    this.postCancelSettleMs = Number.isFinite(config.postCancelSettleMs)
      ? Math.max(0, Number(config.postCancelSettleMs))
      : (this.agentId === "codebuddy" ? CODEBUDDY_POST_CANCEL_SETTLE_MS : 0);
    this.postCancelRetryDelaysMs = Array.isArray(config.postCancelRetryDelaysMs)
      ? config.postCancelRetryDelaysMs.filter((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)
      : POST_CANCEL_RETRY_DELAYS_MS;
    this.permissionTimeoutMs = Number.isFinite(config.permissionTimeoutMs)
      ? Math.max(0, Number(config.permissionTimeoutMs))
      : DEFAULT_PERMISSION_TIMEOUT_MS;

    this.onCatalog = typeof hooks.onCatalog === "function" ? hooks.onCatalog : undefined;
    this.onContextWindow = typeof hooks.onContextWindow === "function" ? hooks.onContextWindow : undefined;
    this.onAvailableCommands = typeof hooks.onAvailableCommands === "function" ? hooks.onAvailableCommands : undefined;
    this.sessionStore = isObject(hooks.sessionStore) ? hooks.sessionStore : undefined;
    this.availableCommands = null;
    this._commandsWaiters = [];
  }

  #isRootSession(sessionId) {
    return !sessionId || !this.sessionId || sessionId === this.sessionId;
  }

  #resolveCommandWaiters() {
    if (this._commandsWaiters.length === 0) return;
    const list = this._commandsWaiters.splice(0);
    for (const wake of list) {
      try { wake(); } catch {}
    }
  }

  async openSession(cwd, { waitForCommandsMs = 0 } = {}) {
    const workspace = await assertWorkspace(cwd);
    const result = await this.#ensureSession(workspace, { resume: false, persist: false });
    const grace = Number.isFinite(waitForCommandsMs) ? Math.max(0, Number(waitForCommandsMs)) : 0;
    if (grace > 0 && this.availableCommands === null && !this.exited) {
      await new Promise((resolve) => {
        let timer;
        const done = () => {
          if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
          const idx = this._commandsWaiters.indexOf(done);
          if (idx >= 0) this._commandsWaiters.splice(idx, 1);
          resolve();
        };
        this._commandsWaiters.push(done);
        timer = setTimeout(done, grace);
        if (typeof timer.unref === "function") timer.unref();
      });
    }
    return result;
  }

  async prompt(input, cwd, hooks = {}) {
    const prompt = asAcpPromptInput(input);
    if (!acpPromptHasContent(prompt)) {
      throw new WorkspaceError("text-required", "prompt text or image is required");
    }
    const signal = hooks.signal;
    if (this.busy) {
      const started = Date.now();
      while (this.busy && Date.now() - started < CANCEL_WAIT_MS) {
        if (signal !== undefined && signal.aborted) {
          throw Object.assign(new Error("cancelled"), { code: "cancelled" });
        }
        await sleep(50);
      }
      if (this.busy) throw new WorkspaceError("busy", "a turn is already in progress");
    }
    this.busy = true;

    let workspace;
    try {
      workspace = await assertWorkspace(cwd);
    } catch (err) {
      this.busy = false;
      throw err;
    }

    const onEvent = typeof hooks.onEvent === "function" ? hooks.onEvent : () => {};
    const onAbort = () => this.#cancelWaiters("cancelled");

    if (signal !== undefined) {
      if (signal.aborted) {
        this.#rejectPermissions();
        this.busy = false;
        throw Object.assign(new Error("cancelled"), { code: "cancelled" });
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      this.lastActivityAt = Date.now();
      await this.#ensureSession(workspace, { resume: true, persist: true, signal });
      const model = trimmed(hooks.model);
      if (model !== "") await this.setModel(model);
      const effort = trimmed(hooks.reasoningEffort);
      if (effort !== "") await this.setThoughtLevel(effort);

      onEvent({ type: "user", sessionId: this.sessionId, text: promptPreview(prompt) });
      const wasPostCancelPrompt = this._lastCancelAt > 0 && Date.now() - this._lastCancelAt < POST_CANCEL_RETRY_WINDOW_MS;
      if (this.postCancelSettleMs > 0 && this._lastCancelAt > 0) {
        const anchor = Math.max(this._lastCancelAt, this._lastCancelAckAt || 0);
        const remaining = this.postCancelSettleMs - (Date.now() - anchor);
        if (remaining > 0) await this.#waitInterruptible(remaining, signal);
      }
      let stopReason = "end_turn";
      let cancelRetry = 0;
      let lastEmittedActivity = false;
      while (true) {
        let emittedActivity = false;
        const wrappedOnEvent = (ev) => {
          if (ev && ACTIVITY_EVENT_TYPES.has(ev.type)) emittedActivity = true;
          onEvent(ev);
        };
        stopReason = await this.#runTurn(prompt, wrappedOnEvent, signal);
        lastEmittedActivity = emittedActivity;
        const stopLower = trimmed(stopReason).toLowerCase();
        const spuriousCancel = (stopLower === "cancelled" || stopLower === "canceled")
          && !(signal && signal.aborted)
          && !emittedActivity
          && wasPostCancelPrompt
          && cancelRetry < this.postCancelRetryDelaysMs.length;
        if (!spuriousCancel) break;
        const delay = this.postCancelRetryDelaysMs[cancelRetry++];
        if (delay > 0) await this.#waitInterruptible(delay, signal);
      }
      const settledStop = trimmed(stopReason).toLowerCase();
      if (
        (settledStop === "cancelled" || settledStop === "canceled")
        && this.agentId === "codebuddy"
        && !(signal && signal.aborted)
        && lastEmittedActivity
        && wasPostCancelPrompt
      ) {
        // CodeBuddy ACP can stamp a stale `stopReason: "cancelled"` on the
        // follow-up prompt after `session/cancel` even after completing the reply.
        stopReason = "end_turn";
      }
      if (trimmed(stopReason).toLowerCase() !== "cancelled" && trimmed(stopReason).toLowerCase() !== "canceled") {
        this._lastCancelAt = 0;
        this._lastCancelAckAt = 0;
      }
      this.lastError = null;
      this.lastActivityAt = Date.now();
      onEvent({ type: "done", sessionId: this.sessionId, stopReason });
      return { stopReason };
    } catch (err) {
      if (isCancelledError(err, signal)) {
        this.lastError = null;
        onEvent({ type: "done", sessionId: this.sessionId, stopReason: "cancelled" });
        throw err;
      }
      const message = redact(err && err.message ? err.message : String(err));
      this.lastError = message;
      onEvent({ type: "error", sessionId: this.sessionId, message });
      throw err;
    } finally {
      if (signal !== undefined) signal.removeEventListener("abort", onAbort);
      this.busy = false;
    }
  }

  /**
   * Cancel a specific announced child subagent when it advertised `capabilities.cancel`.
   */
  cancelChildSession(childSessionId) {
    const id = trimmed(childSessionId);
    if (id === "") return false;
    const info = this.childSessions.get(id);
    if (!info || !info.cancellable) return false;
    try {
      this.#notify("session/cancel", { sessionId: id });
      return true;
    } catch {
      return false;
    }
  }

  async resolvePermission({ id, decision, optionId, answers } = {}) {
    const key = typeof id === "string" ? id : "";
    const entry = this.permissions.get(key);
    if (!entry) {
      const prev = this.permissionOutcomes.get(key);
      if (prev !== undefined) return { ...prev, late: true };
      throw new WorkspaceError("permission-missing", "no pending permission request");
    }
    if (entry.view && entry.view.questionProtocol === "codebuddy-ext") {
      const isCancel = decision === "cancel" || decision === "cancelled" || !isObject(answers) || Object.keys(answers).length === 0;
      if (isCancel) {
        entry.settle({ outcome: "cancelled" });
        return { outcome: "cancelled" };
      }
      entry.settle({ outcome: "submitted", answers });
      return { outcome: "submitted", answers };
    }
    if (entry.view && entry.view.questionProtocol === "codebuddy") {
      const cbSessionId = entry.view.sessionId || this.sessionId || "";
      const cbToolCallId = entry.view.toolCallId || "";
      const isCancel = decision === "cancel" || decision === "cancelled";
      if (cbSessionId !== "" && cbToolCallId !== "") {
        const params = isCancel
          ? { sessionId: cbSessionId, toolCallId: cbToolCallId, decision: "deny" }
          : {
              sessionId: cbSessionId,
              toolCallId: cbToolCallId,
              decision: "allow",
              ...(isObject(answers) ? { answers } : {})
            };
        try {
          await this.#request("_codebuddy.ai/resolveInterruption", params, 5_000);
        } catch {}
      }
      if (isCancel) {
        entry.settle(cancelledOutcome());
        return { outcome: "cancelled" };
      }
      const chosen = optionForDecision(entry.view.options, decision, optionId)
        || pickAllowOptionId(entry.view.options);
      if (chosen === undefined) {
        entry.settle(cancelledOutcome());
        return { outcome: "cancelled" };
      }
      const result = selectedOutcome(chosen);
      if (isObject(answers)) result.answers = answers;
      entry.settle(result);
      return { outcome: "selected", optionId: chosen, answers: result.answers };
    }
    if (decision === "cancel" || decision === "cancelled") {
      entry.settle(cancelledOutcome());
      return { outcome: "cancelled" };
    }
    const chosen = optionForDecision(entry.view.options, decision, optionId);
    if (chosen === undefined) throw new WorkspaceError("permission-option", "unknown permission option");
    const result = selectedOutcome(chosen);
    if (isObject(answers)) result.answers = answers;
    entry.settle(result);
    return { outcome: "selected", optionId: chosen, answers: result.answers };
  }

  async resolveElicitation({ id, reply, decision } = {}) {
    const key = typeof id === "string" ? id : "";
    const entry = this.elicitations.get(key);
    if (!entry) throw new WorkspaceError("elicitation-missing", "no pending elicitation request");
    let payload = reply;
    if (decision === "cancel" || decision === "cancelled") payload = undefined;
    else if (decision === "decline" || reply === "decline") payload = "decline";
    const { response } = answerForm(entry.form, payload);
    entry.settle(response);
    return response;
  }

  async setModel(modelId) {
    const id = trimmed(modelId);
    if (!isWellFormedModelId(id) || id === DUMMY_MODEL) return false;
    if (!this.sessionId) throw new WorkspaceError("session-missing", "no ACP session is open");
    if (this.currentModelId === id) return false;

    const applyResult = (result) => {
      const parsed = parseModelCatalog(result);
      const confirmed = parsed.currentId || id;
      if (!parsed.currentId) parsed.currentId = confirmed;
      this.currentModelId = confirmed;
      this.#applyThoughtLevel(parsed.thoughtLevel ?? parseThoughtLevel(result));
      this.#emitCatalog(parsed);
    };

    const useSetModel = this.modelSwitchMethod === "session/set_model" || this.configOptionSupported === false;
    if (!useSetModel) {
      try {
        const result = await this.#request("session/set_config_option", this.#configOptionParams("model", id));
        this.modelSwitchMethod = "session/set_config_option";
        this.configOptionSupported = true;
        this.lastActivityAt = Date.now();
        applyResult(result);
        return true;
      } catch (err) {
        if (!isMethodNotFound(err)) throw err;
        this.modelSwitchMethod = "session/set_model";
        this.configOptionSupported = false;
      }
    }

    const result = await this.#request("session/set_model", { sessionId: this.sessionId, model: id });
    this.modelSwitchMethod = "session/set_model";
    this.lastActivityAt = Date.now();
    applyResult(result);
    return true;
  }

  async setThoughtLevel(effortId) {
    const value = trimmed(effortId);
    if (value === "") return false;
    if (!this.sessionId) throw new WorkspaceError("session-missing", "no ACP session is open");
    if (this.currentThoughtLevel === value) return false;
    if (this.configOptionSupported === false) return false;
    if (this.generation === 2 && !this.thoughtConfigSeen) return false;

    const configId = this.thoughtConfigId || "thought_level";
    try {
      const result = await this.#request("session/set_config_option", this.#configOptionParams(configId, value));
      this.configOptionSupported = true;
      const parsed = parseModelCatalog(result);
      this.#applyThoughtLevel(parsed.thoughtLevel ?? parseThoughtLevel(result), value);
      this.#emitCatalog(parsed);
      return true;
    } catch (err) {
      if (!isMethodNotFound(err)) throw err;
      this.configOptionSupported = false;
      return false;
    }
  }

  #traceWire(direction, payload) {
    if (!this.debugTrace) return;
    try {
      const dir = join(homedir(), ".dsh", "dsh-acp-client");
      if (!this._traceDirReady) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        this._traceDirReady = true;
      }
      const safeId = (this.dshSessionId || "default").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80);
      const file = join(dir, `trace-${safeId}.jsonl`);
      const line = JSON.stringify({ ts: Date.now(), dir: direction, agent: this.agentId, payload }) + "\n";
      appendFileSync(file, line, { encoding: "utf8", mode: 0o600 });
    } catch {}
  }

  terminalOutputOf(sessionId, terminalId) {
    const sid = trimmed(sessionId) || this.sessionId || "";
    const tid = trimmed(terminalId);
    if (tid === "") return "";
    const state = this.terminals.get(`${sid}::${tid}`) || this.terminals.get(`${this.sessionId || ""}::${tid}`);
    return state && typeof state.output === "string" ? state.output : "";
  }

  /**
   * Stop one background item the agent listed. Sends the ACP cancel only when
   * that item currently advertises it. The call returns once the request is
   * written; the job settles when the agent reports the item finished.
   */
  cancelBackground(target) {
    if (!isObject(target) || target.cancellable !== true || this.exited) return false;
    const id = trimmed(target.id);
    if (id === "") return false;
    const proto = trimmed(target.cancelProtocol);
    try {
      if (proto === "codebuddy" || (target.type === "terminal" && this.agentId === "codebuddy")) {
        const sessionId = trimmed(target.sessionId) || this.sessionId;
        if (!sessionId) return false;
        void this.#request("_codebuddy.ai/session/cancelBackgroundTask", { sessionId, terminalId: id }).catch(() => {});
        return true;
      }
      if (proto === "grok" || target.type === "grok_task") {
        const sessionId = trimmed(target.sessionId) || this.sessionId;
        if (!sessionId) return false;
        void this.#request("_x.ai/task/kill", { sessionId, taskId: id }).catch(() => {});
        return true;
      }
      if (proto === "claude_async_task" || target.type === "async_task") {
        const sessionId = trimmed(target.sessionId) || this.sessionId;
        if (!sessionId) return false;
        void this.#request("_session/async_task/stop", { sessionId, asyncTaskId: id }).catch(() => {});
        return true;
      }
      if (target.type === "terminal") {
        const sessionId = trimmed(target.sessionId) || this.sessionId;
        if (!sessionId) return false;
        void this.#request("terminal/cancel", { sessionId, terminalId: id }).catch(() => {});
        return true;
      }
      if (target.type === "tool_call") {
        const sessionId = trimmed(target.sessionId) || this.sessionId;
        if (!sessionId) return false;
        void this.#request("tool_call/cancel", { sessionId, toolCallId: id }).catch(() => {});
        return true;
      }
      if (target.type === "subagent") {
        this.#notify("session/cancel", { sessionId: id });
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  dispose() {
    try { if (this.backgroundJobs && typeof this.backgroundJobs.close === "function") this.backgroundJobs.close("session closed"); } catch {}
    this.backgroundJobs = null;
    this.onSessionEvent = undefined;
    this.#cancelWaiters("disposed", { notify: false });
    // Graceful ACP v2 session/close (best-effort, non-blocking) before SIGTERM.
    if (this.generation === 2 && this.sessionId && this.child && !this.exited) {
      try {
        this.#write({ jsonrpc: "2.0", id: this.nextId++, method: "session/close", params: { sessionId: this.sessionId } });
      } catch {}
    }
    this.#killChild();
  }

  #configOptionParams(configId, value) {
    const params = { sessionId: this.sessionId, configId };
    if (this.generation === 2) params.type = "id";
    params.value = value;
    return params;
  }

  #applyThoughtLevel(thought, fallbackValue) {
    if (isObject(thought)) {
      if (thought.id) {
        this.thoughtConfigId = thought.id;
        this.thoughtConfigSeen = true;
      }
      if (thought.currentValue) this.currentThoughtLevel = thought.currentValue;
      else if (trimmed(fallbackValue) !== "") this.currentThoughtLevel = trimmed(fallbackValue);
      return;
    }
    if (trimmed(fallbackValue) !== "") this.currentThoughtLevel = trimmed(fallbackValue);
  }

  #clearCancelAck() {
    if (this._awaitingCancelAck !== null && this._lastCancelAt > 0) {
      this._lastCancelAckAt = Date.now();
    }
    this._awaitingCancelAck = null;
    if (this._cancelAckWake !== null) {
      const fn = this._cancelAckWake;
      this._cancelAckWake = null;
      try { fn(); } catch {}
    }
  }

  async #waitInterruptible(ms, signal) {
    if (ms <= 0) return;
    if (signal && signal.aborted) {
      throw Object.assign(new Error("cancelled"), { code: "cancelled" });
    }
    await new Promise((resolve, reject) => {
      let timer;
      let onAbort;
      const cleanup = () => {
        if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
        if (onAbort && signal) {
          try { signal.removeEventListener("abort", onAbort); } catch {}
          onAbort = undefined;
        }
      };
      onAbort = () => {
        cleanup();
        reject(Object.assign(new Error("cancelled"), { code: "cancelled" }));
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        cleanup();
        resolve();
      }, ms);
      if (typeof timer.unref === "function") timer.unref();
    });
  }

  async #ensureSession(workspace, { resume = false, persist = false, signal } = {}) {
    if (this.child !== null && !this.exited && this._awaitingCancelAck !== null) {
      if (signal && signal.aborted) {
        throw Object.assign(new Error("cancelled"), { code: "cancelled" });
      }
      if (this.cancelAckGraceMs > 0) {
        await new Promise((resolve) => {
          let timer;
          let onAbort;
          const done = () => {
            if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
            if (onAbort && signal) {
              try { signal.removeEventListener("abort", onAbort); } catch {}
              onAbort = undefined;
            }
            if (this._cancelAckWake === done) this._cancelAckWake = null;
            resolve();
          };
          this._cancelAckWake = done;
          if (signal) {
            onAbort = () => done();
            signal.addEventListener("abort", onAbort, { once: true });
          }
          if (this._awaitingCancelAck === null || this.exited) {
            done();
            return;
          }
          timer = setTimeout(done, this.cancelAckGraceMs);
          if (typeof timer.unref === "function") timer.unref();
        });
      }
      if (signal && signal.aborted) {
        throw Object.assign(new Error("cancelled"), { code: "cancelled" });
      }
      if (this._awaitingCancelAck !== null && !this.exited) this.#killChild();
    }
    if (this.child !== null && !this.exited && this.cwd === workspace && this.sessionId) {
      return this.sessionResult;
    }

    const saved = resume && this.sessionStore && typeof this.sessionStore.get === "function"
      ? this.sessionStore.get(this.dshSessionId, this.agentId)
      : undefined;

    if (this.child !== null) this.#killChild();
    await this.#spawn(workspace);

    const init = await this.#request("initialize", initializeParams(this.agentId), INIT_TIMEOUT_MS);
    const negotiated = negotiateInitialize(init);
    this.generation = negotiated.generation;
    this.loadSessionSupported = negotiated.loadSession;
    this.sessionResumeMethod = negotiated.resumeMethod;
    this.normalizer.reset();
    this.childSessions.clear();
    this.terminals.clear();
    this.pendingUpdates.clear();
    this.replayCompleted.clear();

    const canResume = Boolean(
      resume
      && saved
      && saved.startFresh !== true
      && saved.acpSessionId
      && this.loadSessionSupported
      && (saved.cwd === "" || saved.cwd === workspace)
    );

    if (canResume) {
      this.replaying = true;
      this.replayCompleted.clear();
      const replayDone = deferred();
      this._replayDone = replayDone;
      // Set root sessionId before resume so root vs child replay_complete can be distinguished.
      this.sessionId = saved.acpSessionId;
      const reqId = this.nextId;
      this.pendingUpdates.begin(reqId);
      try {
        const method = this.sessionResumeMethod === "session/resume" ? "session/resume" : "session/load";
        const loaded = await this.#request(method, {
          sessionId: saved.acpSessionId,
          cwd: workspace,
          mcpServers: this.mcpServers
        }, INIT_TIMEOUT_MS);
        this.cwd = workspace;
        const staged = this.pendingUpdates.take(reqId, saved.acpSessionId);
        for (const p of staged) this.#dispatchSessionUpdate(p, { fromStaging: true });
        if (this.replaying && REPLAY_GRACE_MS > 0) {
          let timer;
          await Promise.race([
            replayDone.promise,
            new Promise((resolve) => {
              timer = setTimeout(resolve, REPLAY_GRACE_MS);
              if (typeof timer.unref === "function") timer.unref();
            })
          ]);
          if (timer !== undefined) clearTimeout(timer);
        }
        this.replaying = false;
        if (this._replayDone === replayDone) this._replayDone = null;
        this.usageBaseline = null;
        this.permissionOutcomes.clear();
        const result = isObject(loaded) ? loaded : { sessionId: saved.acpSessionId };
        if (!result.sessionId) result.sessionId = saved.acpSessionId;
        this.sessionResult = result;
        this.#applyAvailableCommands(result);
        const parsed = parseModelCatalog(result);
        if (parsed.currentId) this.currentModelId = parsed.currentId;
        this.#applyThoughtLevel(parsed.thoughtLevel ?? parseThoughtLevel(result));
        this.#emitCatalog(parsed);
        if (persist && this.sessionStore && typeof this.sessionStore.save === "function") {
          this.sessionStore.save(this.dshSessionId, this.agentId, { acpSessionId: this.sessionId, cwd: workspace });
        }
        return result;
      } catch (err) {
        this.pendingUpdates.finish(reqId);
        this.replaying = false;
        if (this._replayDone === replayDone) this._replayDone = null;
        if (this.sessionStore && typeof this.sessionStore.markFresh === "function") {
          this.sessionStore.markFresh(this.dshSessionId, this.agentId);
        }
        try { this.#killChild(); } catch {}
        throw new SessionLoadError(redact(err && err.message ? err.message : String(err)), {
          agentName: this.loginName,
          cause: err
        });
      }
    }

    const createReqId = this.nextId;
    this.pendingUpdates.begin(createReqId);
    let created;
    try {
      created = await this.#request("session/new", { cwd: workspace, mcpServers: this.mcpServers }, INIT_TIMEOUT_MS);
    } catch (err) {
      this.pendingUpdates.finish(createReqId);
      throw err;
    }
    const sessionId = trimmed(created && created.sessionId);
    if (sessionId === "") {
      this.pendingUpdates.finish(createReqId);
      throw new Error("agent did not return a sessionId");
    }
    this.sessionId = sessionId;
    this.cwd = workspace;
    const staged = this.pendingUpdates.take(createReqId, sessionId);
    for (const p of staged) this.#dispatchSessionUpdate(p, { fromStaging: true });
    this.usageBaseline = null;
    this.permissionOutcomes.clear();
    this.sessionResult = created;
    this.#applyAvailableCommands(created);
    const parsed = parseModelCatalog(created);
    if (parsed.currentId) this.currentModelId = parsed.currentId;
    this.#applyThoughtLevel(parsed.thoughtLevel ?? parseThoughtLevel(created));
    this.#emitCatalog(parsed);
    if (persist && this.sessionStore && typeof this.sessionStore.save === "function") {
      this.sessionStore.save(this.dshSessionId, this.agentId, { acpSessionId: sessionId, cwd: workspace });
    }
    return created;
  }

  #noteContext(update, record) {
    const viewed = readUsageUpdate(update);
    if (!viewed) return;
    const meta = isObject(update && update._meta) ? update._meta : null;
    if (viewed.size !== undefined) {
      this.reportedContextWindow = viewed.size;
      const modelId = trimmed(this.currentModelId) || trimmed(meta && meta.model);
      if (this.onContextWindow) {
        try { this.onContextWindow(viewed.size, modelId); } catch {}
      }
    }
    if (typeof record === "function") {
      const reqUsage = meta ? readRequestUsage(meta.usage) : null;
      if (reqUsage !== null) record({ type: "step_usage", sessionId: this.sessionId, usage: reqUsage });
      record({ type: "context", sessionId: this.sessionId, used: viewed.used, size: viewed.size });
    }
  }

  #notePromptUsage(result, record) {
    const extracted = extractPromptUsage(result, this.agentId);
    if (!extracted) return;
    const settled = settleUsage(this.usageBaseline, extracted.raw, {
      perTurn: extracted.perTurn,
      subtractFoldedCache: extracted.subtractFoldedCache,
      forceSubtractFoldedCache: extracted.forceSubtractFoldedCache
    });
    this.usageBaseline = settled.baseline;
    if (extracted.occupancy !== undefined) {
      record({ type: "context", sessionId: this.sessionId, used: extracted.occupancy });
    }
    if (settled.sample !== null) {
      record({
        type: "usage",
        sessionId: this.sessionId,
        usage: settled.sample,
        singleRequest: extracted.singleRequest === true
      });
    }
  }

  #noteStateUsage(usage, record) {
    if (!isObject(usage)) return;
    const settled = settleUsage(this.usageBaseline, usage, { perTurn: true });
    if (settled.sample !== null) {
      record({ type: "usage", sessionId: this.sessionId, usage: settled.sample, singleRequest: false });
    }
  }

  async #runTurn(prompt, record, signal) {
    if (signal !== undefined && signal.aborted) {
      this.#rejectPermissions();
      throw Object.assign(new Error("cancelled"), { code: "cancelled" });
    }

    let stopReason = "end_turn";
    let v2Idle;
    let idleTimer;
    let toolFallbackTimer;
    let turnStarted = false;
    let pendingIdleReason;
    // Root-only open tools: child session tools and backgrounded items MUST NOT block root idle.
    const rootOpenTools = new Set();
    const rootBackgroundIds = new Set();

    const clearQuietTimer = () => {
      if (idleTimer !== undefined) { clearTimeout(idleTimer); idleTimer = undefined; }
    };
    const clearFallbackTimer = () => {
      if (toolFallbackTimer !== undefined) { clearTimeout(toolFallbackTimer); toolFallbackTimer = undefined; }
    };
    const clearIdleTimers = () => { clearQuietTimer(); clearFallbackTimer(); };

    const settleIdle = (reason) => {
      clearQuietTimer();
      if (rootOpenTools.size > 0) {
        if (toolFallbackTimer === undefined && this.idleToolFallbackMs > 0) {
          toolFallbackTimer = setTimeout(() => {
            toolFallbackTimer = undefined;
            if (v2Idle && !v2Idle.settled) v2Idle.resolve(reason);
          }, this.idleToolFallbackMs);
          if (typeof toolFallbackTimer.unref === "function") toolFallbackTimer.unref();
        } else if (this.idleToolFallbackMs === 0 && v2Idle && !v2Idle.settled) {
          v2Idle.resolve(reason);
        }
        return;
      }
      clearFallbackTimer();
      if (v2Idle && !v2Idle.settled) v2Idle.resolve(reason);
    };

    const considerIdle = (reason) => {
      pendingIdleReason = reason;
      clearIdleTimers();
      const wait = rootOpenTools.size === 0 ? this.idleQuietMs : this.idleToolGraceMs;
      if (wait === 0) {
        settleIdle(reason);
        return;
      }
      idleTimer = setTimeout(() => settleIdle(reason), wait);
      if (typeof idleTimer.unref === "function") idleTimer.unref();
    };

    if (this.generation === 2) {
      v2Idle = deferred();
      v2Idle.promise.catch(() => {});
      this._v2Idle = v2Idle;
    }

    const onUpdate = (params) => {
      const { sessionId: updateSessionId, update } = unwrapUpdateParams(params);
      const effectiveSid = updateSessionId || this.sessionId || "";
      const isRoot = this.#isRootSession(updateSessionId);
      const rawKind = typeof (update && update.sessionUpdate) === "string" ? update.sessionUpdate : "";

      if (rawKind === "replay_complete") {
        if (effectiveSid !== "") this.replayCompleted.add(effectiveSid);
        if (isRoot) this.replaying = false;
        record({ type: "replay_complete", sessionId: effectiveSid });
        return;
      }

      // Per-session replay guard (Zed acp.rs): while replaying, drop historical conversation
      // and historical child state snapshots until each session finishes its own replay.
      const isSessionReplaying = this.replaying && !this.replayCompleted.has(effectiveSid);
      if (isRoot && isSessionReplaying && isReplayConversationUpdate(rawKind)) return;
      if (isRoot && (rawKind === "user_message" || rawKind === "user_message_chunk")) {
        turnStarted = true;
        return;
      }

      let nextUpdate = update;
      if (this.generation === 2 && rawKind !== "state_update" && rawKind !== "usage_update") {
        const folded = this.normalizer.normalize(effectiveSid, update);
        if (folded.length === 0) return;
        nextUpdate = folded[0];
      }

      const viewed = parseSessionUpdate(nextUpdate);
      const kind = viewed.kind || (typeof (nextUpdate && nextUpdate.sessionUpdate) === "string" ? nextUpdate.sessionUpdate : "");

      // STRICT sessionId demux for state_update!
      if (kind === "state_update") {
        const parsed = isObject(viewed.parsed) ? viewed.parsed : update;
        const state = parsed.state;
        const stop = trimmed(parsed.stopReason);
        if (!isRoot) {
          // Zed acp.rs: ignore historical child state snapshots during replay.
          if (isSessionReplaying) return;
          // Child session state_update NEVER resolves root turn!
          const status = normalizeSubagentStatus({ state, stopReason: stop }) || "running";
          const error = isObject(parsed.error)
            ? trimmed(parsed.error.message)
            : (trimmed(parsed.error) || trimmed(parsed.message));
          record({
            type: "subagent_state",
            sessionId: updateSessionId,
            status,
            state: typeof state === "string" ? state : "",
            ...(stop !== "" ? { stopReason: stop } : {}),
            ...(error !== "" ? { error } : {})
          });
          return;
        }
        if (Array.isArray(update && update.background)) {
          rootBackgroundIds.clear();
          for (const item of update.background) {
            if (!isObject(item)) continue;
            const bgId = trimmed(item.terminalId) || trimmed(item.toolCallId);
            if (bgId !== "") {
              rootBackgroundIds.add(bgId);
              rootOpenTools.delete(bgId);
            }
          }
          if (rootOpenTools.size === 0 && pendingIdleReason !== undefined) {
            considerIdle(pendingIdleReason);
          }
        }
        const stateUsage = (isObject(parsed.usage) ? parsed.usage : null)
          || (isObject(update && update.usage) ? update.usage : null);
        if (state === "idle" && v2Idle !== undefined) {
          if (!turnStarted && stop === "") return;
          if (stateUsage !== null) this.#noteStateUsage(stateUsage, record);
          considerIdle(stop || "end_turn");
          return;
        }
        if (state && state !== "idle") {
          turnStarted = true;
          clearIdleTimers();
        }
        return;
      }

      // STRICT sessionId demux for usage_update!
      if (kind === "usage_update") {
        if (isRoot) this.#noteContext(update, record);
        return;
      }

      // Grok reports live single-request context occupancy on params._meta.totalTokens
      // instead of emitting usage_update notifications.
      if (isRoot && !isSessionReplaying && this.agentId === "grok") {
        const metaTotal = params && isObject(params._meta) ? params._meta.totalTokens : undefined;
        if (typeof metaTotal === "number" && Number.isFinite(metaTotal) && metaTotal > 0) {
          record({ type: "context", sessionId: this.sessionId, used: Math.round(metaTotal) });
        }
      }

      const event = eventFromParsed(viewed);
      if (!event) return;

      event.sessionId = effectiveSid;
      const meta = collectMeta(
        params && params._meta,
        update && update._meta,
        nextUpdate && nextUpdate._meta,
        update && isObject(update.toolCall) ? update.toolCall._meta : null
      );
      if (meta) {
        event._meta = meta;
        const parentCallId = extractParentToolCallId(meta);
        if (parentCallId !== "") event.parentToolCallId = parentCallId;
      }

      // Track ACP v2 terminal_update / terminal_output_chunk (T3 runtimeModel.ts).
      if (event.type === "terminal") {
        const key = `${effectiveSid}::${event.terminalId}`;
        const nextTerm = applyTerminalUpdate(this.terminals.get(key), event.raw);
        this.terminals.set(key, nextTerm);
        record({
          type: "terminal",
          sessionId: effectiveSid,
          terminalId: event.terminalId,
          command: nextTerm.command,
          output: nextTerm.output,
          exitStatus: nextTerm.exitStatus
        });
        return;
      }

      // Zed acp.rs: during parent replay, historical subagent_update state & capabilities
      // are never live — strip them before forwarding.
      if (event.type === "subagent" && event.childSessionId) {
        if (isSessionReplaying) {
          delete event.status;
          event.hasState = false;
          delete event.cancellable;
          event.hasCapabilities = false;
        } else if (event.hasCapabilities) {
          this.childSessions.set(event.childSessionId, { cancellable: event.cancellable === true });
        } else if (!this.childSessions.has(event.childSessionId)) {
          this.childSessions.set(event.childSessionId, { cancellable: false });
        }
      }

      // Enrich tool events that reference an ACP terminal with its accumulated output.
      if (event.type === "tool" && Array.isArray(event.content)) {
        const enriched = [];
        for (const item of event.content) {
          enriched.push(item);
          if (isObject(item) && item.type === "terminal" && trimmed(item.terminalId) !== "") {
            const termOut = this.terminalOutputOf(effectiveSid, item.terminalId);
            if (termOut !== "") enriched.push({ type: "content", content: { type: "text", text: termOut } });
          }
        }
        event.content = enriched;
      }

      // Only root-owned foreground tools gate root idle; backgrounded items must not block it.
      if (event.type === "tool" && isRoot && !event.parentToolCallId) {
        const callId = trimmed(event.toolCallId);
        if (callId !== "") {
          const before = rootOpenTools.size;
          if (TERMINAL_TOOL_STATUS.has(event.status) || rootBackgroundIds.has(callId)) rootOpenTools.delete(callId);
          else rootOpenTools.add(callId);
          if (rootOpenTools.size === 0 && pendingIdleReason !== undefined) {
            considerIdle(pendingIdleReason);
          } else if (rootOpenTools.size > before) {
            clearQuietTimer();
          }
        }
      }

      record(event);
    };

    this._updateHandler = onUpdate;
    this._onPermission = (event) => record(event);

    const onAbort = () => clearIdleTimers();
    if (signal !== undefined) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      const promptId = this.nextId;
      this._inflightPromptId = promptId;
      if (this.generation === 2) this._v2TurnActive = true;

      const result = await this.#request("session/prompt", {
        sessionId: this.sessionId,
        prompt
      });
      if (this._inflightPromptId === promptId) this._inflightPromptId = null;
      if (result && typeof result.stopReason === "string") stopReason = result.stopReason;
      this.#notePromptUsage(result, record);

      if (this.generation === 2 && v2Idle !== undefined) {
        stopReason = await v2Idle.promise;
      }
      this._v2TurnActive = false;
      this.#clearCancelAck();
      return stopReason;
    } finally {
      clearIdleTimers();
      this._inflightPromptId = null;
      this._v2TurnActive = false;
      if (this._v2Idle === v2Idle) this._v2Idle = undefined;
      this.#rejectPermissions();
      this._updateHandler = null;
      this._onPermission = undefined;
      if (signal !== undefined) signal.removeEventListener("abort", onAbort);
    }
  }

  async #spawn(workspace) {
    const env = agentEnv(process.env, this.env);
    let child;
    try {
      child = spawn(this.command, this.args, {
        cwd: workspace,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true
      });
    } catch (err) {
      throw new Error(explainAgentError(err, this.command, this.loginName));
    }

    this.child = child;
    this.exited = false;
    this._spawnFailure = "";
    this.stderr = new StderrRing(redact);
    this.writer = child.stdin;

    child.stdin.on("error", (err) => {
      this.lastError = redact(`stdin: ${err && err.message ? err.message : err}`);
    });

    const decoder = new FrameDecoder((msg) => this.#onMessage(msg), {
      maxFrameBytes: MAX_FRAME_BYTES,
      onOverflow: (reason) => {
        this.lastError = redact(`stdout: ${reason}`);
        try { this.#killChild(); } catch {}
      },
      onError: (err) => {
        this.lastError = redact(`message handler: ${err && err.message ? err.message : err}`);
      }
    });

    child.stdout.on("data", (chunk) => decoder.push(chunk));
    child.stderr.on("data", (chunk) => this.stderr.push(chunk));

    let closed = false;
    const onClose = (code, signal) => {
      if (closed) return;
      closed = true;
      if (this.child !== null && this.child !== child) return;
      this.exited = true;
      const reason = formatProcessExit({
        code,
        signal,
        spawnFailure: this._spawnFailure,
        stderr: this.stderr.snippet()
      });
      if (this.busy || this.pending.size > 0) this.lastError = redact(reason);
      this.#rejectPermissions();
      const exited = Object.assign(new Error(reason), { code: "exited" });
      this.#rejectPending(exited);
      this.#clearCancelAck();
      this.#resolveCommandWaiters();
      if (this._v2Idle && !this._v2Idle.settled) this._v2Idle.reject(exited);
      this.sessionId = null;
      this.childSessions.clear();
      this.terminals.clear();
      this.pendingUpdates.clear();
      this.replayCompleted.clear();
      if (this.child === child) this.child = null;
      if (this.onTermination) {
        try { this.onTermination(exited); } catch {}
      }
    };

    child.once("error", (err) => {
      this._spawnFailure = explainAgentError(err, this.command, this.loginName);
      onClose(null, null);
    });
    child.once("exit", (code, signal) => onClose(code, signal));
    child.once("close", (code, signal) => onClose(code, signal));
  }

  #dispatchSessionUpdate(params, { fromStaging = false } = {}) {
    if (!fromStaging && this.pendingUpdates.stage(params)) return;
    const { sessionId: updateSessionId, update } = unwrapUpdateParams(params);
    const effectiveSid = updateSessionId || this.sessionId || "";
    const isRoot = this.#isRootSession(updateSessionId);

    if (update && update.sessionUpdate === "replay_complete") {
      if (effectiveSid !== "") this.replayCompleted.add(effectiveSid);
      if (isRoot) {
        this.replaying = false;
        if (this._replayDone !== null) {
          this._replayDone.resolve();
          this._replayDone = null;
        }
      }
    }
    if (isRoot && this._awaitingCancelAck !== null && (this._awaitingCancelAck === "v2" || this.generation === 2) && update && update.sessionUpdate === "state_update" && update.state === "idle") {
      this.#clearCancelAck();
    }
    if (isRoot) {
      this.#applyCatalogUpdate(update);
      this.#applyAvailableCommands(update);
    }
    try {
      if (typeof this._updateHandler === "function") this._updateHandler(params);
    } finally {
      if (typeof this.onSessionEvent === "function") {
        try { this.onSessionEvent(params); } catch {}
      }
    }
  }

  #onMessage(message) {
    if (!isObject(message)) return;
    this.lastActivityAt = Date.now();
    this.#traceWire("in", message);

    if (Object.hasOwn(message, "id") && (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"))) {
      if (this._awaitingCancelAck !== null && message.id === this._awaitingCancelAck) {
        if (this.generation === 2 && !Object.hasOwn(message, "error")) {
          this._awaitingCancelAck = "v2";
        } else {
          this.#clearCancelAck();
        }
      }
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (Object.hasOwn(message, "error")) {
        const e = message.error;
        const text = isObject(e) ? `${e.code !== undefined ? e.code + ": " : ""}${e.message ?? "error"}` : "error";
        pending.reject(new Error(redact(text)));
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    const method = typeof message.method === "string" ? message.method : "";
    if (method === "session/update") {
      this.#dispatchSessionUpdate(message.params || {});
      return;
    }
    if (
      method === "_x.ai/task_backgrounded"
      || method === "_x.ai/task_completed"
      || method === "_x.ai/session_notification"
    ) {
      if (typeof this.onSessionEvent === "function") {
        try { this.onSessionEvent(message.params || {}); } catch {}
      }
      return;
    }

    if (method === "session/request_permission" && Object.hasOwn(message, "id")) {
      this.#onPermissionRequest(message.id, message.params || {});
      return;
    }
    if (method === "_codebuddy.ai/question" && Object.hasOwn(message, "id")) {
      this.#onCodeBuddyQuestionRequest(message.id, message.params || {});
      return;
    }
    if (method === "elicitation/create" && Object.hasOwn(message, "id")) {
      this.#onElicitationRequest(message.id, message.params || {});
      return;
    }
    if (method === "$/cancel_request") {
      this.#onCancelRequest(message.params || {});
      return;
    }
    if (Object.hasOwn(message, "id") && method !== "") {
      this.#write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } });
    }
  }

  #onPermissionRequest(rpcId, params) {
    const view = permissionView(params, String(rpcId));
    const id = `${this.connectionId}:perm:${String(rpcId)}`;
    const entry = {
      view,
      rpcId,
      timer: undefined,
      settle: (result, reason = "resolved") => {
        if (!this.permissions.has(id)) return;
        this.permissions.delete(id);
        if (entry.timer !== undefined) clearTimeout(entry.timer);
        const outcome = result && result.outcome && typeof result.outcome.outcome === "string"
          ? { outcome: result.outcome.outcome, optionId: result.outcome.optionId }
          : { outcome: "cancelled" };
        this.permissionOutcomes.set(id, outcome);
        while (this.permissionOutcomes.size > 256) {
          const oldest = this.permissionOutcomes.keys().next().value;
          if (oldest === undefined) break;
          this.permissionOutcomes.delete(oldest);
        }
        try { this.#respond(rpcId, result); } catch {}
        if (reason !== "resolved" && typeof this._onPermission === "function") {
          try { this._onPermission({ type: "interaction_closed", id, reason }); } catch {}
        }
      }
    };
    if (this.permissionTimeoutMs > 0) {
      entry.timer = setTimeout(() => { try { entry.settle(cancelledOutcome(), "timeout"); } catch {} }, this.permissionTimeoutMs);
      if (typeof entry.timer.unref === "function") entry.timer.unref();
    }
    this.permissions.set(id, entry);
    if (typeof this._onPermission === "function") {
      this._onPermission(permissionEvent(id, view));
    }
  }

  #onCodeBuddyQuestionRequest(rpcId, params) {
    const raw = isObject(params) ? params : {};
    const schema = isObject(raw.schema) ? raw.schema : {};
    const list = Array.isArray(schema.questions) ? schema.questions : [];
    const questions = list.map(normalizeQuestion).filter(Boolean);
    if (questions.length === 0) {
      try { this.#respond(rpcId, { outcome: "cancelled" }); } catch {}
      return;
    }
    const view = {
      sessionId: trimmed(raw.sessionId),
      title: "AskUserQuestion",
      description: "",
      toolCallId: trimmed(raw.toolCallId) || String(rpcId),
      toolCall: null,
      subject: null,
      options: [],
      questions,
      byIndex: false,
      questionProtocol: "codebuddy-ext"
    };
    const id = `${this.connectionId}:perm:${String(rpcId)}`;
    const entry = {
      view,
      rpcId,
      timer: undefined,
      settle: (result, reason = "resolved") => {
        if (!this.permissions.has(id)) return;
        this.permissions.delete(id);
        if (entry.timer !== undefined) clearTimeout(entry.timer);
        const wire = result && typeof result === "object" && typeof result.outcome === "string"
          ? result
          : { outcome: "cancelled" };
        this.permissionOutcomes.set(id, { outcome: wire.outcome });
        try { this.#respond(rpcId, wire); } catch {}
        if (reason !== "resolved" && typeof this._onPermission === "function") {
          try { this._onPermission({ type: "interaction_closed", id, reason }); } catch {}
        }
      }
    };
    if (this.permissionTimeoutMs > 0) {
      entry.timer = setTimeout(() => { try { entry.settle({ outcome: "cancelled" }, "timeout"); } catch {} }, this.permissionTimeoutMs);
      if (typeof entry.timer.unref === "function") entry.timer.unref();
    }
    this.permissions.set(id, entry);
    if (typeof this._onPermission === "function") {
      this._onPermission(permissionEvent(id, view));
    }
  }

  #onElicitationRequest(rpcId, params) {
    let form;
    try {
      form = formOf(params);
    } catch (err) {
      this.#write({
        jsonrpc: "2.0",
        id: rpcId,
        error: { code: -32602, message: redact(err && err.message ? err.message : "invalid elicitation params") }
      });
      return;
    }
    const id = `${this.connectionId}:elic:${String(rpcId)}`;
    const entry = {
      form,
      rpcId,
      timer: undefined,
      settle: (result, reason = "resolved") => {
        if (!this.elicitations.has(id)) return;
        this.elicitations.delete(id);
        if (entry.timer !== undefined) clearTimeout(entry.timer);
        try { this.#respond(rpcId, result); } catch {}
        if (reason !== "resolved" && typeof this._onPermission === "function") {
          try { this._onPermission({ type: "interaction_closed", id, reason }); } catch {}
        }
      }
    };
    if (this.permissionTimeoutMs > 0) {
      entry.timer = setTimeout(() => { try { entry.settle({ action: "cancel" }, "timeout"); } catch {} }, this.permissionTimeoutMs);
      if (typeof entry.timer.unref === "function") entry.timer.unref();
    }
    this.elicitations.set(id, entry);
    if (typeof this._onPermission === "function") {
      this._onPermission({
        type: "elicitation",
        id,
        sessionId: trimmed(params && params.sessionId),
        title: form.message || trimmed(params && params.message) || "需要填写表单",
        form
      });
    }
  }

  #onCancelRequest(params) {
    const reqId = params && Object.hasOwn(params, "requestId") ? params.requestId : undefined;
    if (reqId === undefined || reqId === null) return;
    for (const entry of [...this.permissions.values()]) {
      if (entry.rpcId === reqId || String(entry.rpcId) === String(reqId)) {
        try { entry.settle(cancelledOutcome(), "cancelled"); } catch {}
      }
    }
    for (const entry of [...this.elicitations.values()]) {
      if (entry.rpcId === reqId || String(entry.rpcId) === String(reqId)) {
        try { entry.settle({ action: "cancel" }, "cancelled"); } catch {}
      }
    }
  }

  #respond(id, result) {
    this.#write({ jsonrpc: "2.0", id, result });
  }

  #notify(method, params) {
    this.#write({ jsonrpc: "2.0", method, params });
  }

  #cancelWaiters(reason = "cancelled", { notify = true } = {}) {
    const err = Object.assign(new Error(reason), { code: "cancelled" });
    if (notify) {
      const hasActiveTurn = this._inflightPromptId !== null || this._v2TurnActive;
      if (this._inflightPromptId !== null) this._awaitingCancelAck = this._inflightPromptId;
      else if (this._v2TurnActive) this._awaitingCancelAck = "v2";
      this._inflightPromptId = null;
      this._v2TurnActive = false;
      if (hasActiveTurn && this.sessionId) {
        this._lastCancelAt = Date.now();
        try {
          this.#notify("session/cancel", { sessionId: this.sessionId });
        } catch {}
      }
    }
    this.#rejectPermissions();
    this.#rejectPending(err);
    if (this._v2Idle && !this._v2Idle.settled) this._v2Idle.reject(err);
  }

  #rejectPending(err) {
    for (const pending of this.pending.values()) {
      try { pending.reject(err); } catch {}
    }
    this.pending.clear();
  }

  #rejectPermissions() {
    for (const entry of [...this.permissions.values()]) {
      try { entry.settle(cancelledOutcome(), "cancelled"); } catch {}
    }
    this.permissions.clear();
    for (const entry of [...this.elicitations.values()]) {
      try { entry.settle({ action: "cancel" }, "cancelled"); } catch {}
    }
    this.elicitations.clear();
  }

  #request(method, params, timeoutMs) {
    const id = this.nextId++;
    const waiter = deferred();
    let timer;
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        if (this.pending.delete(id)) waiter.reject(new Error(`${method} timed out`));
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
    }
    this.pending.set(id, {
      resolve: (val) => { if (timer !== undefined) clearTimeout(timer); waiter.resolve(val); },
      reject: (err) => { if (timer !== undefined) clearTimeout(timer); waiter.reject(err); }
    });
    try {
      this.#write({ jsonrpc: "2.0", id, method, params });
    } catch (error) {
      if (this.pending.delete(id)) {
        if (timer !== undefined) clearTimeout(timer);
        waiter.reject(error);
      }
    }
    return waiter.promise;
  }

  #write(message) {
    if (this.writer === null || this.exited || this.writer.destroyed || this.writer.writableEnded) {
      throw new Error("agent is not running");
    }
    const payload = JSON.stringify(message) + "\n";
    if (this.writer.writableLength + Buffer.byteLength(payload, "utf8") > MAX_WRITE_BUFFER) {
      throw new Error("agent stdin is not draining");
    }
    this.#traceWire("out", message);
    try {
      this.writer.write(payload, (error) => {
        if (error) this.lastError = redact(`stdin: ${error.message}`);
      });
    } catch (error) {
      this.lastError = redact(`stdin: ${error.message}`);
      throw new Error("agent is not running");
    }
  }

  #emitCatalog(parsed) {
    if (parsed && this.onCatalog) {
      try { this.onCatalog(parsed); } catch {}
    }
  }

  #applyAvailableCommands(payload) {
    const parsed = parseAvailableCommands(payload);
    if (!parsed) return false;
    this.availableCommands = parsed.commands;
    this.#resolveCommandWaiters();
    if (this.onAvailableCommands) {
      try {
        this.onAvailableCommands(parsed.commands, {
          sessionId: this.dshSessionId,
          agentId: this.agentId,
          cwd: this.cwd || ""
        });
      } catch {}
    }
    return true;
  }

  #applyCatalogUpdate(update) {
    const parsed = catalogFromUpdate(update);
    if (!parsed) return;
    if (parsed.currentId) this.currentModelId = parsed.currentId;
    if (Object.hasOwn(parsed, "thoughtLevel")) this.#applyThoughtLevel(parsed.thoughtLevel);
    this.#emitCatalog(parsed);
  }

  #killChild() {
    const child = this.child;
    this.child = null;
    this.sessionId = null;
    this.sessionResult = null;
    this.availableCommands = null;
    this.#resolveCommandWaiters();
    this.childSessions.clear();
    this.terminals.clear();
    this.pendingUpdates.clear();
    this.replayCompleted.clear();
    this.currentModelId = "";
    this.currentThoughtLevel = "";
    this.thoughtConfigId = "thought_level";
    this.thoughtConfigSeen = false;
    this.modelSwitchMethod = null;
    this.configOptionSupported = null;
    this._inflightPromptId = null;
    this._lastCancelAt = 0;
    this._lastCancelAckAt = 0;
    this.#clearCancelAck();
    this._v2TurnActive = false;
    if (this._replayDone !== null) {
      this._replayDone.resolve();
      this._replayDone = null;
    }
    this.replaying = false;
    this.writer = null;
    if (child === null || child.killed) {
      this.exited = true;
      return;
    }
    try { child.kill("SIGTERM"); } catch {}
    const killer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 1000);
    if (typeof killer.unref === "function") killer.unref();
    const clearKiller = () => clearTimeout(killer);
    child.once("exit", clearKiller);
    child.once("close", clearKiller);
    this.exited = true;
  }
}

export { textOf };
