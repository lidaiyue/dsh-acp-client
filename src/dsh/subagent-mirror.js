/**
 * Single-source-of-truth DSH child Session mirror for ACP subagents.
 *
 * Compared to dual-state-machine approaches (manual Session + fake `startActivation`
 * with `AsyncLocalStorage`), this mirror writes ONLY the official DSH session log
 * facts verified against `@deepseek-ai/dsh-subagent`:
 * - Child session header (`origin: "subagent"`, `parentSession`, `delegationDepth`)
 * - `subagent/descriptor` (`version: 3`, `mode: "one-shot"`, `provider: "acp"`, `label`)
 * - Parent `subagent/catalog` (`version: 1`, `mode: "one-shot"`, `childId`, `childCreatedAt`, `label`)
 * - DSH 0.3+: `sessionData.create()` -> `sessions.prepare()` -> `data.flush()` ->
 *   `sessions.enter()` -> `sessions.announce()`, live persistence routed automatically
 *   by `session/event` and flushed via `sessions.flush()`.
 * - DSH 0.2: `sessions.create()` + coalesced delta persistence via `sessionPersistence`.
 *
 * Supports multi-turn reuse: `endTurn()` closes the current turn without sealing the
 * mirror; subsequent activity on the same ACP child session opens `turn + 1` cleanly.
 * `close()` flushes and closes the durable handle at parent session cleanup.
 */

import { randomUUID } from "node:crypto";
import { isAbs, str, trimmed } from "../util.js";
import { extractTodosFromCall } from "./tool-mapper.js";
import { buildToolResultMessage as createToolResultMessage } from "./tool-executor.js";

const SUBAGENT_DESCRIPTOR_VERSION = 3;
const PERSIST_WAIT_MS = 2000;
const DEFAULT_STREAM_FLUSH_INTERVAL_MS = 1500;
const STREAM_FLUSH_TEXT_MIN_CHARS = 120;
const STREAM_FLUSH_THOUGHT_MIN_CHARS = 240;
const MAX_EMITTED_TEXT_TRACK_CHARS = 64 * 1024;

const SURFACE_TYPES = new Set([
  "system/message",
  "developer/message",
  "user/message",
  "assistant/message",
  "tool/result"
]);

const PERSIST_HEADER_KEYS = new Set([
  "version",
  "id",
  "createdAt",
  "isSeeded",
  "delegationDepth",
  "cwd",
  "parentSession",
  "origin",
  "agentPreset"
]);

function textBlock(text) {
  return { type: "text", text: str(text) };
}

const SESSION_APPEND_LISTENERS = new WeakMap();

function appendSafe(session, type, data, opts, warn) {
  if (!session || typeof session.append !== "function") return undefined;
  try {
    const res = SURFACE_TYPES.has(type)
      ? session.append(type, data, opts && typeof opts === "object" ? opts : { surfaceOp: "append" })
      : session.append(type, data);
    const listener = SESSION_APPEND_LISTENERS.get(session);
    if (listener) listener(res, type);
    return res;
  } catch (err) {
    if (typeof warn === "function") warn(`subagent mirror append "${type}" failed: ${err && err.message ? err.message : String(err)}`);
    return undefined;
  }
}

function withTimeout(promise, ms) {
  if (!promise || typeof promise.then !== "function") return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(undefined);
    }, ms);
    if (typeof timer.unref === "function") timer.unref();
    promise.then(
      (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } },
      () => { if (!settled) { settled = true; clearTimeout(timer); resolve(undefined); } }
    );
  });
}

function snapshotEvents(session) {
  if (!session) return [];
  if (typeof session.snapshotEvents === "function") {
    try {
      const evs = session.snapshotEvents();
      return Array.isArray(evs) ? [...evs] : [];
    } catch {
      return [];
    }
  }
  return Array.isArray(session.events) ? [...session.events] : [];
}

function eventLogOf(session) {
  return snapshotEvents(session).filter((ev) => ev && typeof ev === "object" && ev.type && ev.type !== "session");
}

function persistenceHeaderOf(session) {
  if (!session) return undefined;
  const src = session.header && typeof session.header === "object" ? session.header : {};
  const id = src.id !== undefined && src.id !== null ? src.id : session.id;
  if (id === undefined || id === null || String(id).trim() === "") return undefined;
  const createdAt = typeof src.createdAt === "number" && Number.isSafeInteger(src.createdAt) && src.createdAt >= 0
    ? src.createdAt
    : Date.now();
  const header = {
    version: typeof src.version === "number" && Number.isSafeInteger(src.version) ? src.version : 4,
    id,
    createdAt,
    isSeeded: src.isSeeded === true
  };
  if (trimmed(src.cwd) !== "") header.cwd = src.cwd;
  if (src.parentSession !== undefined && src.parentSession !== null) header.parentSession = src.parentSession;
  if (src.origin === "subagent") header.origin = "subagent";
  if (typeof src.delegationDepth === "number" && Number.isSafeInteger(src.delegationDepth) && src.delegationDepth >= 0) {
    header.delegationDepth = src.delegationDepth;
  }
  if (trimmed(src.agentPreset) !== "") header.agentPreset = trimmed(src.agentPreset);
  for (const key of Object.keys(header)) {
    if (!PERSIST_HEADER_KEYS.has(key)) delete header[key];
  }
  return header;
}

function isAlreadyExists(err) {
  if (!err) return false;
  return err.name === "SessionAlreadyExistsError" || /already exists/i.test(String(err.message || err));
}

async function readStoredCount(file) {
  if (!file || typeof file.read !== "function") return 0;
  try {
    const res = await file.read();
    const events = res && Array.isArray(res.events) ? res.events : (Array.isArray(res) ? res : []);
    return events.filter((e) => e && e.type !== "session").length;
  } catch {
    return 0;
  }
}

function buildAssistantMessage(thought, text, toolCalls) {
  const content = [];
  if (trimmed(thought) !== "") content.push({ type: "reasoning", text: thought });
  if (trimmed(text) !== "") content.push(textBlock(text));
  if (Array.isArray(toolCalls)) {
    for (const tc of toolCalls) content.push(tc);
  }
  if (content.length === 0) return null;
  return {
    id: randomUUID(),
    role: "assistant",
    content,
    source: { kind: "model", provider: "acp", model: "acp" }
  };
}

function buildAssistantStream(text) {
  if (typeof text !== "string" || text === "") return [];
  return [{ type: "text-chunks", time0: Date.now(), index: 0, dt: [0], texts: [text] }];
}

function buildUserMessage(text) {
  return {
    id: randomUUID(),
    role: "user",
    content: [textBlock(text)],
    source: { kind: "user" }
  };
}

function buildToolResultMessage(callId, content, isError) {
  const blocks = Array.isArray(content) && content.length > 0 ? content : [textBlock("")];
  return createToolResultMessage({ callId, content: blocks, isError });
}

export function startMirroredSubagent(options = {}) {
  try {
    const logger = options.logger;
    const logWarn = (msg) => {
      if (logger && typeof logger.warn === "function") {
        try { logger.warn(`[dsh-acp-client] ${msg}`); } catch {}
      }
    };

    const sessions = options.sessions;
    const sessionData = options.sessionData;
    const hasLegacyCreate = Boolean(sessions && typeof sessions.create === "function");
    const hasV3Create = Boolean(
      !hasLegacyCreate
      && sessions
      && typeof sessions.prepare === "function"
      && typeof sessions.enter === "function"
      && typeof sessions.announce === "function"
      && sessionData
      && typeof sessionData.create === "function"
    );
    if (!hasLegacyCreate && !hasV3Create) {
      logWarn("subagent mirror unavailable: sessions service supports neither DSH 0.2 create() nor DSH 0.3 prepare()/enter()/announce() + sessionData.create()");
      return null;
    }

    const parentAgent = options.parentAgent;
    const parentSession = (parentAgent && parentAgent.session) || options.parentSession || undefined;
    const statusCtx = options.ctx || (parentAgent && parentAgent.ctx) || undefined;
    const onStatusChange = typeof options.onStatusChange === "function" ? options.onStatusChange : undefined;
    const name = trimmed(options.name) || "agent";
    const label = trimmed(options.label) || name;
    const agentLabel = trimmed(options.agentLabel);
    const initialPrompt = trimmed(options.prompt) || label;

    const rawCwd = trimmed(options.cwd) || trimmed(parentSession && parentSession.header && parentSession.header.cwd);
    const cwd = isAbs(rawCwd) ? rawCwd : "";
    const childId = trimmed(options.childId) || randomUUID();

    const meta = { origin: "subagent" };
    const parentId = (parentSession && parentSession.id !== undefined && parentSession.id !== null)
      ? parentSession.id
      : (parentAgent && parentAgent.id !== undefined && parentAgent.id !== null ? parentAgent.id : undefined);
    if (parentId !== undefined) meta.parentSession = parentId;
    if (cwd !== "") meta.cwd = cwd;
    const depth = parentSession && parentSession.header && typeof parentSession.header.delegationDepth === "number"
      ? parentSession.header.delegationDepth + 1
      : 1;
    if (Number.isSafeInteger(depth) && depth >= 0) meta.delegationDepth = depth;

    let session;
    let resolvedId = childId;
    let sessionDataHandle = null;
    let detachSession = null;
    let initReady = false;
    let initFailed = false;
    let runningEmitted = false;
    const pendingOps = [];

    function emitStatus(running) {
      const next = Boolean(running);
      if (next === runningEmitted) return;
      runningEmitted = next;
      if (onStatusChange) {
        try { onStatusChange(resolvedId, next); } catch {}
      }
      if (statusCtx && typeof statusCtx.emit === "function") {
        try { statusCtx.emit("api-session/status", resolvedId, next); } catch {}
      }
    }

    function emitDescriptorAndCatalog(targetSession, id) {
      // Official v3 one-shot descriptor on child + v1 one-shot catalog fact on parent.
      appendSafe(targetSession, "subagent/descriptor", {
        version: SUBAGENT_DESCRIPTOR_VERSION,
        mode: "one-shot",
        provider: "acp",
        ...(label !== "" ? { label } : {})
      }, undefined, logWarn);
      if (parentSession) {
        appendSafe(parentSession, "subagent/catalog", {
          version: 1,
          childId: id,
          childCreatedAt: (targetSession.header && typeof targetSession.header.createdAt === "number")
            ? targetSession.header.createdAt
            : Date.now(),
          mode: "one-shot",
          label
        }, undefined, logWarn);
      }
    }

    let initPromise = Promise.resolve();
    if (hasLegacyCreate) {
      try {
        session = sessions.create(childId, { meta });
      } catch {
        try { session = sessions.create(undefined, { meta }); } catch { return null; }
      }
      if (!session || session.id === undefined || session.id === null) return null;
      resolvedId = String(session.id);
      initReady = true;
      emitDescriptorAndCatalog(session, resolvedId);
    } else {
      // DSH 0.3+: sessionData.create() -> sessions.prepare() -> data.flush() -> enter() -> announce().
      // Live events after announce are routed automatically by persistence's `session/event` listener.
      initPromise = (async () => {
        let data = null;
        let detach = null;
        try {
          data = await sessionData.create(resolvedId, meta);
          const prepared = sessions.prepare(data, { mode: "create" });
          // Only flush pre-entry prefix before enter(); calling data.flush() after enter can duplicate events.
          if (typeof data.flush === "function") await data.flush();
          detach = sessions.enter(prepared);
          sessions.announce(prepared);
          session = prepared;
          sessionDataHandle = data;
          detachSession = detach;
          initReady = true;
          emitDescriptorAndCatalog(prepared, resolvedId);
          while (pendingOps.length > 0) {
            const op = pendingOps.shift();
            try { op(); } catch {}
          }
        } catch (err) {
          initFailed = true;
          pendingOps.length = 0;
          emitStatus(false);
          if (typeof detach === "function") {
            try { detach(); } catch {}
          }
          if (data && typeof data.close === "function") {
            try { await data.close(); } catch {}
          }
          logWarn(`subagent mirror init failed for ${resolvedId}: ${err && err.message ? err.message : String(err)}`);
        }
      })();
    }

    function runOrQueue(op) {
      if (initFailed) return undefined;
      if (initReady && session) return op();
      pendingOps.push(op);
      return undefined;
    }

    const persistence = hasLegacyCreate ? options.sessionPersistence : null;
    let persistFile = null;
    let persistedCount = 0;
    let persistDirty = false;
    let persistScheduled = false;
    let persistClosed = false;
    let persistChain = Promise.resolve();
    let pendingPersistEvents = [];
    let pendingBaseCount = 0;

    const recordPending = (event) => {
      if (!persistence || persistClosed || !event || typeof event !== "object" || !event.type || event.type === "session") return;
      pendingPersistEvents.push(event);
    };

    if (persistence && session && typeof session === "object") {
      // Capture any descriptor already appended during synchronous legacy setup.
      pendingPersistEvents = eventLogOf(session);
      pendingBaseCount = 0;
      const targetSession = session;
      SESSION_APPEND_LISTENERS.set(targetSession, (res, type) => {
        if (!persistence || persistClosed || pendingPersistEvents === null) return;
        if (res && typeof res === "object" && res.type) {
          recordPending(res);
        } else if (Array.isArray(targetSession.events) && targetSession.events.length > 0) {
          const last = targetSession.events[targetSession.events.length - 1];
          if (last && last.type === type) recordPending(last);
        } else {
          pendingPersistEvents = null;
        }
      });
    }

    async function acquireFile() {
      if (persistFile && !persistClosed) return persistFile;
      if (!persistence || typeof persistence.create !== "function") return null;
      const header = persistenceHeaderOf(session);
      if (!header) return null;
      const opts = {};
      if (typeof session.inheritedEventCount === "number") opts.inheritedEventCount = session.inheritedEventCount;
      try {
        persistFile = await persistence.create(header, opts);
        persistedCount = 0;
        pendingBaseCount = 0;
      } catch (err) {
        if (!isAlreadyExists(err) || typeof persistence.open !== "function") throw err;
        persistFile = await persistence.open(header.id, "write");
        persistedCount = await readStoredCount(persistFile);
        pendingPersistEvents = null;
      }
      return persistFile;
    }

    async function flushOnce({ closeFile = false } = {}) {
      let file = persistFile;
      try {
        if (persistClosed) return;
        file = await acquireFile();
        if (file) {
          let batch;
          if (Array.isArray(pendingPersistEvents)) {
            const skip = Math.max(0, persistedCount - pendingBaseCount);
            batch = skip > 0 ? pendingPersistEvents.slice(skip) : pendingPersistEvents;
            pendingPersistEvents = [];
            pendingBaseCount = persistedCount + batch.length;
          } else {
            const events = eventLogOf(session);
            batch = events.slice(persistedCount);
            pendingPersistEvents = [];
            pendingBaseCount = events.length;
          }
          if (batch.length > 0 && typeof file.append === "function") {
            await file.append(batch);
            persistedCount += batch.length;
            pendingBaseCount = persistedCount;
          }
          if (typeof file.flush === "function") await file.flush();
        }
      } catch {
        // Best-effort persistence: never stall parent turn.
        pendingPersistEvents = null;
      } finally {
        if (closeFile && !persistClosed) {
          persistClosed = true;
          const target = file || persistFile;
          if (target && typeof target.close === "function") {
            try { await target.close(); } catch {}
          }
        }
      }
    }

    function kickPersist() {
      if (!persistence || persistClosed) return;
      persistDirty = true;
      if (persistScheduled) return;
      persistScheduled = true;
      persistChain = persistChain.then(async () => {
        while (persistDirty && !persistClosed) {
          persistDirty = false;
          await flushOnce({ closeFile: false });
        }
        persistScheduled = false;
      }).catch(() => {
        persistScheduled = false;
      });
    }

    async function flushV3({ closeHandle = false } = {}) {
      await initPromise;
      if (session && typeof sessions.flush === "function" && detachSession !== null) {
        try { await sessions.flush(session); } catch {}
      }
      if (closeHandle) {
        if (typeof detachSession === "function") {
          const detach = detachSession;
          detachSession = null;
          try { detach(); } catch {}
        }
        if (sessionDataHandle && typeof sessionDataHandle.close === "function") {
          const dh = sessionDataHandle;
          sessionDataHandle = null;
          try { await dh.close(); } catch {}
        }
      }
    }

    let turn = 0;
    let step = 1;
    let turnOpen = false;
    let closed = false;
    let closePromise = null;
    let pendingThought = "";
    let pendingText = "";
    let emittedAssistantTail = "";
    let emittedAssistantChars = 0;
    let emittedAssistantTruncated = false;
    let turnHasActivity = false;
    let streamFlushTimer = null;
    const streamFlushIntervalMs = Number.isFinite(options.streamFlushIntervalMs)
      ? Math.max(0, Number(options.streamFlushIntervalMs))
      : DEFAULT_STREAM_FLUSH_INTERVAL_MS;
    const toolCalls = new Map();

    function recordEmittedAssistantText(text) {
      if (typeof text !== "string" || text === "") return;
      emittedAssistantChars += text.length;
      if (emittedAssistantTail.length + text.length <= MAX_EMITTED_TEXT_TRACK_CHARS) {
        emittedAssistantTail += text;
      } else {
        emittedAssistantTruncated = true;
        const combined = emittedAssistantTail + text;
        emittedAssistantTail = combined.slice(combined.length - MAX_EMITTED_TEXT_TRACK_CHARS);
      }
    }

    function unemittedDeltaFromText(rawText) {
      if (typeof rawText !== "string" || rawText === "") return "";
      if (emittedAssistantChars === 0) return rawText;
      const tText = trimmed(rawText);
      if (tText === "") return "";

      if (!emittedAssistantTruncated) {
        const emitted = emittedAssistantTail;
        if (rawText.startsWith(emitted)) return rawText.slice(emitted.length);
        const tEmitted = trimmed(emitted);
        if (tEmitted !== "") {
          if (tEmitted === tText || emitted.includes(tText)) return "";
          if (tText.startsWith(tEmitted)) return tText.slice(tEmitted.length);
        }
        return rawText;
      }

      if (rawText.length >= emittedAssistantChars) {
        const tailStart = emittedAssistantChars - emittedAssistantTail.length;
        if (rawText.slice(tailStart, emittedAssistantChars) === emittedAssistantTail) {
          return rawText.slice(emittedAssistantChars);
        }
      }
      if (emittedAssistantTail.includes(tText)) return "";
      return rawText;
    }

    function clearStreamFlushTimer() {
      if (streamFlushTimer !== null) {
        clearTimeout(streamFlushTimer);
        streamFlushTimer = null;
      }
    }

    function scheduleStreamFlush() {
      if (closed || !turnOpen || streamFlushIntervalMs <= 0 || streamFlushTimer !== null) return;
      const ready = pendingText.includes("\n")
        || pendingText.length >= STREAM_FLUSH_TEXT_MIN_CHARS
        || pendingThought.length >= STREAM_FLUSH_THOUGHT_MIN_CHARS;
      if (!ready) return;
      streamFlushTimer = setTimeout(() => {
        streamFlushTimer = null;
        flushAssistantBuffer();
      }, streamFlushIntervalMs);
      if (typeof streamFlushTimer.unref === "function") streamFlushTimer.unref();
    }

    function ensureTurnOpen(userPrompt = "") {
      if (closed || turnOpen) return;
      turn += 1;
      step = 1;
      pendingThought = "";
      pendingText = "";
      emittedAssistantTail = "";
      emittedAssistantChars = 0;
      emittedAssistantTruncated = false;
      turnHasActivity = false;
      toolCalls.clear();
      clearStreamFlushTimer();
      turnOpen = true;
      const openTurn = turn;
      const openStep = step;
      const promptBody = trimmed(userPrompt);
      runOrQueue(() => {
        appendSafe(session, "turn/start", { turn: openTurn }, undefined, logWarn);
        if (promptBody !== "") {
          appendSafe(session, "user/message", buildUserMessage(promptBody), { surfaceOp: "append" }, logWarn);
        }
        appendSafe(session, "step/start", { turn: openTurn, step: openStep }, undefined, logWarn);
        emitStatus(true);
      });
      kickPersist();
    }

    function flushAssistantBuffer() {
      clearStreamFlushTimer();
      if (!turnOpen) return;
      const thought = pendingThought;
      const text = pendingText;
      pendingThought = "";
      pendingText = "";
      const msg = buildAssistantMessage(thought, text);
      if (!msg) return;
      turnHasActivity = true;
      if (text !== "") recordEmittedAssistantText(text);
      const curTurn = turn;
      const curStep = step;
      const stream = buildAssistantStream(text);
      runOrQueue(() => {
        appendSafe(session, "assistant/message", {
          turn: curTurn,
          step: curStep,
          message: msg,
          stream
        }, { surfaceOp: "append" }, logWarn);
      });
      kickPersist();
    }

    // Open initial turn immediately so clicking the catalog row mid-turn shows context.
    ensureTurnOpen(initialPrompt);

    const handle = {
      childId: resolvedId,
      name,
      label,
      acpSessionId: trimmed(options.acpSessionId),
      ready: initPromise,
      get session() {
        return session;
      },

      isTurnOpen() {
        return turnOpen;
      },

      hasActivity() {
        return turnHasActivity || pendingText !== "" || pendingThought !== "" || toolCalls.size > 0;
      },

      appendUserMessage(text, { append = false } = {}) {
        if (closed) return;
        const body = trimmed(text);
        if (body === "") return;
        if (!turnOpen) {
          // Multi-turn reuse: parent sent a new message to an idle child session.
          ensureTurnOpen(body);
          return;
        }
        if (!append && turn === 1 && body === initialPrompt) return;
        const msg = buildUserMessage(body);
        runOrQueue(() => {
          appendSafe(session, "user/message", msg, { surfaceOp: "append" }, logWarn);
        });
        kickPersist();
      },

      appendThought(text) {
        if (closed || typeof text !== "string" || text === "") return;
        if (!turnOpen) ensureTurnOpen("");
        pendingThought += text;
        scheduleStreamFlush();
      },

      appendAssistantChunk(text) {
        if (closed || typeof text !== "string" || text === "") return;
        if (!turnOpen) ensureTurnOpen("");
        pendingText += text;
        scheduleStreamFlush();
      },

      flushPending() {
        flushAssistantBuffer();
      },

      recordTool(mappedCall, outcome, terminal) {
        if (closed || !mappedCall) return;
        const callId = trimmed(mappedCall.id) || trimmed(mappedCall.callId);
        if (callId === "") return;
        if (!turnOpen) ensureTurnOpen("");

        const curTurn = turn;
        const curStep = step;
        let rec = toolCalls.get(callId);
        if (!rec) {
          clearStreamFlushTimer();
          const thought = pendingThought;
          const text = pendingText;
          pendingThought = "";
          pendingText = "";
          if (text !== "") recordEmittedAssistantText(text);
          turnHasActivity = true;

          const toolName = trimmed(mappedCall.name) || "unknown";
          const toolArgs = typeof mappedCall.arguments === "string" ? mappedCall.arguments : "{}";
          // DSH V4 requires every `tool/call` to be advertised first by a matching
          // `tool-call` block in an `assistant/message` within the same (turn, step).
          const advertiseMsg = buildAssistantMessage(thought, text, [
            { type: "tool-call", id: callId, name: toolName, arguments: toolArgs }
          ]);
          const advertiseStream = buildAssistantStream(text);

          rec = { callId, callSeq: undefined, resultWritten: false };
          toolCalls.set(callId, rec);
          const callPayload = {
            turn: curTurn,
            step: curStep,
            callId,
            name: toolName,
            arguments: toolArgs
          };
          runOrQueue(() => {
            if (advertiseMsg) {
              appendSafe(session, "assistant/message", {
                turn: curTurn,
                step: curStep,
                message: advertiseMsg,
                stream: advertiseStream
              }, { surfaceOp: "append" }, logWarn);
            }
            const ev = appendSafe(session, "tool/call", callPayload, undefined, logWarn);
            rec.callSeq = ev && ev.seq;
          });
          kickPersist();
        } else {
          flushAssistantBuffer();
        }
        if (terminal && !rec.resultWritten) {
          rec.resultWritten = true;
          const content = outcome && Array.isArray(outcome.content) ? outcome.content : [textBlock("")];
          const isError = Boolean(outcome && outcome.isError);
          const todos = (trimmed(mappedCall.name) === "todo_write" && !isError)
            ? extractTodosFromCall(undefined, mappedCall)
            : undefined;
          const data = {
            turn: curTurn,
            step: curStep,
            message: buildToolResultMessage(callId, content, isError)
          };
          if (isError && outcome && outcome.error && outcome.error.info) data.error = outcome.error.info;
          if (outcome && outcome.meta !== undefined) data.meta = outcome.meta;
          runOrQueue(() => {
            if (todos !== undefined) {
              appendSafe(session, "todo/write", { todos }, undefined, logWarn);
            }
            const opts = { surfaceOp: "append" };
            if (rec.callSeq !== undefined) opts.sourceEventSeqs = [rec.callSeq];
            appendSafe(session, "tool/result", data, opts, logWarn);
          });
          kickPersist();
        }
      },

      endTurn({ text = "", failed = false, cancelled = false } = {}) {
        clearStreamFlushTimer();
        if (closed || !turnOpen) return;
        const curTurn = turn;
        const curStep = step;
        const rawText = typeof text === "string" ? text : "";
        const failureMessage = trimmed(rawText) || trimmed(pendingText);
        const delta = unemittedDeltaFromText(rawText);
        const tDelta = trimmed(delta);
        const tPending = trimmed(pendingText);

        let finalEmitText = "";
        if (tPending === "") {
          finalEmitText = tDelta !== "" ? delta : "";
        } else if (tDelta === "") {
          finalEmitText = pendingText;
        } else if (delta.includes(tPending) || tDelta.includes(tPending)) {
          finalEmitText = delta;
        } else if (pendingText.includes(tDelta) || tPending.includes(tDelta)) {
          finalEmitText = pendingText;
        } else {
          finalEmitText = `${pendingText.trimEnd()}\n\n${delta.trimStart()}`;
        }

        const shouldEmitText = trimmed(finalEmitText) !== "";
        let assistantEvent = null;
        if (shouldEmitText || trimmed(pendingThought) !== "") {
          const thought = pendingThought;
          pendingThought = "";
          pendingText = "";
          const emitBody = shouldEmitText ? finalEmitText : "";
          const msg = buildAssistantMessage(thought, emitBody);
          if (msg) {
            turnHasActivity = true;
            if (emitBody !== "") recordEmittedAssistantText(emitBody);
            assistantEvent = {
              turn: curTurn,
              step: curStep,
              message: msg,
              stream: buildAssistantStream(emitBody)
            };
          }
        } else {
          pendingThought = "";
          pendingText = "";
          if (!turnHasActivity && !failed && !cancelled) {
            const providerNote = agentLabel !== "" ? `（${agentLabel}）` : "";
            const note = `上游 ACP 服务端${providerNote}未推送该子智能体的执行过程与输出，结果已直接汇总至主对话。`;
            const msg = buildAssistantMessage("", note);
            if (msg) {
              assistantEvent = {
                turn: curTurn,
                step: curStep,
                message: msg,
                stream: buildAssistantStream(note)
              };
            }
          }
        }

        const unresolvedTools = [];
        for (const rec of toolCalls.values()) {
          if (!rec.resultWritten) {
            rec.resultWritten = true;
            unresolvedTools.push(rec);
          }
        }
        const reason = cancelled
          ? { kind: "aborted", reason: { kind: "parent" } }
          : failed
            ? { kind: "error", error: { message: failureMessage || "subagent failed", code: "UNKNOWN" } }
            : { kind: "completed" };
        turnOpen = false;
        runOrQueue(() => {
          // DSH V4 requires every advertised tool call to be resolved before step/end.
          for (const rec of unresolvedTools) {
            const fallbackText = cancelled ? "Cancelled" : (failed ? "Tool execution failed" : "Tool execution incomplete");
            const errInfo = cancelled
              ? { name: "AbortError", code: "interrupted" }
              : { name: "ToolError", code: "TOOL_FAILED" };
            const opts = { surfaceOp: "append" };
            if (rec.callSeq !== undefined) opts.sourceEventSeqs = [rec.callSeq];
            appendSafe(session, "tool/result", {
              turn: curTurn,
              step: curStep,
              message: buildToolResultMessage(rec.callId, [textBlock(fallbackText)], true),
              error: errInfo
            }, opts, logWarn);
          }
          if (assistantEvent) {
            appendSafe(session, "assistant/message", assistantEvent, { surfaceOp: "append" }, logWarn);
          }
          appendSafe(session, "step/end", { turn: curTurn, step: curStep }, undefined, logWarn);
          appendSafe(session, "turn/end", { turn: curTurn, reason }, undefined, logWarn);
          emitStatus(false);
        });
        kickPersist();
      },

      flush() {
        if (closed) return closePromise || Promise.resolve();
        flushAssistantBuffer();
        const run = hasV3Create
          ? () => flushV3({ closeHandle: false })
          : () => flushOnce({ closeFile: false });
        const op = persistChain.then(run, run);
        persistChain = op.catch(() => {});
        return withTimeout(op, PERSIST_WAIT_MS);
      },

      close({ text = "", failed = false, cancelled = false } = {}) {
        clearStreamFlushTimer();
        if (closePromise) return closePromise;
        if (turnOpen) handle.endTurn({ text, failed, cancelled });
        closed = true;
        emitStatus(false);
        const run = hasV3Create
          ? () => flushV3({ closeHandle: true })
          : () => flushOnce({ closeFile: true });
        const op = persistChain.then(run, run);
        persistChain = op.catch(() => {});
        closePromise = withTimeout(op, PERSIST_WAIT_MS);
        return closePromise;
      }
    };

    return handle;
  } catch {
    return null;
  }
}
