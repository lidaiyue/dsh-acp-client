/**
 * Parse official ACP `session/update` payloads and keep a tool/plan model.
 *
 * Parsing uses the published `@agentclientprotocol/sdk@2.9.1` Zod schemas and
 * the public v2 `SessionUpdate` guards. The JSON-RPC / stdio transport stays
 * in `AcpHost`; this module does not use ClientSideConnection or other SDK
 * runtimes.
 *
 * The SDK package does not export `zod.gen.js` on its public subpath map, so
 * the schemas are loaded from the installed package files next to the public
 * `experimental/v2` entry. Guards are imported from that public entry.
 */

import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";

import { readUsageUpdate } from "./usage.js";
import { tailOutput } from "./output-limit.js";

const require = createRequire(import.meta.url);
const v2Entry = require.resolve("@agentclientprotocol/sdk/experimental/v2");
const v2Schema = await import(pathToFileURL(join(dirname(v2Entry), "../schema/zod.gen.js")).href);
const v1Schema = await import(pathToFileURL(join(dirname(v2Entry), "../../v1/schema/zod.gen.js")).href);

const DEFAULT_PLAN_ID = "default";

function isObject(value) {
  return value !== undefined && value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPresent(value) {
  return value !== undefined && value !== null;
}

/** Read a ToolCall / ToolCallUpdate field from the top level or nested `toolCall`. */
export function toolField(update, key) {
  const nested = isObject(update) && isObject(update.toolCall) ? update.toolCall : undefined;
  // `null` is a reset, so it must be distinguishable from an omitted field.
  if (isObject(update) && Object.hasOwn(update, key)) return update[key];
  if (nested && Object.hasOwn(nested, key)) return nested[key];
  return undefined;
}

function toolString(update, key) {
  const value = toolField(update, key);
  return typeof value === "string" ? value : "";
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

function looksLikeV1Diff(item) {
  if (!isObject(item) || item.type !== "diff") return false;
  if (typeof item.path !== "string" || item.path.trim() === "") return false;
  return item.oldText !== undefined || item.newText !== undefined || !Array.isArray(item.changes);
}

function parseToolContentItem(item) {
  if (!isObject(item)) return item;
  const v2 = v2Schema.zToolCallContent.safeParse(item);
  if (v2.success) {
    // Official v2 parse drops v1 { path, oldText, newText } diffs (and may
    // keep an empty `changes` array). Recover the original item via the v1
    // schema so content is not lost in the model.
    if (looksLikeV1Diff(item) && (!Array.isArray(v2.data.changes) || v2.data.changes.length === 0) && !isObject(v2.data.patch)) {
      const v1 = v1Schema.zToolCallContent.safeParse(item);
      if (v1.success) return v1.data;
      return item;
    }
    const recovered = { ...v2.data };
    // Preserve useful raw fields the v2 schema strips (e.g. oldText/newText).
    if (recovered.type === "diff" && Array.isArray(item.changes) && Array.isArray(recovered.changes)) {
      recovered.changes = recovered.changes.map((change, index) => {
        const raw = item.changes[index];
        if (!isObject(change) || !isObject(raw)) return change;
        const next = { ...change };
        for (const key of ["oldText", "newText", "text", "oldPath"]) {
          if (next[key] === undefined && raw[key] !== undefined) next[key] = raw[key];
        }
        return next;
      });
    }
    return recovered;
  }
  const v1 = v1Schema.zToolCallContent.safeParse(item);
  if (v1.success) return v1.data;
  return item;
}

function recoverToolContent(raw, parsedContent, contentExplicit) {
  if (contentExplicit && parsedContent === null) return null;
  const rawContent = toolField(raw, "content");
  if (Array.isArray(rawContent)) return rawContent.map(parseToolContentItem);
  if (Array.isArray(parsedContent)) return parsedContent.map(parseToolContentItem);
  return parsedContent;
}

function sessionUpdateKind(update) {
  return isObject(update) && typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
}

/**
 * Parse one `sessionUpdate` object with official v2 then v1 schemas.
 * Unknown or unusable payloads are marked ignored and never throw.
 */
export function parseSessionUpdate(update) {
  if (!isObject(update)) {
    return { kind: "", parsed: null, raw: update, source: null, ignored: true };
  }
  const kind = sessionUpdateKind(update);
  const v2 = v2Schema.zSessionUpdate.safeParse(update);
  const v1 = v1Schema.zSessionUpdate.safeParse(update);
  let parsed = null;
  let source = null;
  if (v2.success) {
    parsed = v2.data;
    source = "v2-schema";
  } else if (v1.success) {
    parsed = v1.data;
    source = "v1-schema";
  } else if (kind !== "") {
    // Known tags that the current v2 schema rejects (e.g. message chunks
    // without `messageId`) still have to be readable so existing agents
    // and tests keep working.
    parsed = update;
    source = "lenient";
  } else {
    return { kind: "", parsed: null, raw: update, source: null, ignored: true };
  }

  if (kind === "tool_call" || kind === "tool_call_update") {
    const contentExplicit = isObject(parsed) && Object.hasOwn(parsed, "content")
      || Object.hasOwn(update, "content")
      || (isObject(update.toolCall) && Object.hasOwn(update.toolCall, "content"));
    if (contentExplicit) {
      parsed = { ...parsed, content: recoverToolContent(update, parsed.content, Object.hasOwn(parsed, "content") && parsed.content === null) };
    }
  }

  if (kind === "tool_call_content_chunk" && parsed.content) {
    parsed = { ...parsed, content: parseToolContentItem(parsed.content) };
  }

  const ignored = kind === "" || isUnknownKind(kind, parsed, update);
  return { kind, parsed, raw: update, source, ignored };
}

const KNOWN_SESSION_UPDATES = new Set([
  "user_message_chunk",
  "user_message",
  "agent_message_chunk",
  "agent_message",
  "agent_thought_chunk",
  "agent_thought",
  "state_update",
  "tool_call",
  "tool_call_update",
  "tool_call_content_chunk",
  "terminal_update",
  "terminal_output_chunk",
  "plan",
  "plan_update",
  "plan_removed",
  "available_commands_update",
  "config_option_update",
  "current_mode_update",
  "session_info_update",
  "usage_update",
  "notice",
  "compaction_update",
  "compaction_summary_chunk",
  "replay_complete",
  "subagent_update",
  "session_message",
  "session_message_chunk"
]);

function isUnknownKind(kind, parsed, raw) {
  if (KNOWN_SESSION_UPDATES.has(kind)) return false;
  const candidate = isObject(parsed) ? parsed : raw;
  // Official v2 guards still classify a well-formed known variant even when
  // the tag list above lags a newer SDK. Custom / future tags stay ignored.
  if (isObject(candidate) && !SessionUpdate.isCustom(candidate)) {
    if (SessionUpdate.isUserMessageChunk(candidate) || SessionUpdate.isUserMessage(candidate)) return false;
    if (SessionUpdate.isAgentMessageChunk(candidate) || SessionUpdate.isAgentMessage(candidate)) return false;
    if (SessionUpdate.isAgentThoughtChunk(candidate) || SessionUpdate.isAgentThought(candidate)) return false;
    if (SessionUpdate.isStateUpdate(candidate)) return false;
    if (SessionUpdate.isToolCallContentChunk(candidate) || SessionUpdate.isToolCallUpdate(candidate)) return false;
    if (SessionUpdate.isPlanUpdate(candidate) || SessionUpdate.isPlanRemoved(candidate)) return false;
    if (SessionUpdate.isUsageUpdate(candidate)) return false;
    if (SessionUpdate.isAvailableCommandsUpdate(candidate) || SessionUpdate.isConfigOptionUpdate(candidate)) return false;
    if (SessionUpdate.isSessionInfoUpdate(candidate) || SessionUpdate.isNotice(candidate)) return false;
    if (SessionUpdate.isTerminalUpdate(candidate) || SessionUpdate.isTerminalOutputChunk(candidate)) return false;
    if (SessionUpdate.isCompactionUpdate(candidate) || SessionUpdate.isCompactionSummaryChunk(candidate)) return false;
    if (SessionUpdate.isReplayComplete(candidate) || SessionUpdate.isSubagentUpdate(candidate)) return false;
    if (SessionUpdate.isSessionMessage(candidate) || SessionUpdate.isSessionMessageChunk(candidate)) return false;
  }
  return true;
}

function isToolKind(kind) {
  return kind === "tool_call" || kind === "tool_call_update" || kind === "tool_call_content_chunk";
}

function isPlanKind(kind) {
  return kind === "plan" || kind === "plan_update" || kind === "plan_removed";
}

function isMessageKind(kind) {
  return kind === "agent_message_chunk" || kind === "agent_message";
}

function isThoughtKind(kind) {
  return kind === "agent_thought_chunk" || kind === "agent_thought";
}

export function createSessionModel() {
  return {
    tools: new Map(),
    plans: new Map(),
    subagents: new Map()
  };
}

export function emptySubagentRecord(id = "") {
  return {
    id,
    title: undefined,
    description: undefined,
    status: "running",
    error: undefined,
    prompt: undefined,
    reply: undefined,
    tools: 0,
    activity: undefined,
    entries: [],
    cancellable: false
  };
}

function subagentStatusOf(state) {
  if (state === undefined || state === null) return undefined;
  if (typeof state === "string") {
    if (state === "running" || state === "in_progress") return "running";
    if (state === "needs_input" || state === "needsInput") return "needs_input";
    if (state === "idle" || state === "done" || state === "completed") return "done";
    if (state === "cancelled" || state === "canceled") return "cancelled";
    if (state === "failed" || state === "error") return "failed";
    return undefined;
  }
  if (typeof state === "object") {
    const raw = typeof state.state === "string" ? state.state : (typeof state.status === "string" ? state.status : "");
    return subagentStatusOf(raw);
  }
  return undefined;
}

export function emptyToolRecord(toolCallId = "") {
  return {
    toolCallId,
    title: undefined,
    name: undefined,
    kind: "other",
    status: "pending",
    content: [],
    locations: [],
    rawInput: undefined,
    rawOutput: undefined,
    capabilities: undefined
  };
}

function hasOwn(object, key) {
  return isObject(object) && Object.hasOwn(object, key);
}

function patchScalar(target, key, patch, fallback) {
  if (!hasOwn(patch, key)) return;
  target[key] = patch[key] === null ? fallback : patch[key];
}

/**
 * Official upsert: omitted fields stay, `null` resets, `content` / `locations`
 * are replaced as a whole array (or cleared by `null` / `[]`).
 */
export function upsertToolRecord(prev, patch) {
  const toolCallId = typeof patch.toolCallId === "string" && patch.toolCallId.trim() !== ""
    ? patch.toolCallId
    : (prev && prev.toolCallId) || "";
  const next = prev === undefined ? emptyToolRecord(toolCallId) : { ...prev, toolCallId: toolCallId || prev.toolCallId };
  if (toolCallId) next.toolCallId = toolCallId;
  patchScalar(next, "title", patch, undefined);
  patchScalar(next, "name", patch, undefined);
  patchScalar(next, "kind", patch, "other");
  patchScalar(next, "status", patch, "pending");
  patchScalar(next, "rawInput", patch, undefined);
  patchScalar(next, "rawOutput", patch, undefined);
  patchScalar(next, "capabilities", patch, undefined);
  if (hasOwn(patch, "content")) {
    if (patch.content === null) next.content = [];
    else if (Array.isArray(patch.content)) next.content = tailOutput(patch.content.slice());
  }
  if (hasOwn(patch, "locations")) {
    if (patch.locations === null) next.locations = [];
    else if (Array.isArray(patch.locations)) next.locations = patch.locations.slice();
  }
  if (typeof next.rawOutput === "string") next.rawOutput = tailOutput(next.rawOutput);
  if (patch.contentAppend && Array.isArray(patch.content)) {
    next.content = [...(Array.isArray(prev && prev.content) ? prev.content : (Array.isArray(next.content) && hasOwn(patch, "content") === false ? next.content : [])), ...patch.content];
  }
  return next;
}

function toolPatchFromUpdate(parsed, raw, kind) {
  const source = isObject(parsed) ? parsed : raw;
  const toolCallId = toolString(source, "toolCallId") || toolString(raw, "toolCallId");
  const patch = { toolCallId };
  if (kind === "tool_call_content_chunk") {
    const item = source && source.content !== undefined ? parseToolContentItem(source.content) : undefined;
    patch.contentAppend = true;
    patch.content = item !== undefined ? [item] : [];
    return patch;
  }
  for (const key of ["title", "name", "kind", "status", "rawInput", "rawOutput", "capabilities", "content", "locations"]) {
    if (hasOwn(source, key) || hasOwn(raw, key) || (isObject(raw.toolCall) && hasOwn(raw.toolCall, key))) {
      patch[key] = toolField(source, key);
      if (patch[key] === undefined) patch[key] = toolField(raw, key);
    }
  }
  if (hasOwn(patch, "content") && patch.content !== null && Array.isArray(patch.content)) {
    patch.content = patch.content.map(parseToolContentItem);
  }
  return patch;
}

function planIdOf(parsed, raw, fallback = DEFAULT_PLAN_ID) {
  const source = isObject(parsed) ? parsed : raw;
  if (typeof source.planId === "string" && source.planId.trim() !== "") return source.planId;
  if (isObject(source.plan) && typeof source.plan.planId === "string" && source.plan.planId.trim() !== "") {
    return source.plan.planId;
  }
  return fallback;
}

function planRecordFromUpdate(parsed, raw, kind) {
  const source = isObject(parsed) ? parsed : raw;
  if (kind === "plan_removed") {
    return { action: "remove", planId: planIdOf(source, raw, ""), plan: null };
  }
  if ((kind === "plan_update" || kind === "plan") && isObject(source.plan)) {
    const plan = source.plan;
    return {
      action: "update",
      planId: planIdOf(plan, source),
      plan: { ...plan, planId: planIdOf(plan, source) }
    };
  }
  // v1 `plan` (and lenient payloads) replace the named or default plan.
  const planId = planIdOf(source, raw);
  return {
    action: "update",
    planId,
    plan: {
      type: typeof source.type === "string" ? source.type : "items",
      planId,
      entries: Array.isArray(source.entries) ? source.entries : [],
      content: typeof source.content === "string" ? source.content : undefined,
      path: typeof source.path === "string" ? source.path : undefined
    }
  };
}

export function applySessionUpdate(model, update) {
  const session = model === undefined || model === null ? createSessionModel() : model;
  if (!(session.tools instanceof Map)) session.tools = new Map();
  if (!(session.plans instanceof Map)) session.plans = new Map();
  if (!(session.subagents instanceof Map)) session.subagents = new Map();
  const viewed = parseSessionUpdate(update);
  if (isToolKind(viewed.kind) && viewed.parsed !== null) {
    const patch = toolPatchFromUpdate(viewed.parsed, viewed.raw, viewed.kind);
    const id = typeof patch.toolCallId === "string" ? patch.toolCallId.trim() : "";
    if (id !== "") {
      const next = upsertToolRecord(session.tools.get(id), patch);
      session.tools.set(id, next);
    }
  }
  if (isPlanKind(viewed.kind) && viewed.parsed !== null) {
    const record = planRecordFromUpdate(viewed.parsed, viewed.raw, viewed.kind);
    if (record.action === "remove") {
      if (record.planId) session.plans.delete(record.planId);
    } else if (record.planId) {
      session.plans.set(record.planId, record.plan);
    }
  }
  if (viewed.kind === "subagent_update" && viewed.parsed !== null) {
    applySubagentUpdate(session, viewed.parsed, viewed.raw);
  }
  if ((viewed.kind === "session_message" || viewed.kind === "session_message_chunk") && viewed.parsed !== null) {
    applySessionMessage(session, viewed.parsed, viewed.raw, viewed.kind === "session_message_chunk");
  }
  return {
    ...viewed,
    event: eventFromParsed(viewed),
    model: session
  };
}

function toolEventFromUpdate(update, kind) {
  const rawInput = toolField(update, "rawInput");
  const locations = toolField(update, "locations");
  const rawOutput = toolField(update, "rawOutput");
  const toolCallId = toolField(update, "toolCallId");
  const event = {
    type: "tool",
    title: toolString(update, "title"),
    status: toolString(update, "status"),
    name: toolString(update, "name"),
    kind: toolString(update, "kind"),
    toolCallId: toolCallId !== undefined && toolCallId !== null && String(toolCallId).trim() !== ""
      ? String(toolCallId)
      : ""
  };
  if (isPresent(rawInput)) event.rawInput = rawInput;
  if (Array.isArray(locations)) event.locations = locations;
  if (rawOutput !== undefined) event.rawOutput = rawOutput;
  if (kind === "tool_call_content_chunk") {
    const item = update && update.content !== undefined ? parseToolContentItem(update.content) : undefined;
    event.contentAppend = true;
    event.content = item !== undefined ? [item] : [];
  } else if (hasOwn(update, "content") || (isObject(update) && isObject(update.toolCall) && hasOwn(update.toolCall, "content"))) {
    const content = toolField(update, "content");
    event.content = content === null ? null : (Array.isArray(content) ? content.map(parseToolContentItem) : content);
  }
  return event;
}

function eventFromParsed(viewed) {
  const kind = viewed.kind;
  const update = viewed.parsed !== null && viewed.source !== "lenient" ? { ...viewed.raw, ...viewed.parsed } : viewed.raw;
  if (isMessageKind(kind)) {
    const text = textOf(update && update.content);
    if (text === "") return null;
    return { type: "text", text };
  }
  if (isThoughtKind(kind)) {
    const text = textOf(update && update.content);
    if (text === "") return null;
    return { type: "thought", text };
  }
  if (isToolKind(kind)) {
    return toolEventFromUpdate(update, kind);
  }
  if (kind === "usage_update") {
    const viewedUsage = readUsageUpdate(update);
    if (viewedUsage === null) return null;
    return { type: "context", used: viewedUsage.used, size: viewedUsage.size };
  }
  if (isPlanKind(kind)) {
    const record = planRecordFromUpdate(update, viewed.raw, kind);
    return { type: "plan", action: record.action, planId: record.planId, plan: record.plan };
  }
  if (kind === "notice") {
    const text = textOf(update && (update.content !== undefined ? update.content : update.text));
    const level = typeof update.level === "string" ? update.level : (typeof update.severity === "string" ? update.severity : "");
    if (text === "" && level === "") return { type: "notice", text: "通知", level };
    return { type: "notice", text: text || "通知", level };
  }
  if (kind === "compaction_update" || kind === "compaction_summary_chunk") {
    const status = typeof update.status === "string" ? update.status : "";
    const text = textOf(update && (update.summary !== undefined ? update.summary : (update.content !== undefined ? update.content : update.text)));
    return {
      type: "compaction",
      status,
      text,
      inProgress: update.inProgress === true || status === "in_progress"
    };
  }
  if (kind === "subagent_update") {
    return subagentEventFromUpdate(update);
  }
  if (kind === "session_message" || kind === "session_message_chunk") {
    return sessionMessageEventFromUpdate(update, kind === "session_message_chunk");
  }
  if (kind === "replay_complete") {
    return { type: "replay_complete" };
  }
  return null;
}

function subagentEventFromUpdate(update) {
  const id = typeof update.sessionId === "string" && update.sessionId.trim() !== ""
    ? update.sessionId.trim()
    : (typeof update.id === "string" ? update.id.trim() : "");
  if (id === "") return null;
  const state = update.state;
  const status = subagentStatusOf(state) || (typeof update.status === "string" ? update.status : "running");
  const event = { type: "subagent", id, status };
  if (typeof update.title === "string") event.title = update.title;
  if (typeof update.description === "string") event.description = update.description;
  if (isObject(update.capabilities) && update.capabilities.cancel) event.cancellable = true;
  if (isObject(state) && typeof state.error === "string") event.error = state.error;
  else if (isObject(state) && typeof state.message === "string") event.error = state.message;
  else if (typeof update.error === "string") event.error = update.error;
  if (typeof update.stopReason === "string") event.stopReason = update.stopReason;
  return event;
}

function sessionMessageEventFromUpdate(update, append) {
  const text = textOf(update && update.content);
  return {
    type: "session_message",
    text,
    append: append === true,
    messageId: typeof update.messageId === "string" ? update.messageId : "",
    senderSessionId: typeof update.senderSessionId === "string" ? update.senderSessionId : "",
    recipientSessionId: typeof update.recipientSessionId === "string" ? update.recipientSessionId : ""
  };
}

function applySubagentUpdate(session, parsed, raw) {
  const source = isObject(parsed) ? parsed : raw;
  const event = subagentEventFromUpdate(source);
  if (event === null) return;
  const prev = session.subagents.get(event.id) || emptySubagentRecord(event.id);
  if (typeof event.title === "string") prev.title = event.title;
  if (typeof event.description === "string") prev.description = event.description;
  if (event.status) prev.status = event.status;
  if (typeof event.error === "string") prev.error = event.error;
  if (event.cancellable === true) prev.cancellable = true;
  session.subagents.set(event.id, prev);
}

function applySessionMessage(session, parsed, raw, append) {
  const source = isObject(parsed) ? parsed : raw;
  const event = sessionMessageEventFromUpdate(source, append);
  const childId = event.recipientSessionId && session.subagents.has(event.recipientSessionId)
    ? event.recipientSessionId
    : (event.senderSessionId && session.subagents.has(event.senderSessionId) ? event.senderSessionId : "");
  if (childId === "") return;
  const prev = session.subagents.get(childId) || emptySubagentRecord(childId);
  const incoming = event.recipientSessionId === childId;
  const field = incoming ? "prompt" : "reply";
  if (append && typeof prev[field] === "string") prev[field] += event.text;
  else prev[field] = event.text;
  session.subagents.set(childId, prev);
}

/**
 * Map one session update onto a DSH/ACP client event.
 * Stateless: later `tool_call_update`s do not accumulate here; use
 * {@link applySessionUpdate} / {@link upsertToolRecord} for the memory model.
 * Unknown `sessionUpdate` variants return `null` and never throw.
 */
export function eventFromUpdate(update) {
  return eventFromParsed(parseSessionUpdate(update));
}

/**
 * Merge a streamed tool event into the in-turn map, including content and
 * rawOutput. Title/name heuristics stay with the caller (stream.js).
 */
export function mergeToolContent(next, event) {
  if (!event || typeof event !== "object") return false;
  let changed = false;
  if (event.contentAppend && Array.isArray(event.content)) {
    next.content = [...(Array.isArray(next.content) ? next.content : []), ...event.content];
    changed = true;
  } else if (event.content === null) {
    if (!Array.isArray(next.content) || next.content.length > 0) {
      next.content = [];
      changed = true;
    }
  } else if (Array.isArray(event.content)) {
    next.content = event.content.slice();
    changed = true;
  }
  if (Object.hasOwn(event, "rawOutput")) {
    const value = typeof event.rawOutput === "string" ? tailOutput(event.rawOutput) : event.rawOutput;
    if (next.rawOutput !== value) {
      next.rawOutput = value;
      changed = true;
    }
  }
  if (Array.isArray(next.content)) next.content = tailOutput(next.content);
  return changed;
}
