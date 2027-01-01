/**
 * Project ACP background work onto DSH `ctx.jobs` so ACP sessions use the
 * official DSH background-job header UI, live output stream, and stop control.
 *
 * Supported upstream protocols:
 * 1. Standard ACP v2 root `state_update.background` (`terminal`, `tool_call`,
 *    `subagent`) — e.g. `@agentclientprotocol/claude-agent-acp` v2.
 * 2. CodeBuddy `terminal_update` carrying `_meta["codebuddy.ai"].background`
 *    + `terminal_output_chunk` + `_codebuddy.ai/session/cancelBackgroundTask`.
 * 3. Grok `_x.ai/task_backgrounded`, `_x.ai/session_notification`
 *    (`background_tasks`), `_x.ai/task_completed`, live `output_file` tailing,
 *    and `_x.ai/task/kill`.
 * 4. Claude v1 AIR extension `async_task_spawned` / `async_task_progress` /
 *    `async_task_state_update` + `_session/async_task/stop`.
 *
 * The bridge outlives a turn: background work continues while the session is idle.
 */

import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { open as openFile, realpath as realpathAsync } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, sep } from "node:path";
import { applyTerminalUpdate, trailingIncompleteUtf8Start } from "../protocol/terminal-staging.js";
import { normalizeSubagentStatus, toolField } from "../protocol/schema.js";
import { extractOutputText } from "./tool-mapper.js";
import { deferred, isObject, serviceOf, textOf, trimmed } from "../util.js";

const TEARDOWN_REASONS = new Set([
  "owner disposed",
  "jobs service disposed",
  "session archived",
  "session stopped",
  "session closed"
]);

const TERMINAL_TOOL_STATUS = new Set(["completed", "failed", "cancelled", "rejected"]);
const OUTPUT_FILE_POLL_MS = 250;
const OUTPUT_FILE_IDLE_POLL_MAX_MS = 2000;
const OUTPUT_FILE_MAX_TAIL_BYTES = 256 * 1024;
const MAX_CACHED_META = 128;
const MAX_TRACKED_KEYS = 512;
const KILL_SETTLE_TIMEOUT_MS = 10_000;
const UNSAFE_OUTPUT_PREFIXES = ["/dev", "/proc", "/sys"];

const BOUND_JOB_CONTROLLERS = new WeakSet();

function addBoundedKey(set, key, max = MAX_TRACKED_KEYS) {
  if (set.has(key)) set.delete(key);
  set.add(key);
  while (set.size > max) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function realPathOrResolve(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

const CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";

function isWithinRoot(targetPath, rootPath) {
  const t = CASE_INSENSITIVE_FS ? targetPath.toLowerCase() : targetPath;
  const r = CASE_INSENSITIVE_FS ? rootPath.toLowerCase() : rootPath;
  const root = r.endsWith(sep) ? r : r + sep;
  return t === r || t.startsWith(root);
}

function isUnsafeSystemPath(p) {
  for (const prefix of UNSAFE_OUTPUT_PREFIXES) {
    if (p === prefix || p.startsWith(prefix + "/")) return true;
  }
  return false;
}

function classifyOutputRealpath(real, allowedRoots) {
  if (!real || isUnsafeSystemPath(real)) return null;
  if (Array.isArray(allowedRoots)) {
    for (const root of allowedRoots) {
      const clean = trimmed(root);
      if (clean !== "" && isWithinRoot(real, realPathOrResolve(clean))) return "explicit";
    }
  }
  const defaultRoots = [realPathOrResolve(tmpdir())];
  if (process.platform !== "win32") {
    const slashTmp = realPathOrResolve("/tmp");
    if (!defaultRoots.includes(slashTmp)) defaultRoots.push(slashTmp);
  }
  return defaultRoots.some((root) => isWithinRoot(real, root)) ? "default" : null;
}

/**
 * Attach a scoped job controller on an ACP agent's context so `ctx.jobs.start()`
 * succeeds without loading `@deepseek-ai/dsh-tool-jobs` (which would inject
 * DSH-only model tools and wakeup followups into ACP agents).
 */
export function ensureAcpJobController(agent) {
  if (!agent || typeof agent !== "object" || BOUND_JOB_CONTROLLERS.has(agent)) return false;
  const agentCtx = agent.ctx;
  if (!agentCtx || typeof agentCtx !== "object") return false;
  let attached = false;
  const attach = (jobs) => {
    if (attached || !jobs || typeof jobs.attachController !== "function") return;
    try {
      jobs.attachController("dsh-acp-client");
      attached = true;
      BOUND_JOB_CONTROLLERS.add(agent);
    } catch {}
  };
  // DSH 0.3 resolves the serving controller through the caller's scope. Attach
  // synchronously when the service is already injected, and keep the inject
  // fallback for a late-activating jobs service or an older Context facade.
  attach(serviceOf(agentCtx, "jobs"));
  if (!attached && typeof agentCtx.inject === "function") {
    try {
      agentCtx.inject(["jobs"], (scoped) => attach(scoped && scoped.jobs));
      BOUND_JOB_CONTROLLERS.add(agent);
      return true;
    } catch {}
  }
  return attached;
}

function oneLine(value, fallback) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  const line = text || fallback;
  return line.length > 120 ? `${line.slice(0, 117)}...` : line;
}

function outcome(status, detail, exitCode) {
  const out = { status };
  const line = typeof detail === "string" ? detail.trim() : "";
  if (line !== "") out.detail = line;
  if (typeof exitCode === "number" && Number.isInteger(exitCode)) out.exitCode = exitCode;
  return out;
}

function advertisedCancel(capabilities) {
  return isObject(capabilities) && isObject(capabilities.cancel);
}

function hasCodeBuddyMeta(meta) {
  if (!isObject(meta)) return false;
  if (isObject(meta["codebuddy.ai"])) return true;
  for (const key of Object.keys(meta)) {
    if (key.startsWith("codebuddy.ai/")) return true;
  }
  return false;
}

function jobKindOf(type, meta) {
  if (type === "terminal") return "bash";
  if (type === "subagent") return "subagent";
  if (type === "tool_call") return "tool";
  const raw = trimmed(meta && meta.kind).toLowerCase();
  if (raw === "shell" || raw === "local_bash" || raw === "bash" || raw === "terminal") return "bash";
  if (raw === "agent" || raw === "local_agent" || raw === "subagent") return "subagent";
  if (raw === "monitor" || raw === "local_monitor") return "monitor";
  if (raw !== "") return raw.replace(/[^a-z0-9_-]+/g, "-") || "task";
  return type === "grok_task" ? "bash" : "task";
}

function boundedTail(text, maxChars = OUTPUT_FILE_MAX_TAIL_BYTES) {
  if (typeof text !== "string") return "";
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  return text.slice(start);
}

function skipLeadingUtf8Continuations(buf) {
  let start = 0;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  return start > 0 ? buf.subarray(start) : buf;
}

function readFileRangeSync(fd, start, len) {
  const buf = Buffer.allocUnsafe(len);
  let offset = 0;
  while (offset < len) {
    const n = readSync(fd, buf, offset, len - offset, start + offset);
    if (n <= 0) break;
    offset += n;
  }
  return buf.subarray(0, offset);
}

function pollOutputFileStateSync(filePath, prevState, maxBytes = OUTPUT_FILE_MAX_TAIL_BYTES, allowedRoots) {
  const path = trimmed(filePath);
  if (path === "" || isUnsafeSystemPath(path)) return { changed: false, state: prevState };
  let fd;
  try {
    const real = realpathSync(path);
    const rootKind = classifyOutputRealpath(real, allowedRoots);
    if (!rootKind) return { changed: false, state: prevState };
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
    fd = openSync(real, flags);
    const info = fstatSync(fd);
    if (!info.isFile()) return { changed: false, state: prevState };
    if (rootKind === "default" && typeof process.getuid === "function" && info.uid !== process.getuid()) {
      return { changed: false, state: prevState };
    }
    if (prevState && prevState.path === path && prevState.ino === info.ino && prevState.size === info.size && prevState.mtimeMs === info.mtimeMs) {
      return { changed: false, state: prevState };
    }
    if (info.size <= 0) {
      return { changed: false, state: { path, ino: info.ino, size: 0, mtimeMs: info.mtimeMs, pendingBytes: undefined } };
    }
    const canAppend = Boolean(prevState && prevState.path === path && prevState.ino === info.ino && info.size > prevState.size);
    if (canAppend && info.size - prevState.size <= maxBytes) {
      const raw = readFileRangeSync(fd, prevState.size, info.size - prevState.size);
      const bytes = prevState.pendingBytes && prevState.pendingBytes.length > 0 ? Buffer.concat([Buffer.from(prevState.pendingBytes), raw]) : raw;
      const completeEnd = trailingIncompleteUtf8Start(bytes);
      return {
        changed: true,
        mode: "append",
        text: bytes.subarray(0, completeEnd).toString("utf8"),
        gap: false,
        state: { path, ino: info.ino, size: prevState.size + raw.length, mtimeMs: info.mtimeMs, pendingBytes: completeEnd < bytes.length ? Uint8Array.from(bytes.subarray(completeEnd)) : undefined }
      };
    }
    const start = Math.max(0, info.size - maxBytes);
    const raw = readFileRangeSync(fd, start, info.size - start);
    const aligned = start > 0 ? skipLeadingUtf8Continuations(raw) : raw;
    const completeEnd = trailingIncompleteUtf8Start(aligned);
    return {
      changed: true,
      mode: canAppend ? "jump" : "snapshot",
      text: aligned.subarray(0, completeEnd).toString("utf8"),
      gap: canAppend,
      state: { path, ino: info.ino, size: start + raw.length, mtimeMs: info.mtimeMs, pendingBytes: completeEnd < aligned.length ? Uint8Array.from(aligned.subarray(completeEnd)) : undefined }
    };
  } catch {
    return { changed: false, state: prevState };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

async function readFileRangeAsync(handle, start, len) {
  const buf = Buffer.allocUnsafe(len);
  let offset = 0;
  while (offset < len) {
    const { bytesRead } = await handle.read(buf, offset, len - offset, start + offset);
    if (bytesRead <= 0) break;
    offset += bytesRead;
  }
  return buf.subarray(0, offset);
}

async function pollOutputFileState(filePath, prevState, maxBytes = OUTPUT_FILE_MAX_TAIL_BYTES, allowedRoots) {
  const path = trimmed(filePath);
  if (path === "" || isUnsafeSystemPath(path)) return { changed: false, state: prevState };
  let handle;
  try {
    const real = await realpathAsync(path);
    const rootKind = classifyOutputRealpath(real, allowedRoots);
    if (!rootKind) return { changed: false, state: prevState };
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
    handle = await openFile(real, flags);
    const info = await handle.stat();
    if (!info.isFile()) return { changed: false, state: prevState };
    if (rootKind === "default" && typeof process.getuid === "function" && info.uid !== process.getuid()) {
      return { changed: false, state: prevState };
    }
    if (
      prevState
      && prevState.path === path
      && prevState.ino === info.ino
      && prevState.size === info.size
      && prevState.mtimeMs === info.mtimeMs
    ) {
      return { changed: false, state: prevState };
    }
    if (info.size <= 0) {
      return {
        changed: false,
        state: { path, ino: info.ino, size: 0, mtimeMs: info.mtimeMs, pendingBytes: undefined }
      };
    }

    const canAppend = Boolean(
      prevState
      && prevState.path === path
      && prevState.ino === info.ino
      && info.size > prevState.size
    );

    if (canAppend && info.size - prevState.size <= maxBytes) {
      const raw = await readFileRangeAsync(handle, prevState.size, info.size - prevState.size);
      const bytes = prevState.pendingBytes && prevState.pendingBytes.length > 0
        ? Buffer.concat([Buffer.from(prevState.pendingBytes), raw])
        : raw;
      const completeEnd = trailingIncompleteUtf8Start(bytes);
      const text = bytes.subarray(0, completeEnd).toString("utf8");
      const pendingBytes = completeEnd < bytes.length
        ? Uint8Array.from(bytes.subarray(completeEnd))
        : undefined;
      return {
        changed: true,
        mode: "append",
        text,
        gap: false,
        state: { path, ino: info.ino, size: prevState.size + raw.length, mtimeMs: info.mtimeMs, pendingBytes }
      };
    }

    const start = Math.max(0, info.size - maxBytes);
    const raw = await readFileRangeAsync(handle, start, info.size - start);
    const aligned = start > 0 ? skipLeadingUtf8Continuations(raw) : raw;
    const completeEnd = trailingIncompleteUtf8Start(aligned);
    const text = aligned.subarray(0, completeEnd).toString("utf8");
    const pendingBytes = completeEnd < aligned.length
      ? Uint8Array.from(aligned.subarray(completeEnd))
      : undefined;
    return {
      changed: true,
      mode: canAppend ? "jump" : "snapshot",
      text,
      gap: canAppend,
      state: { path, ino: info.ino, size: start + raw.length, mtimeMs: info.mtimeMs, pendingBytes }
    };
  } catch {
    return { changed: false, state: prevState };
  } finally {
    if (handle !== undefined) {
      try { await handle.close(); } catch {}
    }
  }
}

export function outputDelta(previous, next) {
  const prev = typeof previous === "string" ? previous : "";
  const text = typeof next === "string" ? next : "";
  if (text === "" || text === prev) return { text: "", previous: prev, gap: false };
  if (prev === "") return { text, previous: text, gap: false };
  if (text.startsWith(prev)) return { text: text.slice(prev.length), previous: text, gap: false };
  if (prev.endsWith(text)) return { text: "", previous: text, gap: text.length < prev.length };
  const max = Math.min(prev.length, text.length);
  // Linear-time KMP prefix match to find the longest suffix of `prev` matching a prefix of `text`.
  const pi = new Int32Array(max);
  let k = 0;
  for (let i = 1; i < max; i += 1) {
    const ch = text.charCodeAt(i);
    while (k > 0 && text.charCodeAt(k) !== ch) k = pi[k - 1];
    if (text.charCodeAt(k) === ch) k += 1;
    pi[i] = k;
  }
  k = 0;
  const start = prev.length - max;
  for (let i = start; i < prev.length; i += 1) {
    const ch = prev.charCodeAt(i);
    while (k > 0 && text.charCodeAt(k) !== ch) k = pi[k - 1];
    if (text.charCodeAt(k) === ch) k += 1;
  }
  if (k > 0) {
    return { text: text.slice(k), previous: text, gap: k < prev.length };
  }
  return { text, previous: text, gap: true };
}

function itemKey(type, id) {
  return `${type}:${id}`;
}

function isRootSession(sessionId, rootSessionId) {
  if (!rootSessionId) return false;
  return sessionId === "" || sessionId === rootSessionId;
}

/**
 * Root background snapshot. `undefined` means the agent did not report one.
 * @param {object} update
 * @returns {Array<{ type: string, id: string, key: string }> | undefined}
 */
export function readBackgroundSnapshot(update) {
  if (!isObject(update) || update.sessionUpdate !== "state_update") return undefined;
  if (!Object.hasOwn(update, "background") || update.background === null) return undefined;
  if (!Array.isArray(update.background)) return undefined;
  const items = [];
  const seen = new Set();
  for (const raw of update.background) {
    if (!isObject(raw)) continue;
    let type = "";
    let id = "";
    if (raw.type === "terminal") { type = "terminal"; id = trimmed(raw.terminalId); }
    else if (raw.type === "tool_call") { type = "tool_call"; id = trimmed(raw.toolCallId); }
    else if (raw.type === "subagent") { type = "subagent"; id = trimmed(raw.sessionId); }
    if (type === "" || id === "") continue;
    const key = itemKey(type, id);
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ type, id, key });
  }
  return items;
}

function toolIdOf(update) {
  const nested = isObject(update.toolCall) ? update.toolCall : undefined;
  return trimmed(update.toolCallId) || trimmed(nested && nested.toolCallId);
}

function terminalOutcome(meta, killed) {
  if (killed) return outcome("killed");
  const endReason = trimmed(meta && meta.endReason);
  const endDetail = trimmed(meta && meta.endDetail);
  if (endReason === "cancelled-by-user") {
    return outcome("killed", endDetail || "cancelled by user");
  }
  if (endReason === "output-limit-exceeded" || endReason === "sandbox-blocked" || endReason === "error") {
    return outcome("failed", endDetail || endReason);
  }
  const exit = meta && meta.exitStatus;
  if (!isObject(exit)) return outcome("completed", endDetail);
  if (typeof exit.signal === "string" && exit.signal.trim() !== "" && (exit.exitCode === undefined || exit.exitCode === null)) {
    return outcome("killed", `signal: ${exit.signal.trim()}`);
  }
  if (typeof exit.exitCode === "number") {
    return outcome("completed", `exit code: ${exit.exitCode}`, exit.exitCode);
  }
  return outcome("completed", endDetail);
}

function toolOutcome(meta, killed) {
  if (killed) return outcome("killed");
  const status = meta && meta.toolStatus;
  if (status === "failed") return outcome("failed", (meta && meta.detail) || "failed");
  if (status === "cancelled" || status === "rejected") return outcome("killed", status);
  return outcome("completed");
}

function subagentOutcome(meta, killed) {
  if (killed) return outcome("killed");
  if (meta && meta.subStatus === "failed") return outcome("failed", (meta && meta.detail) || "failed");
  if (meta && meta.subStatus === "cancelled") return outcome("killed", "cancelled");
  return outcome("completed");
}

function grokOutcome(meta, killed) {
  const sig = trimmed(meta && meta.signal);
  if (killed || (meta && meta.explicitlyKilled === true)) {
    return outcome("killed", sig ? `signal: ${sig}` : undefined);
  }
  const status = trimmed(meta && meta.grokStatus).toLowerCase();
  if (status === "killed" || status === "cancelled" || status === "stopped") {
    return outcome("killed", sig ? `signal: ${sig}` : status);
  }
  if (status === "failed") {
    return outcome("failed", (meta && meta.detail) || "failed");
  }
  if (sig !== "" && typeof (meta && meta.exitCode) !== "number") {
    return outcome("killed", `signal: ${sig}`);
  }
  if (typeof (meta && meta.exitCode) === "number") {
    return outcome("completed", `exit code: ${meta.exitCode}`, meta.exitCode);
  }
  return outcome("completed");
}

function asyncTaskOutcome(meta, killed) {
  if (killed) return outcome("killed");
  const status = trimmed(meta && meta.asyncStatus).toLowerCase();
  if (status === "failed") return outcome("failed", (meta && meta.detail) || "failed");
  if (status === "stopped" || status === "cancelled" || status === "killed") {
    return outcome("killed", (meta && meta.detail) || status);
  }
  return outcome("completed", meta && meta.detail);
}

const NON_TERMINAL_ASYNC_STATES = new Set(["", "pending", "queued", "starting", "running", "paused"]);

export class BackgroundJobs {
  constructor({ jobs, owner, agentId, cancel, logger, pollIntervalMs, killSettleTimeoutMs, allowedRoots } = {}) {
    this.jobs = jobs && typeof jobs.start === "function" ? jobs : null;
    this.owner = owner === undefined || owner === null || owner === "" ? "" : String(owner);
    this.agentId = trimmed(agentId);
    this.cancel = typeof cancel === "function" ? cancel : () => false;
    this.logger = logger && typeof logger.warn === "function" ? logger : null;
    this.pollIntervalMs = Number.isFinite(pollIntervalMs)
      ? Math.max(0, Number(pollIntervalMs))
      : OUTPUT_FILE_POLL_MS;
    this.killSettleTimeoutMs = Number.isFinite(killSettleTimeoutMs)
      ? Math.max(0, Number(killSettleTimeoutMs))
      : KILL_SETTLE_TIMEOUT_MS;
    this.allowedRoots = Array.isArray(allowedRoots) ? allowedRoots.slice() : [];
    this.live = new Map();
    this.meta = new Map();
    this.terminals = new Map();
    this.settledWhileListed = new Set();
    this.completedKeys = new Set();
  }

  setContext({ jobs, owner, agentId, logger, allowedRoots } = {}) {
    if (jobs && typeof jobs.start === "function") this.jobs = jobs;
    if (owner !== undefined && owner !== null && String(owner) !== "") this.owner = String(owner);
    if (trimmed(agentId) !== "") this.agentId = trimmed(agentId);
    if (logger && typeof logger.warn === "function") this.logger = logger;
    if (Array.isArray(allowedRoots)) this.allowedRoots = allowedRoots.slice();
  }

  ingest(params, { rootSessionId = "", replaying = false } = {}) {
    if (replaying || !isObject(params)) return;
    const root = trimmed(rootSessionId);
    const sessionId = trimmed(params.sessionId);
    const update = isObject(params.update) ? params.update : null;
    if (!update || typeof update.sessionUpdate !== "string") return;

    if (!isRootSession(sessionId, root)) {
      this.#onChildUpdate(sessionId, update);
      return;
    }
    this.#onRootUpdate(root, update);
  }

  close(reason = "session closed") {
    for (const entry of [...this.live.values()]) {
      entry.killRequested = true;
      if (entry.cancellable) {
        try {
          this.cancel({
            type: entry.type,
            id: entry.id,
            sessionId: entry.type === "subagent" ? entry.id : "",
            cancellable: true,
            cancelProtocol: entry.cancelProtocol || ""
          });
        } catch {}
      }
      this.#settle(entry, outcome("killed", reason));
    }
  }

  #meta(key, seed) {
    let meta = this.meta.get(key);
    if (!meta) {
      meta = {
        type: seed.type,
        id: seed.id,
        kind: "",
        label: "",
        output: "",
        outputFile: "",
        toolCallId: "",
        cancellable: false,
        cancelProtocol: "",
        exitStatus: undefined,
        exitCode: undefined,
        signal: "",
        explicitlyKilled: false,
        endReason: "",
        endDetail: "",
        toolStatus: "",
        subStatus: "",
        grokStatus: "",
        asyncStatus: "",
        detail: ""
      };
      this.meta.set(key, meta);
      this.#pruneCache();
    }
    return meta;
  }

  #pruneCache() {
    if (this.meta.size > MAX_CACHED_META) {
      for (const key of this.meta.keys()) {
        if (this.meta.size <= MAX_CACHED_META) break;
        if (this.live.has(key)) continue;
        this.meta.delete(key);
        this.terminals.delete(key);
      }
    }
    if (this.terminals.size > MAX_CACHED_META) {
      for (const key of this.terminals.keys()) {
        if (this.terminals.size <= MAX_CACHED_META) break;
        if (this.live.has(key)) continue;
        this.terminals.delete(key);
      }
    }
  }

  #onRootUpdate(root, update) {
    const kind = update.sessionUpdate;
    if (kind === "state_update") {
      const items = readBackgroundSnapshot(update);
      if (items) this.#applySnapshot(items);
      return;
    }
    if (kind === "terminal_update" || kind === "terminal_output_chunk") {
      this.#onTerminal(update);
      return;
    }
    if (kind === "tool_call" || kind === "tool_call_update" || kind === "tool_call_content_chunk") {
      this.#onTool(update);
      return;
    }
    if (kind === "subagent_update") {
      this.#onSubagentUpdate(update);
      return;
    }
    if (kind === "task_backgrounded") {
      this.#onGrokTaskBackgrounded(update);
      return;
    }
    if (kind === "background_tasks") {
      this.#onGrokBackgroundTasks(update);
      return;
    }
    if (kind === "task_completed") {
      this.#onGrokTaskCompleted(update);
      return;
    }
    if (kind === "async_task_spawned") {
      this.#onAsyncTaskSpawned(update);
      return;
    }
    if (kind === "async_task_progress") {
      this.#onAsyncTaskProgress(update);
      return;
    }
    if (kind === "async_task_state_update") {
      this.#onAsyncTaskStateUpdate(update);
      return;
    }
    if ((kind === "agent_message_chunk" || kind === "agent_message" || kind === "session_message" || kind === "session_message_chunk") && root !== "") {
      return;
    }
  }

  #onChildUpdate(sessionId, update) {
    const kind = update.sessionUpdate;
    if (kind === "state_update") {
      const key = itemKey("subagent", sessionId);
      if (!this.meta.has(key) && !this.live.has(key)) return;
      const meta = this.#meta(key, { type: "subagent", id: sessionId });
      const status = normalizeSubagentStatus(update.state);
      if (status) meta.subStatus = status;
      const stop = trimmed(update.stopReason);
      if (stop !== "") meta.detail = stop;
      this.#refresh(key);
      return;
    }
    if (kind === "agent_message_chunk" || kind === "agent_message" || kind === "session_message" || kind === "session_message_chunk") {
      const key = itemKey("subagent", sessionId);
      if (!this.meta.has(key) && !this.live.has(key)) return;
      const text = textOf(update.content !== undefined ? update.content : update.text);
      if (text === "") return;
      const meta = this.#meta(key, { type: "subagent", id: sessionId });
      meta.output = boundedTail(`${meta.output || ""}${text}`);
      const live = this.live.get(key);
      if (live && !live.settled) this.#appendChunk(live, text);
    }
  }

  #onTerminal(update) {
    const id = trimmed(update.terminalId);
    if (id === "") return;
    const key = itemKey("terminal", id);
    const prevTerm = this.terminals.get(key);
    const activeLive = this.live.get(key);
    const isActiveChunk = update.sessionUpdate === "terminal_output_chunk" && Boolean(activeLive && !activeLive.settled);

    let next;
    let streamedChunk = "";
    if (isActiveChunk) {
      const chunkState = applyTerminalUpdate(
        { output: "", outputBytes: 0, ...(prevTerm && prevTerm.pendingBytes ? { pendingBytes: prevTerm.pendingBytes } : {}) },
        update
      );
      streamedChunk = typeof chunkState.output === "string" ? chunkState.output : "";
      next = {
        ...(prevTerm || { output: "", outputBytes: 0 }),
        output: streamedChunk !== "" ? boundedTail(`${(prevTerm && prevTerm.output) || ""}${streamedChunk}`) : ((prevTerm && prevTerm.output) || "")
      };
      next.outputBytes = Buffer.byteLength(next.output, "utf8");
      if (chunkState.pendingBytes) next.pendingBytes = chunkState.pendingBytes;
      else delete next.pendingBytes;
    } else {
      next = applyTerminalUpdate(prevTerm, update);
    }
    this.terminals.set(key, next);
    const meta = this.#meta(key, { type: "terminal", id });
    if (typeof next.command === "string" && next.command.trim() !== "") meta.label = oneLine(next.command, meta.label || `terminal ${id}`);
    meta.output = typeof next.output === "string" ? next.output : "";
    if (Object.hasOwn(update, "capabilities")) meta.cancellable = advertisedCancel(update.capabilities);
    if (next.exitStatus !== undefined) meta.exitStatus = next.exitStatus;

    const cbMeta = isObject(update._meta) && isObject(update._meta["codebuddy.ai"])
      ? update._meta["codebuddy.ai"]
      : null;
    const isCodeBuddyTerminal = this.agentId === "codebuddy"
      || Boolean(cbMeta && isObject(cbMeta.background))
      || hasCodeBuddyMeta(update._meta);
    const cbEnd = cbMeta && isObject(cbMeta.end) ? cbMeta.end : null;
    if (isCodeBuddyTerminal) {
      meta.cancellable = true;
      meta.cancelProtocol = "codebuddy";
    }
    if (cbEnd) {
      if (trimmed(cbEnd.reason) !== "") meta.endReason = trimmed(cbEnd.reason);
      if (trimmed(cbEnd.detail) !== "") meta.endDetail = trimmed(cbEnd.detail);
    }

    const shouldAutoStart = update.sessionUpdate === "terminal_update"
      && isCodeBuddyTerminal
      && (next.exitStatus === undefined || Boolean(cbMeta && isObject(cbMeta.background)));
    if (shouldAutoStart && !this.live.has(key) && !this.settledWhileListed.has(key) && !this.completedKeys.has(key)) {
      this.#start({ type: "terminal", id, key });
      return;
    }

    const live = this.live.get(key);
    if (!live || live.settled) return;
    if (Object.hasOwn(update, "capabilities") || isCodeBuddyTerminal) {
      live.cancellable = meta.cancellable === true;
      live.cancelProtocol = meta.cancelProtocol;
    }
    if (isActiveChunk) {
      if (streamedChunk !== "") this.#appendChunk(live, streamedChunk);
    } else {
      this.#push(live, meta.output);
    }
    if (meta.label && meta.label !== live.label) {
      live.label = meta.label;
      this.#progress(live, meta.label);
    }
    if (next.exitStatus !== undefined) {
      addBoundedKey(this.completedKeys, key);
      addBoundedKey(this.settledWhileListed, key);
      this.#settle(live, terminalOutcome(meta, live.killRequested));
    }
  }

  #onTool(update) {
    const id = toolIdOf(update);
    if (id === "") return;
    const key = itemKey("tool_call", id);
    const meta = this.#meta(key, { type: "tool_call", id });
    const title = trimmed(toolField(update, "title")) || trimmed(toolField(update, "name"));
    if (title !== "") meta.label = oneLine(title, meta.label || `tool ${id}`);
    const status = trimmed(toolField(update, "status"));
    if (status !== "") meta.toolStatus = status;
    if (Object.hasOwn(update, "capabilities") || (isObject(update.toolCall) && Object.hasOwn(update.toolCall, "capabilities"))) {
      meta.cancellable = advertisedCancel(toolField(update, "capabilities"));
    }
    const live = this.live.get(key);
    if (!live && TERMINAL_TOOL_STATUS.has(meta.toolStatus)) {
      meta.output = "";
      return;
    }
    let streamedChunk = "";
    if (update.sessionUpdate === "tool_call_content_chunk") {
      streamedChunk = textOf(update.content);
      if (streamedChunk !== "") meta.output = boundedTail(`${meta.output || ""}${streamedChunk}`);
    } else if (toolField(update, "rawOutput") !== undefined || toolField(update, "content") !== undefined) {
      const text = extractOutputText({
        rawOutput: toolField(update, "rawOutput"),
        content: toolField(update, "content")
      });
      if (text !== "") meta.output = boundedTail(text);
    }
    if (!live || live.settled) return;
    live.cancellable = meta.cancellable === true;
    if (update.sessionUpdate === "tool_call_content_chunk") {
      if (streamedChunk !== "") this.#appendChunk(live, streamedChunk);
    } else {
      this.#push(live, meta.output);
    }
    const toolProgress = meta.toolStatus || (meta.label && meta.label !== live.label ? meta.label : "");
    if (toolProgress) this.#progress(live, toolProgress);
    if (TERMINAL_TOOL_STATUS.has(meta.toolStatus)) {
      addBoundedKey(this.settledWhileListed, key);
      this.#settle(live, toolOutcome(meta, live.killRequested));
    }
  }

  #onSubagentUpdate(update) {
    const id = trimmed(update.sessionId) || trimmed(update.id);
    if (id === "") return;
    const key = itemKey("subagent", id);
    const meta = this.#meta(key, { type: "subagent", id });
    const title = trimmed(update.title) || trimmed(update.description);
    if (title !== "") meta.label = oneLine(title, meta.label || `subagent ${id}`);
    if (Object.hasOwn(update, "capabilities")) meta.cancellable = advertisedCancel(update.capabilities);
    const status = normalizeSubagentStatus(Object.hasOwn(update, "state") ? update.state : update.status);
    if (status) meta.subStatus = status;
    const stop = trimmed(update.stopReason) || (isObject(update.state) ? trimmed(update.state.stopReason) : "");
    if (stop !== "") meta.detail = stop;
    this.#refresh(key);
  }

  #mergeGrokMeta(meta, raw) {
    const cmd = trimmed(raw.command);
    const desc = trimmed(raw.description);
    if (cmd !== "") meta.label = oneLine(cmd, meta.label || `task ${meta.id}`);
    else if (desc !== "" && meta.label === "") meta.label = oneLine(desc, `task ${meta.id}`);
    const kind = trimmed(raw.kind);
    if (kind !== "") meta.kind = kind;
    const callId = trimmed(raw.tool_call_id) || trimmed(raw.toolCallId);
    if (callId !== "") meta.toolCallId = callId;
    const outputFile = trimmed(raw.output_file) || trimmed(raw.outputFile);
    if (outputFile !== "") meta.outputFile = outputFile;
    if (typeof raw.exit_code === "number") meta.exitCode = raw.exit_code;
    else if (typeof raw.exitCode === "number") meta.exitCode = raw.exitCode;
    const sig = trimmed(raw.signal);
    if (sig !== "") meta.signal = sig;
    if (raw.explicitly_killed === true || raw.explicitlyKilled === true) meta.explicitlyKilled = true;
    if (typeof raw.output === "string" && raw.output !== "") meta.output = boundedTail(raw.output);
    meta.cancellable = true;
    meta.cancelProtocol = "grok";
  }

  #onGrokTaskBackgrounded(update) {
    const id = trimmed(update.task_id) || trimmed(update.taskId);
    if (id === "") return;
    const key = itemKey("grok_task", id);
    const meta = this.#meta(key, { type: "grok_task", id });
    this.#mergeGrokMeta(meta, update);
    if (this.completedKeys.has(key)) return;
    if (this.live.has(key)) {
      this.#refresh(key);
      return;
    }
    this.#start({ type: "grok_task", id, key });
  }

  #onGrokBackgroundTasks(update) {
    if (!Array.isArray(update.tasks)) return;
    const seen = new Set();
    for (const raw of update.tasks) {
      if (!isObject(raw)) continue;
      const id = trimmed(raw.task_id) || trimmed(raw.taskId);
      if (id === "") continue;
      const key = itemKey("grok_task", id);
      seen.add(key);
      const meta = this.#meta(key, { type: "grok_task", id });
      this.#mergeGrokMeta(meta, raw);
      const status = trimmed(raw.status).toLowerCase();
      if (status === "" || status === "running" || status === "working" || status === "pending") {
        if (this.completedKeys.has(key)) continue;
        if (this.live.has(key)) this.#refresh(key);
        else this.#start({ type: "grok_task", id, key });
      } else {
        meta.grokStatus = status;
        addBoundedKey(this.completedKeys, key);
        const live = this.live.get(key);
        if (live && !live.settled) {
          this.#pollOutputFile(live);
          this.#settle(live, grokOutcome(meta, live.killRequested));
        }
      }
    }
    for (const [key, entry] of [...this.live.entries()]) {
      if (entry.type !== "grok_task" || seen.has(key)) continue;
      addBoundedKey(this.completedKeys, key);
      this.#pollOutputFile(entry);
      this.#settle(entry, grokOutcome(this.meta.get(key), entry.killRequested));
    }
  }

  #onGrokTaskCompleted(update) {
    const snap = isObject(update.task_snapshot) ? update.task_snapshot : update;
    const id = trimmed(snap.task_id) || trimmed(snap.taskId);
    if (id === "") return;
    const key = itemKey("grok_task", id);
    const meta = this.#meta(key, { type: "grok_task", id });
    this.#mergeGrokMeta(meta, snap);
    addBoundedKey(this.completedKeys, key);
    const live = this.live.get(key);
    if (!live || live.settled) return;
    const hasSnapOutput = typeof snap.output === "string" && snap.output !== "";
    if (hasSnapOutput) this.#push(live, snap.output);
    else {
      this.#pollOutputFile(live);
      if (!meta.outputFile && meta.output) this.#push(live, meta.output);
    }
    this.#settle(live, grokOutcome(meta, live.killRequested));
  }

  #onAsyncTaskSpawned(update) {
    const id = trimmed(update.asyncTaskId);
    if (id === "") return;
    const key = itemKey("async_task", id);
    const meta = this.#meta(key, { type: "async_task", id });
    const label = trimmed(update.description) || trimmed(update.name);
    if (label !== "") meta.label = oneLine(label, `task ${id}`);
    const taskType = trimmed(update.taskType);
    if (taskType !== "") meta.kind = taskType;
    const callId = trimmed(update.toolCallId);
    if (callId !== "") meta.toolCallId = callId;
    const outputFile = trimmed(update.outputFilePath);
    if (outputFile !== "") meta.outputFile = outputFile;
    meta.cancellable = update.canStop !== false;
    meta.cancelProtocol = "claude_async_task";
    if (this.completedKeys.has(key)) return;
    if (this.live.has(key)) {
      this.#refresh(key);
      return;
    }
    this.#start({ type: "async_task", id, key });
  }

  #onAsyncTaskProgress(update) {
    const id = trimmed(update.asyncTaskId);
    if (id === "") return;
    const key = itemKey("async_task", id);
    const meta = this.#meta(key, { type: "async_task", id });
    const outputFile = trimmed(update.outputFilePath);
    if (outputFile !== "") meta.outputFile = outputFile;
    const line = trimmed(update.summary) || trimmed(update.description);
    const live = this.live.get(key);
    if (!live || live.settled) return;
    if (meta.outputFile) this.#ensureOutputFilePoller(live, meta);
    if (line !== "") this.#progress(live, line);
  }

  #onAsyncTaskStateUpdate(update) {
    const id = trimmed(update.asyncTaskId);
    if (id === "") return;
    const key = itemKey("async_task", id);
    const meta = this.#meta(key, { type: "async_task", id });
    const outputFile = trimmed(update.outputFilePath);
    if (outputFile !== "") meta.outputFile = outputFile;
    const state = trimmed(update.state).toLowerCase();
    if (state !== "") meta.asyncStatus = state;
    const summary = trimmed(update.summary);
    if (summary !== "") meta.detail = summary;
    const isNonTerminal = NON_TERMINAL_ASYNC_STATES.has(state);
    if (!isNonTerminal) addBoundedKey(this.completedKeys, key);
    const live = this.live.get(key);
    if (!live || live.settled) return;
    if (isNonTerminal) {
      if (meta.outputFile) this.#ensureOutputFilePoller(live, meta);
      if (summary !== "" || state !== "") this.#progress(live, summary || state);
      return;
    }
    this.#pollOutputFile(live);
    this.#settle(live, asyncTaskOutcome(meta, live.killRequested));
  }

  #applySnapshot(items) {
    const next = new Set(items.map((item) => item.key));
    for (const [key, entry] of [...this.live.entries()]) {
      if (entry.type === "grok_task" || entry.type === "async_task") continue;
      if (!next.has(key)) this.#settle(entry, this.#removalOutcome(entry));
    }
    for (const item of items) {
      if (this.settledWhileListed.has(item.key)) continue;
      if (this.live.has(item.key)) {
        this.#refresh(item.key);
        continue;
      }
      this.#start(item);
    }
    for (const key of [...this.settledWhileListed]) {
      if (!next.has(key)) this.settledWhileListed.delete(key);
    }
  }

  #removalOutcome(entry) {
    const meta = this.meta.get(entry.key);
    if (entry.type === "terminal") return terminalOutcome(meta, entry.killRequested);
    if (entry.type === "tool_call") return toolOutcome(meta, entry.killRequested);
    if (entry.type === "grok_task") return grokOutcome(meta, entry.killRequested);
    if (entry.type === "async_task") return asyncTaskOutcome(meta, entry.killRequested);
    return subagentOutcome(meta, entry.killRequested);
  }

  #start(item) {
    if (!this.jobs) return;
    const meta = this.#meta(item.key, item);
    const fallback = item.type === "terminal"
      ? `terminal ${item.id}`
      : (item.type === "tool_call" ? `tool ${item.id}` : (item.type === "subagent" ? `subagent ${item.id}` : `task ${item.id}`));
    const label = oneLine(meta.label, fallback);
    const kind = jobKindOf(item.type, meta);
    const toolCallId = item.type === "tool_call" ? item.id : trimmed(meta.toolCallId);
    let entry;
    try {
      const id = this.jobs.start({
        kind,
        label,
        ...(this.owner !== "" ? { owner: this.owner } : {}),
        ...(toolCallId !== "" ? { toolCall: { callId: toolCallId, rootCallId: toolCallId } } : {}),
        run: (job) => {
          const done = deferred();
          entry = {
            key: item.key,
            type: item.type,
            id: item.id,
            label,
            jobId: job.id,
            job,
            done,
            pushed: "",
            cancellable: meta.cancellable === true,
            cancelProtocol: meta.cancelProtocol || "",
            killRequested: false,
            killReason: "",
            killTimer: null,
            settled: false,
            outputFilePath: "",
            outputFileTimer: null,
            outputFileIdle: 0,
            outputFileEpoch: 0,
            outputFilePollToken: 0,
            fileState: null
          };
          this.live.set(item.key, entry);
          if (meta.output) this.#push(entry, meta.output);
          const progress = item.type === "tool_call"
            ? meta.toolStatus
            : (item.type === "subagent" ? meta.subStatus : "");
          if (progress && progress !== label) this.#progress(entry, progress);
          return {
            cancel: (reason) => this.#onKill(entry, reason),
            done: done.promise
          };
        }
      });
      if (entry) entry.jobId = id;
    } catch (err) {
      if (entry && entry.key) this.live.delete(entry.key);
      if (this.logger) {
        try { this.logger.warn(`dsh-acp-client: failed to register background job ${item.key}: ${err && err.message ? err.message : String(err)}`); } catch {}
      }
      return;
    }
    if (!entry || entry.settled) return;
    if (meta.outputFile) this.#ensureOutputFilePoller(entry, meta);
    if (item.type === "terminal" && meta.exitStatus !== undefined) {
      addBoundedKey(this.completedKeys, item.key);
      addBoundedKey(this.settledWhileListed, item.key);
      this.#settle(entry, terminalOutcome(meta, entry.killRequested));
    } else if (item.type === "tool_call" && TERMINAL_TOOL_STATUS.has(meta.toolStatus)) {
      addBoundedKey(this.settledWhileListed, item.key);
      this.#settle(entry, toolOutcome(meta, entry.killRequested));
    } else if (item.type === "async_task" && meta.asyncStatus && !NON_TERMINAL_ASYNC_STATES.has(meta.asyncStatus)) {
      addBoundedKey(this.completedKeys, item.key);
      this.#pollOutputFile(entry);
      this.#settle(entry, asyncTaskOutcome(meta, entry.killRequested));
    }
  }

  #ensureOutputFilePoller(entry, meta) {
    if (!entry || entry.settled || !meta || !meta.outputFile) return;
    const fileChanged = entry.outputFilePath !== meta.outputFile;
    if ((entry.outputFileTimer !== null || entry.outputFilePolling) && !fileChanged) return;
    if (fileChanged) {
      entry.outputFileEpoch = (entry.outputFileEpoch || 0) + 1;
      entry.outputFilePolling = false;
      entry.fileState = null;
    }
    entry.outputFilePath = meta.outputFile;
    this.#pollOutputFile(entry);
    entry.outputFileIdle = 0;
    this.#scheduleOutputFilePoller(entry);
  }

  #scheduleOutputFilePoller(entry) {
    if (!entry || entry.settled || this.pollIntervalMs <= 0) return;
    if (entry.outputFileTimer !== null) clearTimeout(entry.outputFileTimer);
    const epoch = entry.outputFileEpoch || 0;
    const idle = Math.max(0, Number(entry.outputFileIdle) || 0);
    const cap = Math.max(this.pollIntervalMs, OUTPUT_FILE_IDLE_POLL_MAX_MS);
    const delay = Math.min(cap, this.pollIntervalMs * 2 ** Math.min(idle, 10));
    const timer = setTimeout(() => {
      if (entry.outputFileTimer === timer) entry.outputFileTimer = null;
      if (entry.settled || (entry.outputFileEpoch || 0) !== epoch) return;
      Promise.resolve(this.#pollOutputFileAsync(entry)).finally(() => {
        if (entry.settled || (entry.outputFileEpoch || 0) !== epoch || entry.outputFileTimer !== null) return;
        this.#scheduleOutputFilePoller(entry);
      });
    }, delay);
    if (typeof timer.unref === "function") timer.unref();
    entry.outputFileTimer = timer;
  }

  #clearOutputFilePoller(entry) {
    if (!entry) return;
    entry.outputFileEpoch = (entry.outputFileEpoch || 0) + 1;
    if (entry.outputFileTimer !== null) {
      clearTimeout(entry.outputFileTimer);
      entry.outputFileTimer = null;
    }
  }

  #applyPollResult(entry, meta, res) {
    entry.fileState = res.state;
    if (!res.changed || res.text === "") {
      entry.outputFileIdle = Math.min(10, (Number(entry.outputFileIdle) || 0) + 1);
      return;
    }
    entry.outputFileIdle = 0;
    if (res.mode === "append") {
      this.#appendChunk(entry, res.text, false);
      meta.output = entry.pushed;
    } else if (res.mode === "jump") {
      this.#appendChunk(entry, res.text, true);
      entry.pushed = boundedTail(res.text);
      meta.output = entry.pushed;
    } else {
      meta.output = boundedTail(res.text);
      this.#push(entry, res.text);
    }
  }

  #pollOutputFile(entry) {
    if (!entry || entry.settled) return;
    const meta = this.meta.get(entry.key);
    if (!meta || !meta.outputFile) return;
    entry.outputFileEpoch = (entry.outputFileEpoch || 0) + 1;
    const res = pollOutputFileStateSync(meta.outputFile, entry.fileState, OUTPUT_FILE_MAX_TAIL_BYTES, this.allowedRoots);
    this.#applyPollResult(entry, meta, res);
  }

  #pollOutputFileAsync(entry) {
    if (!entry || entry.settled || entry.outputFilePolling) return undefined;
    const meta = this.meta.get(entry.key);
    if (!meta || !meta.outputFile) return undefined;
    const pollPath = meta.outputFile;
    const pollEpoch = entry.outputFileEpoch || 0;
    const pollToken = (entry.outputFilePollToken || 0) + 1;
    entry.outputFilePollToken = pollToken;
    entry.outputFilePolling = true;
    return pollOutputFileState(pollPath, entry.fileState, OUTPUT_FILE_MAX_TAIL_BYTES, this.allowedRoots)
      .then((res) => {
        if (!entry || entry.settled) return;
        if ((entry.outputFileEpoch || 0) !== pollEpoch || entry.outputFilePath !== pollPath) return;
        const curMeta = this.meta.get(entry.key);
        if (!curMeta || curMeta.outputFile !== pollPath) return;
        this.#applyPollResult(entry, curMeta, res);
      })
      .catch(() => {})
      .finally(() => {
        if (entry.outputFilePollToken === pollToken) entry.outputFilePolling = false;
      });
  }

  #refresh(key) {
    const meta = this.meta.get(key);
    const live = this.live.get(key);
    if (!meta || !live || live.settled) return;
    live.cancellable = meta.cancellable === true;
    live.cancelProtocol = meta.cancelProtocol || "";
    if (meta.output) this.#push(live, meta.output);
    if (meta.outputFile) this.#ensureOutputFilePoller(live, meta);
    const progress = live.type === "tool_call"
      ? meta.toolStatus
      : (live.type === "subagent" ? meta.subStatus : "");
    if (progress && progress !== live.label) this.#progress(live, progress);
  }

  #push(entry, next) {
    const delta = outputDelta(entry.pushed, next);
    if (delta.text !== "") this.#appendChunk(entry, delta.text, delta.gap);
    entry.pushed = boundedTail(delta.previous);
  }

  #appendChunk(entry, text, gap = false) {
    if (!text) return;
    try { entry.job.append(text, gap ? { gapBefore: true } : undefined); } catch {}
    entry.pushed = boundedTail(`${entry.pushed || ""}${text}`);
  }

  #progress(entry, line) {
    const text = oneLine(line, "");
    if (text === "" || !entry || !entry.job) return;
    try { entry.job.updateProgress(text); } catch {}
  }

  #onKill(entry, reason) {
    if (!entry || entry.settled) return;
    const killReason = typeof reason === "string" ? reason : "";
    const teardown = TEARDOWN_REASONS.has(killReason);
    if (entry.killRequested && !teardown) return;
    if (!teardown) {
      if (!entry.cancellable) {
        throw new Error("this background job cannot be stopped from DSH");
      }
      const sent = this.cancel({
        type: entry.type,
        id: entry.id,
        sessionId: entry.type === "subagent" ? entry.id : "",
        cancellable: true,
        cancelProtocol: entry.cancelProtocol || ""
      });
      if (!sent) {
        throw new Error("failed to send stop request to ACP agent");
      }
      entry.killRequested = true;
      entry.killReason = killReason;
      if (this.killSettleTimeoutMs > 0 && entry.killTimer === null) {
        const timer = setTimeout(() => {
          entry.killTimer = null;
          if (!entry.settled) {
            addBoundedKey(this.settledWhileListed, entry.key);
            if (
              entry.type === "grok_task"
              || entry.type === "async_task"
              || (entry.type === "terminal" && entry.cancelProtocol === "codebuddy")
            ) {
              addBoundedKey(this.completedKeys, entry.key);
            }
            this.#settle(entry, outcome("killed", "kill timeout"));
          }
        }, this.killSettleTimeoutMs);
        if (typeof timer.unref === "function") timer.unref();
        entry.killTimer = timer;
      }
      return;
    }
    const alreadyRequested = entry.killRequested;
    entry.killRequested = true;
    entry.killReason = killReason;
    if (!alreadyRequested && entry.cancellable) {
      try {
        this.cancel({
          type: entry.type,
          id: entry.id,
          sessionId: entry.type === "subagent" ? entry.id : "",
          cancellable: true,
          cancelProtocol: entry.cancelProtocol || ""
        });
      } catch {}
    }
    this.#settle(entry, outcome("killed"));
  }

  #settle(entry, result) {
    if (!entry || entry.settled) return;
    entry.settled = true;
    if (entry.killTimer !== null) {
      clearTimeout(entry.killTimer);
      entry.killTimer = null;
    }
    this.#clearOutputFilePoller(entry);
    entry.fileState = null;
    entry.pushed = "";
    this.live.delete(entry.key);
    this.terminals.delete(entry.key);
    const meta = this.meta.get(entry.key);
    if (meta) meta.output = "";
    try { entry.done.resolve(result); } catch {}
  }
}

export function attachBackgroundJobs(host, { jobs, owner, agentId, logger, allowedRoots } = {}) {
  if (!host || typeof host !== "object") return null;
  const resolvedAgentId = trimmed(agentId) || trimmed(host.agentId);
  if (!host.backgroundJobs) {
    const bridge = new BackgroundJobs({
      jobs,
      owner,
      agentId: resolvedAgentId,
      logger,
      allowedRoots,
      cancel: (target) => (typeof host.cancelBackground === "function" ? host.cancelBackground(target) : false)
    });
    host.backgroundJobs = bridge;
    host.onSessionEvent = (params) => {
      bridge.ingest(params, {
        rootSessionId: trimmed(host.sessionId),
        replaying: host.replaying === true
      });
    };
  } else {
    host.backgroundJobs.setContext({ jobs, owner, agentId: resolvedAgentId, logger, allowedRoots });
  }
  return host.backgroundJobs;
}
