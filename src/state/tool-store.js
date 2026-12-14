/**
 * Zed-style idempotent ToolCallStore.
 *
 * Each tool call is keyed by its explicit `toolCallId` (scoped per session so a
 * child session's toolCallId can never collide with a parent's). Every incoming
 * `tool_call`, `tool_call_update`, or `tool_call_content_chunk` merges cleanly
 * into the same record and notifies waiters once terminal.
 */

import { deferred, isObject, trimmed } from "../util.js";
import { extractLinkedSessionIds, mergeToolContent } from "../protocol/schema.js";
import { detectOfficialName, isGenericTitle, isIncrementalTodoTool, isTerminalStatus, isWeakSubagentLabel, looksLikeToolName } from "../dsh/tool-mapper.js";

function takeField(target, key, value) {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") {
    const t = value.trim();
    if (t === "") return false;
    if (key === "title" && isGenericTitle(t)) return false;
    if (key === "name" && !looksLikeToolName(t)) return false;
    if (target[key] === t) return false;
    target[key] = t;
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

export function createEmptyToolEntry(toolCallId = "") {
  return {
    toolCallId,
    title: "",
    name: "",
    kind: "",
    status: "",
    rawInput: undefined,
    locations: undefined,
    content: undefined,
    rawOutput: undefined,
    error: undefined,
    linkedSessionIds: []
  };
}

export class ToolCallStore {
  constructor() {
    this.tracks = new Map();
    this.anonSeq = 0;
  }

  get(callId) {
    return this.tracks.get(String(callId));
  }

  values() {
    return this.tracks.values();
  }

  get size() {
    return this.tracks.size;
  }

  keyOf(event) {
    const raw = event && event.toolCallId !== undefined && event.toolCallId !== null
      ? String(event.toolCallId).trim()
      : "";
    if (raw !== "") return raw;
    this.anonSeq += 1;
    return `acp-tool-${this.anonSeq}`;
  }

  /**
   * Idempotently upsert a tool call entry from an ACP tool event.
   * Returns `{ track, created, newlyLinkedSessionIds, becameTerminal }`.
   */
  upsert(event) {
    const callId = this.keyOf(event);
    let track = this.tracks.get(callId);
    const created = !track;
    if (!track) {
      const gate = deferred();
      track = {
        callId,
        entry: createEmptyToolEntry(callId),
        emitted: false,
        enqueued: false,
        streamingArgs: false,
        settled: false,
        gate,
        settle: () => {
          if (track.settled) return;
          track.settled = true;
          gate.resolve(track.entry);
        }
      };
      this.tracks.set(callId, track);
    }

    const entry = track.entry;
    const wasTerminal = isTerminalStatus(entry.status);
    const hasIncomingInput = (isObject(event.rawInput) && Object.keys(event.rawInput).length > 0)
      || (typeof event.rawInput === "string" && event.rawInput.trim() !== "");
    const hasRichIncomingTitle = !isGenericTitle(event.title) && !isWeakSubagentLabel(event.title);

    takeField(entry, "name", event.name);
    if (entry.name === "" && looksLikeToolName(event.title)) entry.name = event.title.trim();
    if (entry.name === "" && looksLikeToolName(entry.title)) entry.name = entry.title;
    takeField(entry, "title", event.title);
    takeField(entry, "kind", event.kind);
    const inputChanged = takeField(entry, "rawInput", event.rawInput);
    takeField(entry, "locations", event.locations);
    if (typeof event.error === "string" && event.error.trim() !== "") entry.error = event.error.trim();
    if (typeof event.status === "string" && event.status.trim() !== "") {
      entry.status = event.status.trim();
    }
    mergeToolContent(entry, event);

    const linked = new Set(entry.linkedSessionIds);
    const newlyLinked = [];
    const incomingLinks = [
      ...(Array.isArray(event.linkedSessionIds) ? event.linkedSessionIds : []),
      ...extractLinkedSessionIds(event.content)
    ];
    for (const sid of incomingLinks) {
      const clean = trimmed(sid);
      if (clean !== "" && !linked.has(clean)) {
        linked.add(clean);
        newlyLinked.push(clean);
      }
    }
    if (newlyLinked.length > 0) entry.linkedSessionIds = [...linked];

    const nowTerminal = isTerminalStatus(entry.status);
    const argsComplete = Boolean(event._meta && event._meta["codebuddy.ai/toolArgumentsComplete"] === true);
    const bareNameTitle = looksLikeToolName(event.title);
    // CodeBuddy / streaming-JSON agents open with empty rawInput + generic/bare-name title,
    // stream partial rawInput via tool_call_update, then send toolArgumentsComplete / status:"pending" / terminal.
    if (
      created
      && !nowTerminal
      && !argsComplete
      && !hasIncomingInput
      && (!hasRichIncomingTitle || (event.status === "in_progress" && bareNameTitle))
      && newlyLinked.length === 0
    ) {
      track.streamingArgs = true;
    } else if (track.streamingArgs) {
      const explicitNonStreamingTitle = hasRichIncomingTitle && !bareNameTitle && event.status !== "in_progress";
      if (nowTerminal || argsComplete || event.status === "pending" || explicitNonStreamingTitle || newlyLinked.length > 0) {
        track.streamingArgs = false;
      }
    }
    if (nowTerminal) track.settle();

    return {
      track,
      created,
      inputChanged,
      newlyLinkedSessionIds: newlyLinked,
      becameTerminal: !wasTerminal && nowTerminal
    };
  }

  /**
   * Create an immediately settled synthetic tool track (e.g. `plan` -> `todo_write`).
   */
  recordSynthetic(callId, fields) {
    const gate = deferred();
    const entry = { ...createEmptyToolEntry(callId), ...fields };
    const track = {
      callId,
      entry,
      emitted: false,
      enqueued: false,
      settled: true,
      gate,
      settle: () => {}
    };
    gate.resolve(entry);
    this.tracks.set(callId, track);
    return track;
  }

  /**
   * Finalize every still-open tool track on turn completion or cancellation.
   */
  finalizeAll({ cancelled = false, failed = false } = {}) {
    for (const track of this.tracks.values()) {
      if (!isTerminalStatus(track.entry.status)) {
        if (cancelled) track.entry.status = "cancelled";
        else if (failed) track.entry.status = "failed";
        else track.entry.status = "completed";
      }
      track.settle();
    }
  }

  async awaitSettlement(callId, signal) {
    const track = this.tracks.get(String(callId));
    if (!track) return { status: signal && signal.aborted ? "cancelled" : "completed" };
    if (track.settled) return track.entry;
    if (signal && signal.aborted) {
      if (!isTerminalStatus(track.entry.status)) track.entry.status = "cancelled";
      track.settle();
      return track.entry;
    }
    if (!signal) return track.gate.promise;
    return new Promise((resolve) => {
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
}

export function isToolReady(entry) {
  if (!isObject(entry)) return false;
  if (isTerminalStatus(entry.status)) return true;
  if (isIncrementalTodoTool(entry)) return false;
  if (detectOfficialName(entry) === "todo_write") {
    const input = isObject(entry.rawInput) ? entry.rawInput : {};
    return Array.isArray(input.todos)
      || Array.isArray(input.steps)
      || Array.isArray(input.entries)
      || (isObject(entry.plan) && Array.isArray(entry.plan.entries));
  }
  if (!isGenericTitle(entry.title)) return true;
  if (isObject(entry.rawInput) && Object.keys(entry.rawInput).length > 0) return true;
  if (typeof entry.rawInput === "string" && entry.rawInput.trim() !== "") return true;
  if (Array.isArray(entry.locations) && entry.locations.length > 0) return true;
  return false;
}
