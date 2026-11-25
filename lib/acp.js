import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";

import { DUMMY_MODEL, catalogFromUpdate, isWellFormedModelId, parseModelCatalog, parseThoughtLevel } from "./models.js";
import { acpPromptHasContent, asAcpPromptInput, promptPreview } from "./images.js";
import {
  cancelledOutcome,
  isCancelledError,
  optionForDecision,
  permissionEvent,
  permissionView,
  selectedOutcome
} from "./permission.js";
import { applySessionUpdate, createSessionModel, eventFromUpdate } from "./session-update.js";
import { readUsageUpdate, settleUsage } from "./usage.js";
import { formOf, answerForm } from "./elicitation.js";
import { createUpdateNormalizer, negotiateInitialize } from "./dialect.js";
import { cancelPermission } from "./permission-bridge.js";
import { REPLAY_GRACE_MS, SessionLoadError, isReplayConversationUpdate } from "./session-store.js";

export { eventFromUpdate };
export { optionForDecision, permissionView } from "./permission.js";
export { SessionLoadError, canLoadSession, REPLAY_GRACE_MS } from "./session-store.js";

export const CLIENT_INFO = { name: "dsh-acp-client", version: "0.3.0" };
export const DEFAULT_COMMAND = "codebuddy";
export const DEFAULT_ARGS = ["--acp"];

/** Whether `path` looks like an absolute POSIX or Windows path. */
export function isAbs(path) {
  return typeof path === "string" && (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path));
}

/**
 * Turn a spawn/initialize/auth failure into a short user-facing message.
 * Never includes env values or tokens.
 */
export function explainAgentError(err, command = DEFAULT_COMMAND, loginName = "CodeBuddy") {
  const raw = err && typeof err === "object" && err.message ? String(err.message) : String(err ?? "");
  const code = err && typeof err === "object" && err.code ? String(err.code) : "";
  const text = raw;
  const who = typeof loginName === "string" && loginName.trim() !== "" ? loginName.trim() : "CodeBuddy";
  if (code === "ENOENT" || /无法启动/.test(text)) {
    return `无法启动 ${command}，请确认已安装并在 PATH 中。请先在终端使用官方 CLI 登录 ${who}。`;
  }
  if (/auth|login|unauthoriz|unauthenticated|sign[- ]?in|not logged|未登录|凭证|credential/i.test(text)) {
    return `${who} 未能通过认证。请先在终端使用官方 CLI 登录后再试（不会从桌面端读取登录态）。`;
  }
  return text;
}


const STDERR_MAX = 8 * 1024;
const STDERR_LINES = 40;
const INIT_TIMEOUT_MS = 20_000;
const CANCEL_WAIT_MS = 2_000;
/** Default time to wait for a user permission answer before cancelling it. */
export const DEFAULT_PERMISSION_TIMEOUT_MS = 5 * 60 * 1000;


export class WorkspaceError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "WorkspaceError";
    this.code = code;
  }
}

export function resolveConfig(config = {}) {
  const command = typeof config.command === "string" && config.command.trim() !== ""
    ? config.command.trim()
    : DEFAULT_COMMAND;
  const args = Array.isArray(config.args) && config.args.every((item) => typeof item === "string")
    ? config.args.slice()
    : DEFAULT_ARGS.slice();
  let env;
  if (config.env !== undefined && config.env !== null && typeof config.env === "object" && !Array.isArray(config.env)) {
    env = {};
    for (const [key, value] of Object.entries(config.env)) {
      if (typeof key === "string" && typeof value === "string") env[key] = value;
    }
  }
  return { command, args, env };
}

/**
 * The initialize payload both ACP v1 and v2 agents accept.
 * v1 reads `clientCapabilities`. claude-agent-acp v2 reads `capabilities`
 * (`request.capabilities.elicitation.form`) and ignores the v1 fields,
 * so form elicitation is advertised on both. v1 agents send notices and
 * compaction only when `session.notices` / `session.compaction` are present
 * (T3's AcpSessionRuntime always advertises them; v2 needs no capability).
 * File and terminal stay closed: this plugin does not serve editor buffers
 * or client terminals. T3's runtime defaults those to false as well and only
 * the desktop adapter opts in.
 */
export function initializeParams() {
  const elicitation = { form: {} };
  return {
    protocolVersion: 2,
    info: CLIENT_INFO,
    capabilities: { elicitation },
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      session: { notices: {}, compaction: {} },
      subagents: {},
      elicitation
    },
    clientInfo: CLIENT_INFO
  };
}

/**
 * User-facing process death, in the same order as T3's termination error:
 * stderr when the agent printed a reason, otherwise the spawn failure
 * (`explainAgentError`), otherwise the exit code or signal.
 */
export function formatProcessExit({ code = null, signal = null, spawnFailure = "", stderr = "" } = {}) {
  if (typeof stderr === "string" && stderr.trim() !== "") return stderr;
  if (typeof spawnFailure === "string" && spawnFailure.trim() !== "") return spawnFailure;
  if (typeof signal === "string" && signal !== "") return `agent exited after signal ${signal}`;
  if (code !== null && code !== undefined) return `agent exited with code ${code}`;
  return "agent exited";
}

let nextConnectionSeq = 1;

/** One id per ACP process. Permission and elicitation ids are scoped to it. */
function mintConnectionId(sessionId, agentId) {
  const session = typeof sessionId === "string" && sessionId !== "" ? sessionId : "session";
  const agent = typeof agentId === "string" && agentId !== "" ? agentId : "agent";
  const seq = nextConnectionSeq++;
  const nonce = randomBytes(3).toString("hex");
  return `${session}::${agent}::${seq}-${nonce}`;
}

export async function assertWorkspace(cwd) {
  if (typeof cwd !== "string" || cwd.trim() === "") {
    throw new WorkspaceError("cwd-required", "workspace path is required");
  }
  const path = cwd.trim();
  if (!isAbs(path) && !isAbsolute(path)) {
    throw new WorkspaceError("cwd-not-absolute", "workspace path must be an absolute directory");
  }
  let info;
  try { info = await stat(path); } catch {
    throw new WorkspaceError("cwd-missing", "workspace directory does not exist");
  }
  if (!info.isDirectory()) {
    throw new WorkspaceError("cwd-not-directory", "workspace path is not a directory");
  }
  return path;
}

/** Drop anything that looks like a secret from an error or stderr snippet. */
export function redact(text) {
  return String(text ?? "")
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/[A-Za-z0-9-_]{24,}\.[A-Za-z0-9-_]{10,}\.[A-Za-z0-9-_]{10,}/g, "[redacted-token]")
    .replace(/(api[_-]?key|token|secret|authorization)\s*[:=]\s*\S+/gi, "$1=[redacted]")
    .slice(0, 400);
}

export function textOf(content) {
  if (content === undefined || content === null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(textOf).filter(Boolean).join("");
  if (typeof content === "object") {
    if (typeof content.text === "string") return content.text;
    if (content.content !== undefined) return textOf(content.content);
  }
  return "";
}

/**
 * Negotiate the ACP generation from the initialize *shape*, not the advertised
 * protocolVersion. Some v1 agents report version 2 with v1 fields
 * (`agentInfo`, `agentCapabilities`); only a v2 response has `info`.
 * This matches OpenIDEA's dialect negotiation.
 */
export function isV2Protocol(result) {
  if (result === undefined || result === null || typeof result !== "object") return false;
  const info = result.info;
  return info !== undefined && info !== null && typeof info === "object";
}

export function isMethodNotFound(err) {
  const text = err && err.message ? String(err.message) : String(err ?? "");
  return /-32601\b/.test(text) || /method not found/i.test(text);
}

function updateOf(params) {
  if (params === undefined || params === null || typeof params !== "object") return { sessionId: "", update: {} };
  if (params.update !== undefined && typeof params.update === "object" && params.update !== null) {
    return { sessionId: typeof params.sessionId === "string" ? params.sessionId : "", update: params.update };
  }
  const update = { ...params };
  delete update.sessionId;
  return { sessionId: typeof params.sessionId === "string" ? params.sessionId : "", update };
}

class LineBuffer {
  constructor(onMessage) {
    this.buf = Buffer.alloc(0);
    this.mode = "unknown";
    this.onMessage = onMessage;
  }

  push(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    this.consume();
  }

  consume() {
    if (this.mode === "unknown") {
      const start = this.buf.toString("utf8", 0, Math.min(this.buf.length, 64)).replace(/^\uFEFF/, "");
      const trimmed = start.replace(/^[\s\r\n]+/, "");
      if (trimmed.length === 0) return;
      if (/^Content-Length:/i.test(trimmed)) this.mode = "lsp";
      else if (trimmed.startsWith("{")) this.mode = "ndjson";
      else if (this.buf.length > 128) this.mode = "ndjson";
      else return;
    }
    if (this.mode === "ndjson") this.consumeNdjson();
    else this.consumeLsp();
  }

  consumeNdjson() {
    while (this.buf.length > 0) {
      const nl = this.buf.indexOf(0x0a);
      if (nl === -1) return;
      const line = this.buf.subarray(0, nl).toString("utf8").replace(/\r$/, "").trim();
      this.buf = this.buf.subarray(nl + 1);
      if (line === "") continue;
      try { this.onMessage(JSON.parse(line)); } catch {}
    }
  }

  consumeLsp() {
    while (this.buf.length > 0) {
      const headerEnd = indexOfHeaderEnd(this.buf);
      if (headerEnd === -1) return;
      const header = this.buf.subarray(0, headerEnd).toString("utf8");
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      if (match === null) {
        this.buf = this.buf.subarray(headerEnd);
        continue;
      }
      const length = Number(match[1]);
      const total = headerEnd + length;
      if (this.buf.length < total) return;
      const body = this.buf.subarray(headerEnd, total).toString("utf8");
      this.buf = this.buf.subarray(total);
      try { this.onMessage(JSON.parse(body)); } catch {}
    }
  }
}

function indexOfHeaderEnd(buf) {
  const text = buf.toString("utf8", 0, Math.min(buf.length, 1024));
  const crlf = text.indexOf("\r\n\r\n");
  if (crlf !== -1) return crlf + 4;
  const lf = text.indexOf("\n\n");
  if (lf !== -1) return lf + 2;
  return -1;
}

class StderrRing {
  constructor() {
    this.chunks = [];
    this.size = 0;
  }

  push(chunk) {
    const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    this.chunks.push(text);
    this.size += text.length;
    while (this.size > STDERR_MAX && this.chunks.length > 1) {
      this.size -= this.chunks[0].length;
      this.chunks.shift();
    }
  }

  snippet() {
    const lines = this.chunks.join("").split(/\r?\n/).filter((line) => line.trim() !== "");
    const tail = lines.slice(-STDERR_LINES).join("\n");
    return redact(tail);
  }
}

/**
 * One ACP agent process and, when possible, one reused session for a workspace.
 */
export class AcpHost {
  constructor(config = {}, hooks = {}) {
    const resolved = resolveConfig(config);
    this.command = resolved.command;
    this.agentId = typeof config.agentId === "string" && config.agentId.trim() !== "" ? config.agentId.trim() : "";
    this.loginName = typeof config.loginName === "string" && config.loginName.trim() !== ""
      ? config.loginName.trim()
      : "CodeBuddy";
    this.args = resolved.args;
    this.env = resolved.env;
    this.child = null;
    this.cwd = null;
    this.sessionId = null;
    this.sessionResult = null;
    this.currentModelId = "";
    this.currentThoughtLevel = "";
    this.thoughtConfigId = "thought_level";
    this.thoughtConfigSeen = false;
    this.modelSwitchMethod = null;
    this.configOptionSupported = null;
    this.generation = 1;
    this.sessionResumeMethod = "session/load";
    this.normalizer = createUpdateNormalizer();
    this.idleToolGraceMs = Number.isFinite(config.idleToolGraceMs)
      ? Math.max(0, Number(config.idleToolGraceMs))
      : 1_500;
    this.idleQuietMs = Number.isFinite(config.idleQuietMs)
      ? Math.max(0, Number(config.idleQuietMs))
      : 200;
    // After a premature idle, keep the turn open for trailing tool updates.
    // If a tool never reaches a terminal status, end anyway so the next
    // prompt is not stuck on "a turn is already in progress".
    this.idleToolFallbackMs = Number.isFinite(config.idleToolFallbackMs)
      ? Math.max(0, Number(config.idleToolFallbackMs))
      : 15_000;
    this.nextId = 1;
    this.pending = new Map();
    this.permissions = new Map();
    this.lastError = null;
    this.busy = false;
    this.stderr = new StderrRing();
    this.listeners = new Set();
    this.exited = true;
    this.writer = null;
    this.onCatalog = typeof hooks.onCatalog === "function" ? hooks.onCatalog : undefined;
    this.onContextWindow = typeof hooks.onContextWindow === "function" ? hooks.onContextWindow : undefined;
    this.usageBaseline = null;
    this.reportedContextWindow = undefined;
    this.sessionModel = createSessionModel();
    this.permissionTimeoutMs = Number.isFinite(config.permissionTimeoutMs)
      ? Math.max(0, Number(config.permissionTimeoutMs))
      : DEFAULT_PERMISSION_TIMEOUT_MS;
    this.permissionOutcomes = new Map();
    this.sessionStore = hooks.sessionStore && typeof hooks.sessionStore === "object" ? hooks.sessionStore : undefined;
    this.dshSessionId = typeof hooks.dshSessionId === "string" && hooks.dshSessionId.trim() !== ""
      ? hooks.dshSessionId.trim()
      : (typeof config.dshSessionId === "string" ? config.dshSessionId.trim() : "");
    if (typeof hooks.agentId === "string" && hooks.agentId.trim() !== "" && this.agentId === "") {
      this.agentId = hooks.agentId.trim();
    }
    this.loadSessionSupported = false;
    this.replaying = false;
    this.elicitations = new Map();
    this.connectionId = mintConnectionId(this.dshSessionId, this.agentId);
    this._spawnFailure = "";
  }

  status() {
    let pendingPermission = null;
    for (const [id, entry] of this.permissions) {
      pendingPermission = {
        id,
        title: entry.view.title,
        options: entry.view.options.map((item) => ({
          optionId: item.optionId,
          name: item.name,
          kind: item.kind
        }))
      };
      break;
    }
    return {
      running: this.child !== null && this.exited === false,
      busy: this.busy,
      cwd: this.cwd,
      lastError: this.lastError,
      command: this.command,
      sessionId: this.sessionId,
      pendingPermission
    };
  }

  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(event) {
    for (const fn of this.listeners) {
      try { fn(event); } catch {}
    }
  }

  async prompt(input, cwd, hooks = {}) {
    const prompt = asAcpPromptInput(input);
    if (!acpPromptHasContent(prompt)) {
      throw new WorkspaceError("text-required", "prompt text or image is required");
    }
    if (this.busy) {
      // Short same-session handoff: if the previous turn is unwinding after a
      // cancel, wait briefly instead of failing the next prompt immediately.
      const started = Date.now();
      while (this.busy && Date.now() - started < CANCEL_WAIT_MS) {
        await sleep(50);
      }
      if (this.busy) throw new WorkspaceError("busy", "a turn is already in progress");
    }
    const workspace = await assertWorkspace(cwd);
    this.busy = true;
    const onEvent = typeof hooks.onEvent === "function" ? hooks.onEvent : () => {};
    const signal = hooks.signal;
    const transcript = [];
    const record = (event) => {
      transcript.push(event);
      onEvent(event);
      this.emit(event);
    };
    const onAbort = () => this.#cancelWaiters("cancelled");
    if (signal !== undefined) {
      if (signal.aborted) {
        this.#rejectPermissions("cancelled");
        this.busy = false;
        throw Object.assign(new Error("cancelled"), { code: "cancelled" });
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      await this.#ensureSession(workspace, { resume: true, persist: true });
      const model = typeof hooks.model === "string" ? hooks.model.trim() : "";
      if (model !== "") await this.setModel(model);
      const reasoningEffort = typeof hooks.reasoningEffort === "string" ? hooks.reasoningEffort.trim() : "";
      if (reasoningEffort !== "") await this.setThoughtLevel(reasoningEffort);
      record({ type: "user", text: promptPreview(prompt) });
      const stopReason = await this.#runTurn(prompt, record, signal);
      this.lastError = null;
      record({ type: "done", stopReason });
      return { stopReason, transcript };
    } catch (err) {
      if (isCancelledError(err, signal)) {
        this.lastError = null;
        record({ type: "done", stopReason: "cancelled" });
        throw err;
      }
      const message = redact(err && err.message ? err.message : String(err));
      this.lastError = message;
      record({ type: "error", message });
      throw err;
    } finally {
      if (signal !== undefined) signal.removeEventListener("abort", onAbort);
      this.busy = false;
    }
  }

  async resolvePermission({ id, decision, optionId, answers } = {}) {
    const key = typeof id === "string" ? id : "";
    const entry = this.permissions.get(key);
    if (entry === undefined) {
      const previous = this.permissionOutcomes.get(key);
      if (previous !== undefined) {
        // A late answer must not authorize a request that already settled.
        return { ...previous, late: true };
      }
      throw new WorkspaceError("permission-missing", "no pending permission request");
    }
    if (decision === "cancel" || decision === "cancelled") {
      entry.settle(cancelledOutcome());
      return { outcome: "cancelled" };
    }
    const chosen = optionForDecision(entry.view.options, decision, optionId);
    if (chosen === undefined) throw new WorkspaceError("permission-option", "unknown permission option");
    const result = selectedOutcome(chosen);
    if (answers && typeof answers === "object") result.answers = answers;
    entry.settle(result);
    return { outcome: "selected", optionId: chosen, answers: result.answers };
  }

  async resolveElicitation({ id, reply, decision } = {}) {
    const key = typeof id === "string" ? id : "";
    const entry = this.elicitations.get(key);
    if (entry === undefined) throw new WorkspaceError("elicitation-missing", "no pending elicitation request");
    let payload = reply;
    if (decision === "cancel" || decision === "cancelled") payload = undefined;
    else if (decision === "decline" || reply === "decline") payload = "decline";
    const { response } = answerForm(entry.form, payload);
    entry.settle(response);
    return response;
  }

  /**
   * Start (or reuse) an ACP session for `cwd` and return the `session/new` result.
   * Catalog refresh must not resume or persist a session id.
   */
  async openSession(cwd) {
    const workspace = await assertWorkspace(cwd);
    return this.#ensureSession(workspace, { resume: false, persist: false });
  }

  /**
   * Switch the official ACP session model. Prefers session/set_config_option;
   * falls back to session/set_model when that method is missing.
   * The dummy id `codebuddy` is ignored. Already-current ids are a no-op.
   */
  async setModel(modelId) {
    const id = typeof modelId === "string" ? modelId.trim() : "";
    if (!isWellFormedModelId(id) || id === DUMMY_MODEL) return false;
    if (!this.sessionId) throw new WorkspaceError("session-missing", "no ACP session is open");
    if (this.currentModelId === id) return false;

    const applyResult = (result) => {
      const parsed = parseModelCatalog(result);
      if (!parsed.currentId) parsed.currentId = id;
      this.currentModelId = parsed.currentId || id;
      this.#applyThoughtLevel(parsed.thoughtLevel ?? parseThoughtLevel(result));
      this.#emitCatalog(parsed);
    };

    const useSetModel = this.modelSwitchMethod === "session/set_model" || this.configOptionSupported === false;
    if (!useSetModel) {
      try {
        const result = await this.#request("session/set_config_option", this.#configOptionParams("model", id));
        this.modelSwitchMethod = "session/set_config_option";
        this.configOptionSupported = true;
        applyResult(result);
        this.currentModelId = id;
        return true;
      } catch (err) {
        if (!isMethodNotFound(err)) throw err;
        this.modelSwitchMethod = "session/set_model";
        this.configOptionSupported = false;
      }
    }

    const result = await this.#request("session/set_model", {
      sessionId: this.sessionId,
      model: id
    });
    this.modelSwitchMethod = "session/set_model";
    applyResult(result);
    this.currentModelId = id;
    return true;
  }

  /**
   * Switch the official ACP session thought / reasoning level with
   * session/set_config_option. The config id and values come from the
   * agent (typically id `thought_level`). There is no unofficial fallback:
   * if the method is missing, the request is skipped.
   */
  async setThoughtLevel(effortId) {
    const value = typeof effortId === "string" ? effortId.trim() : "";
    if (value === "") return false;
    if (!this.sessionId) throw new WorkspaceError("session-missing", "no ACP session is open");
    if (this.currentThoughtLevel === value) return false;
    if (this.configOptionSupported === false) return false;

    const configId = this.thoughtConfigId || "thought_level";
    // ACP v2 agents name the option themselves (claude-agent-acp uses
    // `effort`); guessing `thought_level` at a v2 agent is rejected with
    // -32602 and would fail the whole turn. Only v1 keeps the legacy guess.
    if (this.generation === 2 && !this.thoughtConfigSeen) return false;
    try {
      const result = await this.#request("session/set_config_option", this.#configOptionParams(configId, value));
      this.configOptionSupported = true;
      const parsed = parseModelCatalog(result);
      const thought = parsed.thoughtLevel ?? parseThoughtLevel(result);
      this.#applyThoughtLevel(thought, value);
      this.#emitCatalog(parsed);
      this.currentThoughtLevel = value;
      return true;
    } catch (err) {
      if (!isMethodNotFound(err)) throw err;
      this.configOptionSupported = false;
      return false;
    }
  }

  /**
   * ACP v2 tags each config-option value with its ACP type
   * (`{type: "id", value}`); v1 sends a flat `value`. A v2 agent answers the
   * flat v1 shape with `-32602 Invalid params` (the SDK rejects the request
   * before the agent sees it), so the negotiated generation decides.
   */
  #configOptionParams(configId, value) {
    const params = { sessionId: this.sessionId, configId };
    if (this.generation === 2) {
      params.type = "id";
      params.value = value;
      return params;
    }
    params.value = value;
    return params;
  }

  #applyThoughtLevel(thought, fallbackValue) {
    if (thought && typeof thought === "object") {
      if (thought.id) {
        this.thoughtConfigId = thought.id;
        this.thoughtConfigSeen = true;
      }
      if (thought.currentValue) this.currentThoughtLevel = thought.currentValue;
      else if (typeof fallbackValue === "string" && fallbackValue !== "") this.currentThoughtLevel = fallbackValue;
      return;
    }
    if (typeof fallbackValue === "string" && fallbackValue !== "") {
      this.currentThoughtLevel = fallbackValue;
    }
  }

  async stop() {
    const sessionId = this.sessionId;
    if (this.child !== null && this.exited === false && sessionId) {
      try { this.#notify("session/cancel", { sessionId }); } catch {}
      const started = Date.now();
      while (this.busy && Date.now() - started < CANCEL_WAIT_MS) {
        await sleep(50);
      }
    }
    this.#rejectPermissions("cancelled");
    if (this.busy) this.#killChild();
    else if (!this.busy && this.child !== null && this.exited === false) {
      // Keep a live idle process; only kill when the caller asks twice or dispose().
    }
    return this.status();
  }

  /** Stop the current turn and kill the agent process. */
  async kill() {
    this.#cancelWaiters("cancelled");
    this.#killChild();
    this.busy = false;
    return this.status();
  }

  dispose() {
    this.#cancelWaiters("disposed", { notify: false });
    this.#killChild();
  }

  async #ensureSession(workspace, { resume = false, persist = false } = {}) {
    if (this.child !== null && this.exited === false && this.cwd === workspace && this.sessionId) {
      return this.sessionResult;
    }
    const saved = resume && this.sessionStore && typeof this.sessionStore.get === "function"
      ? this.sessionStore.get(this.dshSessionId, this.agentId)
      : undefined;
    if (this.child !== null) this.#killChild();
    await this.#spawn(workspace);
    const init = await this.#request("initialize", initializeParams(), INIT_TIMEOUT_MS);
    const negotiated = negotiateInitialize(init);
    this.generation = negotiated.generation;
    this.loadSessionSupported = negotiated.loadSession;
    this.sessionResumeMethod = negotiated.resumeMethod;
    this.normalizer.reset();
    const canResume = !!(
      resume
      && saved
      && saved.startFresh !== true
      && saved.acpSessionId
      && this.loadSessionSupported
      && (saved.cwd === "" || saved.cwd === workspace)
    );
    if (canResume) {
      this.replaying = true;
      try {
        const params = { sessionId: saved.acpSessionId, cwd: workspace, mcpServers: [] };
        const method = this.sessionResumeMethod === "session/resume" ? "session/resume" : "session/load";
        const loaded = await this.#request(method, params, INIT_TIMEOUT_MS);
        await sleep(REPLAY_GRACE_MS);
        this.replaying = false;
        this.sessionId = saved.acpSessionId;
        this.cwd = workspace;
        this.usageBaseline = null;
        this.sessionModel = createSessionModel();
        this.permissionOutcomes = new Map();
        const result = loaded && typeof loaded === "object" ? loaded : { sessionId: saved.acpSessionId };
        if (!result.sessionId) result.sessionId = saved.acpSessionId;
        this.sessionResult = result;
        const parsed = parseModelCatalog(result);
        if (parsed.currentId) this.currentModelId = parsed.currentId;
        this.#applyThoughtLevel(parsed.thoughtLevel ?? parseThoughtLevel(result));
        this.#emitCatalog(parsed);
        if (persist && this.sessionStore && typeof this.sessionStore.save === "function") {
          this.sessionStore.save(this.dshSessionId, this.agentId, { acpSessionId: this.sessionId, cwd: workspace });
        }
        return result;
      } catch (err) {
        this.replaying = false;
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
    const created = await this.#request("session/new", { cwd: workspace, mcpServers: [] }, INIT_TIMEOUT_MS);
    const sessionId = created && typeof created.sessionId === "string" ? created.sessionId : "";
    if (sessionId === "") throw new Error("agent did not return a sessionId");
    this.sessionId = sessionId;
    this.cwd = workspace;
    this.usageBaseline = null;
    this.sessionModel = createSessionModel();
    this.permissionOutcomes = new Map();
    this.sessionResult = created;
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
    if (viewed === null) return;
    if (viewed.size !== undefined) {
      this.reportedContextWindow = viewed.size;
      if (typeof this.onContextWindow === "function") {
        try { this.onContextWindow(viewed.size); } catch {}
      }
    }
    if (typeof record === "function") record({ type: "context", used: viewed.used, size: viewed.size });
  }

  #notePromptUsage(result, record) {
    const settled = settleUsage(this.usageBaseline, result && result.usage);
    this.usageBaseline = settled.baseline;
    if (settled.sample !== null) record({ type: "usage", usage: settled.sample });
  }

  async #runTurn(prompt, record, signal) {
    if (signal !== undefined && signal.aborted) {
      this.#rejectPermissions("cancelled");
      throw Object.assign(new Error("cancelled"), { code: "cancelled" });
    }
    let stopReason = "end_turn";
    let v2Idle;
    let idleTimer;
    let turnStarted = false;
    let pendingIdleReason;
    const openTools = new Set();
    let toolFallbackTimer;
    const clearQuietTimer = () => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };
    const clearFallbackTimer = () => {
      if (toolFallbackTimer !== undefined) {
        clearTimeout(toolFallbackTimer);
        toolFallbackTimer = undefined;
      }
    };
    const clearIdleTimer = () => {
      clearQuietTimer();
      clearFallbackTimer();
    };
    const settleIdle = (reason) => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      // Tools still running after idle: wait for a terminal update, but do
      // not abandon the timer. A tool that never finishes used to leave
      // `busy` set until the process was killed.
      if (openTools.size > 0) {
        if (toolFallbackTimer === undefined && this.idleToolFallbackMs > 0) {
          toolFallbackTimer = setTimeout(() => {
            toolFallbackTimer = undefined;
            if (v2Idle !== undefined && !v2Idle.settled) v2Idle.resolve(reason);
          }, this.idleToolFallbackMs);
        } else if (this.idleToolFallbackMs === 0 && v2Idle !== undefined && !v2Idle.settled) {
          v2Idle.resolve(reason);
        }
        return;
      }
      if (toolFallbackTimer !== undefined) {
        clearTimeout(toolFallbackTimer);
        toolFallbackTimer = undefined;
      }
      if (v2Idle !== undefined && !v2Idle.settled) v2Idle.resolve(reason);
    };
    const considerIdle = (reason) => {
      pendingIdleReason = reason;
      clearQuietTimer();
      clearFallbackTimer();
      // No open tools: a short quiet window catches a premature idle followed
      // by more work, and trailing text after the last tool. Open tools: wait
      // longer for the completed/failed update before ending the turn.
      const wait = openTools.size === 0 ? this.idleQuietMs : this.idleToolGraceMs;
      if (wait === 0) {
        settleIdle(reason);
        return;
      }
      idleTimer = setTimeout(() => settleIdle(reason), wait);
    };
    if (this.generation === 2) {
      v2Idle = deferred();
      this._v2Idle = v2Idle;
    }
    const onUpdate = (params) => {
      const { sessionId: updateSessionId, update } = updateOf(params);
      const rawKind = update && typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
      if (rawKind === "replay_complete") {
        this.replaying = false;
        return;
      }
      if (this.replaying && isReplayConversationUpdate(rawKind)) return;
      if (rawKind === "user_message" || rawKind === "user_message_chunk") {
        turnStarted = true;
        return;
      }
      let nextUpdate = update;
      if (this.generation === 2 && rawKind !== "state_update" && rawKind !== "usage_update") {
        const folded = this.normalizer.normalize(updateSessionId, update);
        if (folded.length === 0) return;
        nextUpdate = folded[0];
      }
      const applied = applySessionUpdate(this.sessionModel, nextUpdate);
      const kind = applied.kind || (typeof nextUpdate.sessionUpdate === "string" ? nextUpdate.sessionUpdate : "");
      if (kind === "state_update") {
        const parsed = applied.parsed && typeof applied.parsed === "object" ? applied.parsed : update;
        const state = parsed.state;
        const stop = typeof parsed.stopReason === "string" ? parsed.stopReason : "";
        if (state === "idle" && v2Idle !== undefined) {
          // OpenIDEA: an idle without a stop reason, before the agent took the
          // prompt in or reported the turn working, is a stale state snapshot.
          if (!turnStarted && stop === "") return;
          considerIdle(stop || "end_turn");
          return;
        }
        if (state && state !== "idle") {
          turnStarted = true;
          // running / requires_action after a premature idle means more work.
          clearIdleTimer();
        }
        return;
      }
      if (kind === "usage_update") {
        this.#noteContext(update, record);
        return;
      }
      const event = applied.event;
      if (event !== null) {
        if (updateSessionId) event.sessionId = updateSessionId;
        if (event.type === "tool") {
          const before = openTools.size;
          noteOpenTool(openTools, event);
          if (openTools.size === 0 && pendingIdleReason !== undefined) {
            // Last tool finished after a prior idle, including after the
            // grace window expired without settling.
            considerIdle(pendingIdleReason);
          } else if (openTools.size > before) {
            clearQuietTimer();
          }
        }
        record(event);
      }
    };
    this._updateHandler = onUpdate;
    this._onPermission = (event) => record(event);
    const abortTurn = (reason = "cancelled") => {
      clearIdleTimer();
      this.#cancelWaiters(reason);
    };
    const abort = () => abortTurn("cancelled");
    if (signal !== undefined) {
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    }
    try {
      const result = await this.#request("session/prompt", {
        sessionId: this.sessionId,
        prompt
      });
      if (result && typeof result.stopReason === "string") stopReason = result.stopReason;
      this.#notePromptUsage(result, record);
      if (this.generation === 2 && v2Idle !== undefined) {
        // ACP v2 accepts session/prompt immediately. Completion is state_update
        // idle, and only after the turn has started. An early v1-style
        // stopReason must not end the turn while tools are still running.
        stopReason = await v2Idle.promise;
      }
      return stopReason;
    } finally {
      clearIdleTimer();
      if (this._v2Idle === v2Idle) this._v2Idle = undefined;
      this._updateHandler = null;
      this._onPermission = undefined;
      this.#rejectPermissions("cancelled");
      if (signal !== undefined) signal.removeEventListener("abort", abort);
    }
  }

  async #spawn(workspace) {
    const env = { ...process.env };
    if (this.env !== undefined) Object.assign(env, this.env);
    // Never log env values.
    let child;
    try {
      child = spawn(this.command, this.args, {
        cwd: workspace,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true
      });
    } catch (err) {
      throw new Error(this.#spawnError(err));
    }
    this.child = child;
    this.exited = false;
    this._spawnFailure = "";
    this.stderr = new StderrRing();
    this.writer = child.stdin;
    const buffer = new LineBuffer((message) => this.#onMessage(message));
    child.stdout.on("data", (chunk) => buffer.push(chunk));
    child.stderr.on("data", (chunk) => this.stderr.push(chunk));
    let closed = false;
    const onClose = (code, signal) => {
      if (closed) return;
      closed = true;
      this.exited = true;
      const reason = formatProcessExit({
        code,
        signal,
        spawnFailure: this._spawnFailure,
        stderr: this.stderr.snippet()
      });
      if (this.busy || this.pending.size > 0) this.lastError = redact(reason);
      this.#rejectPermissions("cancelled");
      const exited = Object.assign(new Error(reason), { code: "exited" });
      this.#rejectPending(exited);
      if (this._v2Idle !== undefined && !this._v2Idle.settled) {
        this._v2Idle.reject(exited);
      }
      this.sessionId = null;
      if (this.child === child) this.child = null;
    };
    child.once("error", (err) => {
      this._spawnFailure = this.#spawnError(err);
      onClose(null, null);
    });
    child.once("exit", (code, signal) => onClose(code, signal));
    child.once("close", (code, signal) => onClose(code, signal));
  }

  #spawnError(err) {
    return explainAgentError(err, this.command, this.loginName);
  }

  #onMessage(message) {
    if (message === null || typeof message !== "object") return;
    if (Object.hasOwn(message, "id") && (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"))) {
      const pending = this.pending.get(message.id);
      if (pending === undefined) return;
      this.pending.delete(message.id);
      if (Object.hasOwn(message, "error")) {
        const error = message.error;
        const text = error && typeof error === "object"
          ? `${error.code !== undefined ? error.code + ": " : ""}${error.message ?? "error"}`
          : "error";
        pending.reject(new Error(redact(text)));
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    const method = typeof message.method === "string" ? message.method : "";
    if (method === "session/update") {
      const params = message.params || {};
      const { update } = updateOf(params);
      this.#applyCatalogUpdate(update);
      if (typeof this._updateHandler === "function") this._updateHandler(params);
      return;
    }
    if (method === "session/request_permission" && Object.hasOwn(message, "id")) {
      this.#onPermission(message.id, message.params || {});
      return;
    }
    if (method === "elicitation/create" && Object.hasOwn(message, "id")) {
      this.#onElicitation(message.id, message.params || {});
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

  #onPermission(rpcId, params) {
    const view = permissionView(params, String(rpcId));
    const id = `${this.connectionId}:perm:${String(rpcId)}`;
    const waiter = deferred();
    const entry = {
      view,
      rpcId,
      timer: undefined,
      settle: (result) => {
        if (!this.permissions.has(id)) return;
        this.permissions.delete(id);
        if (entry.timer !== undefined) clearTimeout(entry.timer);
        const outcome = result && result.outcome && typeof result.outcome.outcome === "string"
          ? { outcome: result.outcome.outcome, optionId: result.outcome.optionId }
          : { outcome: "cancelled" };
        this.permissionOutcomes.set(id, outcome);
        try { cancelPermission(id); } catch {}
        try { this.#respond(rpcId, result); } catch {}
        waiter.resolve(result);
      }
    };
    if (this.permissionTimeoutMs > 0) {
      entry.timer = setTimeout(() => {
        try { entry.settle(cancelledOutcome()); } catch {}
      }, this.permissionTimeoutMs);
      if (typeof entry.timer.unref === "function") entry.timer.unref();
    }
    this.permissions.set(id, entry);
    const event = permissionEvent(id, view);
    this.emit(event);
    if (typeof this._onPermission === "function") this._onPermission(event);
  }

  #onElicitation(rpcId, params) {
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
    const waiter = deferred();
    const title = form.message || (typeof params.message === "string" ? params.message : "") || "需要填写表单";
    const entry = {
      form,
      rpcId,
      timer: undefined,
      settle: (result) => {
        if (!this.elicitations.has(id)) return;
        this.elicitations.delete(id);
        if (entry.timer !== undefined) clearTimeout(entry.timer);
        try { cancelPermission(id); } catch {}
        try { this.#respond(rpcId, result); } catch {}
        waiter.resolve(result);
      }
    };
    if (this.permissionTimeoutMs > 0) {
      entry.timer = setTimeout(() => {
        try { entry.settle({ action: "cancel" }); } catch {}
      }, this.permissionTimeoutMs);
      if (typeof entry.timer.unref === "function") entry.timer.unref();
    }
    this.elicitations.set(id, entry);
    const event = { type: "elicitation", id, title, form, sessionId: typeof params.sessionId === "string" ? params.sessionId : "" };
    this.emit(event);
    if (typeof this._onPermission === "function") this._onPermission(event);
  }

  #onCancelRequest(params) {
    const requestId = params && Object.hasOwn(params, "requestId") ? params.requestId : undefined;
    if (requestId === undefined || requestId === null) return;
    for (const [, entry] of this.permissions) {
      if (entry.rpcId === requestId || String(entry.rpcId) === String(requestId)) {
        try { entry.settle(cancelledOutcome()); } catch {}
      }
    }
    for (const [, entry] of this.elicitations) {
      if (entry.rpcId === requestId || String(entry.rpcId) === String(requestId)) {
        try { entry.settle({ action: "cancel" }); } catch {}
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
      try {
        if (this.sessionId) this.#notify("session/cancel", { sessionId: this.sessionId });
      } catch {}
    }
    this.#rejectPermissions("cancelled");
    this.#rejectPending(err);
    if (this._v2Idle !== undefined && !this._v2Idle.settled) this._v2Idle.reject(err);
  }

  #rejectPending(err) {
    for (const [, pending] of this.pending) {
      try { pending.reject(err); } catch {}
    }
    this.pending.clear();
  }

  #request(method, params, timeoutMs) {
    const id = this.nextId++;
    const waiter = deferred();
    const timer = timeoutMs !== undefined
      ? setTimeout(() => {
          if (this.pending.delete(id)) waiter.reject(new Error(`${method} timed out`));
        }, timeoutMs)
      : undefined;
    this.pending.set(id, {
      resolve: (value) => {
        if (timer !== undefined) clearTimeout(timer);
        waiter.resolve(value);
      },
      reject: (err) => {
        if (timer !== undefined) clearTimeout(timer);
        waiter.reject(err);
      }
    });
    this.#write({ jsonrpc: "2.0", id, method, params });
    return waiter.promise;
  }

  #write(message) {
    if (this.writer === null || this.exited) throw new Error("agent is not running");
    this.writer.write(JSON.stringify(message) + "\n");
  }

  #rejectPermissions(reason) {
    for (const [, entry] of this.permissions) {
      try { entry.settle(cancelledOutcome()); } catch {}
    }
    this.permissions.clear();
    for (const [, entry] of this.elicitations) {
      try { entry.settle({ action: "cancel" }); } catch {}
    }
    this.elicitations.clear();
    this.#cancelOpenTools();
    void reason;
  }

  #cancelOpenTools() {
    const tools = this.sessionModel && this.sessionModel.tools;
    if (!(tools instanceof Map)) return;
    for (const [id, tool] of tools) {
      const status = tool && typeof tool.status === "string" ? tool.status : "";
      if (toolIsTerminal(status)) continue;
      tools.set(id, { ...tool, status: "cancelled" });
    }
  }

  #emitCatalog(parsed) {
    if (parsed === undefined || parsed === null) return;
    if (typeof this.onCatalog === "function") {
      try { this.onCatalog(parsed); } catch {}
    }
  }

  #applyCatalogUpdate(update) {
    const parsed = catalogFromUpdate(update);
    if (parsed === null) return;
    if (parsed.currentId) this.currentModelId = parsed.currentId;
    if (Object.hasOwn(parsed, "thoughtLevel")) this.#applyThoughtLevel(parsed.thoughtLevel);
    this.#emitCatalog(parsed);
  }

  #killChild() {
    const child = this.child;
    this.child = null;
    this.sessionId = null;
    this.sessionResult = null;
    this.currentModelId = "";
    this.currentThoughtLevel = "";
    this.thoughtConfigId = "thought_level";
    this.thoughtConfigSeen = false;
    this.cwd = this.cwd;
    this.writer = null;
    if (child === null || child.killed) {
      this.exited = true;
      return;
    }
    try { child.kill("SIGTERM"); } catch {}
    const killer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
    }, 1000);
    if (typeof killer.unref === "function") killer.unref();
    this.exited = true;
  }
}

const TERMINAL_TOOL_STATUS = new Set(["completed", "failed", "cancelled", "rejected"]);

function toolIsTerminal(status) {
  return TERMINAL_TOOL_STATUS.has(typeof status === "string" ? status : "");
}

function noteOpenTool(openTools, event) {
  if (!event || event.type !== "tool") return;
  const id = typeof event.toolCallId === "string" ? event.toolCallId.trim() : "";
  if (id === "") return;
  if (toolIsTerminal(event.status)) openTools.delete(id);
  else openTools.add(id);
}

function deferred() {
  const box = { settled: false };
  box.promise = new Promise((resolve, reject) => {
    box.resolve = (value) => {
      if (box.settled) return;
      box.settled = true;
      resolve(value);
    };
    box.reject = (err) => {
      if (box.settled) return;
      box.settled = true;
      reject(err);
    };
  });
  return box;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
