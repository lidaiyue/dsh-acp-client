/**
 * Stateless ACP v2 / v1 `session/update` parser and owner-metadata normalizer.
 *
 * All protocol dialect differences (v1 flat tool_call vs v2 nested toolCall,
 * v1 `_meta.parentToolCallId` vs v2 child `sessionId` + `content: { type: "session" }`)
 * are normalized right here so downstream state machines consume one clean event shape.
 */

import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isObject, tailOutput, textOf, trimmed } from "../util.js";
import { parseAvailableCommands } from "../dsh/commands.js";
import { readUsageUpdate } from "../dsh/usage.js";

const require = createRequire(import.meta.url);

const PASSTHROUGH_SCHEMA = {
  zSessionUpdate: { safeParse: () => ({ success: false }) },
  zToolCallContent: { safeParse: () => ({ success: false }) }
};

async function loadSdkSchema(candidates) {
  for (const file of candidates) {
    try {
      const mod = await import(pathToFileURL(file).href);
      if (mod && mod.zSessionUpdate && mod.zToolCallContent) return mod;
    } catch {}
  }
  return PASSTHROUGH_SCHEMA;
}

let v2Schema = PASSTHROUGH_SCHEMA;
let v1Schema = PASSTHROUGH_SCHEMA;
let v2Guards = null;

try {
  const v2Entry = require.resolve("@agentclientprotocol/sdk/experimental/v2");
  const v2Dir = dirname(v2Entry);
  v2Schema = await loadSdkSchema([
    join(v2Dir, "../schema/zod.gen.js"),
    join(v2Dir, "schema/zod.gen.js")
  ]);
  v1Schema = await loadSdkSchema([
    join(v2Dir, "../../v1/schema/zod.gen.js"),
    join(v2Dir, "../v1/schema/zod.gen.js")
  ]);
  const v2Mod = await import("@agentclientprotocol/sdk/experimental/v2");
  v2Guards = v2Mod && v2Mod.SessionUpdate ? v2Mod.SessionUpdate : null;
} catch {}

const DEFAULT_PLAN_ID = "default";

const PARENT_TOOL_CALL_KEYS = Object.freeze([
  "codebuddy.ai/parentToolCallId",
  "parentToolCallId",
  "parent_tool_call_id",
  "parentToolUseId",
  "parent_tool_use_id"
]);

const KNOWN_UPDATES = new Set([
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

function hasOwn(obj, key) {
  return isObject(obj) && Object.hasOwn(obj, key);
}

export function toolField(update, key) {
  const nested = isObject(update) && isObject(update.toolCall) ? update.toolCall : undefined;
  if (isObject(update) && Object.hasOwn(update, key)) return update[key];
  if (nested && Object.hasOwn(nested, key)) return nested[key];
  return undefined;
}

function toolString(update, key) {
  const val = toolField(update, key);
  return typeof val === "string" ? val : "";
}

function looksLikeV1Diff(item) {
  if (!isObject(item) || item.type !== "diff") return false;
  if (trimmed(item.path) === "") return false;
  return item.oldText !== undefined || item.newText !== undefined || !Array.isArray(item.changes);
}

function parseToolContentItem(item) {
  if (!isObject(item)) return item;
  if (item.type === "session" && trimmed(item.sessionId) !== "") {
    return { type: "session", sessionId: trimmed(item.sessionId) };
  }
  const v2 = v2Schema.zToolCallContent.safeParse(item);
  if (v2.success) {
    if (looksLikeV1Diff(item) && (!Array.isArray(v2.data.changes) || v2.data.changes.length === 0) && !isObject(v2.data.patch)) {
      const v1 = v1Schema.zToolCallContent.safeParse(item);
      return v1.success ? v1.data : item;
    }
    const recovered = { ...v2.data };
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
  return v1.success ? v1.data : item;
}

function recoverToolContent(raw, parsedContent, contentExplicit) {
  const rawContent = toolField(raw, "content");
  if (contentExplicit && (parsedContent === null || rawContent === null)) return null;
  if (Array.isArray(rawContent)) return rawContent.map(parseToolContentItem);
  if (Array.isArray(parsedContent)) return parsedContent.map(parseToolContentItem);
  if (isObject(rawContent)) return parseToolContentItem(rawContent);
  if (isObject(parsedContent)) return parseToolContentItem(parsedContent);
  return parsedContent !== undefined ? parsedContent : rawContent;
}

/**
 * Extract explicit ACP v2 `{ type: "session", sessionId }` links from tool content.
 */
export function extractLinkedSessionIds(content) {
  const items = Array.isArray(content) ? content : (isObject(content) ? [content] : []);
  const ids = [];
  const seen = new Set();
  for (const item of items) {
    if (!isObject(item) || item.type !== "session") continue;
    const sid = trimmed(item.sessionId);
    if (sid !== "" && !seen.has(sid)) {
      seen.add(sid);
      ids.push(sid);
    }
  }
  return ids;
}

/**
 * Extract explicit parentToolCallId from merged `_meta` (v1 / CodeBuddy / Claude Code).
 */
export function extractParentToolCallId(meta) {
  if (!isObject(meta)) return "";
  for (const key of PARENT_TOOL_CALL_KEYS) {
    const direct = trimmed(meta[key]);
    if (direct !== "") return direct;
  }
  if (isObject(meta.claudeCode)) {
    for (const key of PARENT_TOOL_CALL_KEYS) {
      const nested = trimmed(meta.claudeCode[key]);
      if (nested !== "") return nested;
    }
  }
  return "";
}

/**
 * Merge `_meta` objects from params, update, and nested toolCall in precedence order.
 */
export function collectMeta(...sources) {
  const objs = sources.filter((m) => isObject(m));
  if (objs.length === 0) return undefined;
  const out = {};
  for (const src of objs) {
    for (const key of Object.keys(src)) {
      if (key === "__proto__") continue;
      Object.defineProperty(out, key, {
        value: src[key],
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
  }
  return out;
}

function isUnknownKind(kind, parsed, raw) {
  if (KNOWN_UPDATES.has(kind)) return false;
  const candidate = isObject(parsed) ? parsed : raw;
  if (v2Guards && isObject(candidate) && !v2Guards.isCustom(candidate)) {
    if (v2Guards.isUserMessageChunk(candidate) || v2Guards.isUserMessage(candidate)) return false;
    if (v2Guards.isAgentMessageChunk(candidate) || v2Guards.isAgentMessage(candidate)) return false;
    if (v2Guards.isAgentThoughtChunk(candidate) || v2Guards.isAgentThought(candidate)) return false;
    if (v2Guards.isStateUpdate(candidate)) return false;
    if (v2Guards.isToolCallContentChunk(candidate) || v2Guards.isToolCallUpdate(candidate)) return false;
    if (v2Guards.isPlanUpdate(candidate) || v2Guards.isPlanRemoved(candidate)) return false;
    if (v2Guards.isUsageUpdate(candidate)) return false;
    if (v2Guards.isAvailableCommandsUpdate(candidate) || v2Guards.isConfigOptionUpdate(candidate)) return false;
    if (v2Guards.isSessionInfoUpdate(candidate) || v2Guards.isNotice(candidate)) return false;
    if (v2Guards.isTerminalUpdate(candidate) || v2Guards.isTerminalOutputChunk(candidate)) return false;
    if (v2Guards.isCompactionUpdate(candidate) || v2Guards.isCompactionSummaryChunk(candidate)) return false;
    if (v2Guards.isReplayComplete(candidate) || v2Guards.isSubagentUpdate(candidate)) return false;
    if (v2Guards.isSessionMessage(candidate) || v2Guards.isSessionMessageChunk(candidate)) return false;
  }
  return true;
}

const FAST_TEXT_CHUNK_KINDS = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "user_message_chunk"
]);

function isFastTextContent(content) {
  if (typeof content === "string") return true;
  if (isObject(content)) return content.type === "text" && typeof content.text === "string";
  if (Array.isArray(content)) {
    return content.every((item) => isObject(item) && item.type === "text" && typeof item.text === "string");
  }
  return false;
}

export function parseSessionUpdate(update) {
  if (!isObject(update)) {
    return { kind: "", parsed: null, raw: update, source: null, ignored: true };
  }
  const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
  if (FAST_TEXT_CHUNK_KINDS.has(kind) && isFastTextContent(update.content)) {
    return { kind, parsed: update, raw: update, source: "fast-chunk", ignored: false };
  }
  const v2 = v2Schema.zSessionUpdate.safeParse(update);
  let parsed = null;
  let source = null;
  if (v2.success) {
    parsed = v2.data;
    source = "v2-schema";
  } else {
    const v1 = v1Schema.zSessionUpdate.safeParse(update);
    if (v1.success) {
      parsed = v1.data;
      source = "v1-schema";
    } else if (kind !== "") {
      parsed = update;
      source = "lenient";
    } else {
      return { kind: "", parsed: null, raw: update, source: null, ignored: true };
    }
  }

  if (kind === "tool_call" || kind === "tool_call_update") {
    const hasTopParsed = isObject(parsed) && Object.hasOwn(parsed, "content");
    const hasNestedParsed = isObject(parsed) && isObject(parsed.toolCall) && Object.hasOwn(parsed.toolCall, "content");
    const hasTopRaw = Object.hasOwn(update, "content");
    const hasNestedRaw = isObject(update.toolCall) && Object.hasOwn(update.toolCall, "content");
    const contentExplicit = hasTopParsed || hasNestedParsed || hasTopRaw || hasNestedRaw;
    if (contentExplicit) {
      const parsedContent = hasTopParsed
        ? parsed.content
        : (hasNestedParsed ? parsed.toolCall.content : undefined);
      const recovered = recoverToolContent(update, parsedContent, true);
      if (recovered !== undefined) {
        if (!hasTopRaw && !hasTopParsed && (hasNestedRaw || hasNestedParsed)) {
          parsed = {
            ...parsed,
            toolCall: {
              ...(isObject(parsed.toolCall) ? parsed.toolCall : (isObject(update.toolCall) ? update.toolCall : {})),
              content: recovered
            }
          };
        } else {
          parsed = {
            ...parsed,
            content: recovered
          };
        }
      }
    }
  }

  if (kind === "tool_call_content_chunk" && parsed.content) {
    parsed = { ...parsed, content: parseToolContentItem(parsed.content) };
  }

  const ignored = kind === "" || isUnknownKind(kind, parsed, update);
  return { kind, parsed, raw: update, source, ignored };
}

export function normalizeSubagentStatus(state) {
  if (state === undefined || state === null) return undefined;
  if (typeof state === "string") {
    const s = state.trim().toLowerCase();
    if (s === "running" || s === "in_progress") return "running";
    if (s === "requires_action" || s === "needs_input" || s === "needsinput") return "needs_input";
    if (s === "idle" || s === "done" || s === "completed") return "done";
    if (s === "cancelled" || s === "canceled") return "cancelled";
    if (s === "failed" || s === "error") return "failed";
    return undefined;
  }
  if (isObject(state)) {
    const raw = trimmed(state.state) || trimmed(state.status);
    const stop = trimmed(state.stopReason).toLowerCase();
    if (raw === "idle") {
      if (stop === "cancelled" || stop === "canceled") return "cancelled";
      if (stop === "error" || stop === "failed") return "failed";
      return "done";
    }
    return normalizeSubagentStatus(raw);
  }
  return undefined;
}

function planIdOf(parsed, raw, fallback = DEFAULT_PLAN_ID) {
  const src = isObject(parsed) ? parsed : raw;
  if (trimmed(src.planId) !== "") return trimmed(src.planId);
  if (isObject(src.plan) && trimmed(src.plan.planId) !== "") return trimmed(src.plan.planId);
  return fallback;
}

function planFromUpdate(parsed, raw, kind) {
  const src = isObject(parsed) ? parsed : raw;
  if (kind === "plan_removed") {
    return { action: "remove", planId: planIdOf(src, raw, ""), plan: null };
  }
  if ((kind === "plan_update" || kind === "plan") && isObject(src.plan)) {
    const plan = src.plan;
    const planId = planIdOf(plan, src);
    return { action: "update", planId, plan: { ...plan, planId } };
  }
  const planId = planIdOf(src, raw);
  return {
    action: "update",
    planId,
    plan: {
      type: typeof src.type === "string" ? src.type : "items",
      planId,
      entries: Array.isArray(src.entries) ? src.entries : [],
      content: typeof src.content === "string" ? src.content : undefined,
      path: typeof src.path === "string" ? src.path : undefined
    }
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
      ? String(toolCallId).trim()
      : ""
  };
  if (rawInput !== undefined && rawInput !== null) event.rawInput = rawInput;
  if (Array.isArray(locations)) event.locations = locations;
  if (rawOutput !== undefined) event.rawOutput = rawOutput;

  if (kind === "tool_call_content_chunk") {
    const item = update && update.content !== undefined ? parseToolContentItem(update.content) : undefined;
    event.contentAppend = true;
    event.content = item !== undefined ? [item] : [];
  } else if (hasOwn(update, "content") || (isObject(update) && isObject(update.toolCall) && hasOwn(update.toolCall, "content"))) {
    const content = toolField(update, "content");
    event.content = content === null
      ? null
      : (Array.isArray(content)
        ? content.map(parseToolContentItem)
        : (isObject(content) ? parseToolContentItem(content) : content));
  }

  const linked = extractLinkedSessionIds(event.content);
  if (linked.length > 0) event.linkedSessionIds = linked;
  return event;
}

function subagentEventFromUpdate(update) {
  const id = trimmed(update.sessionId) || trimmed(update.id);
  if (id === "") return null;
  const hasState = Object.hasOwn(update, "state");
  const state = update.state;
  const status = hasState
    ? (state === null ? null : (normalizeSubagentStatus(state) || undefined))
    : normalizeSubagentStatus(update.status);
  const event = {
    type: "subagent",
    childSessionId: id,
    ...(status !== undefined ? { status } : {}),
    hasState
  };
  // Preserve Zed/ACP v2 patch semantics: omitted = unchanged, null = clear, string = set.
  if (Object.hasOwn(update, "title")) event.title = update.title === null ? null : (typeof update.title === "string" ? update.title : undefined);
  if (Object.hasOwn(update, "description")) event.description = update.description === null ? null : (typeof update.description === "string" ? update.description : undefined);
  if (Object.hasOwn(update, "cwd")) event.cwd = update.cwd === null ? null : (typeof update.cwd === "string" ? update.cwd : undefined);
  if (Object.hasOwn(update, "capabilities")) {
    event.cancellable = Boolean(isObject(update.capabilities) && update.capabilities.cancel);
    event.hasCapabilities = true;
  }
  if (isObject(state) && typeof state.error === "string") event.error = state.error;
  else if (isObject(state) && isObject(state.error) && typeof state.error.message === "string") event.error = state.error.message;
  else if (isObject(state) && typeof state.message === "string") event.error = state.message;
  else if (typeof update.error === "string") event.error = update.error;
  const stopReason = (isObject(state) && trimmed(state.stopReason)) || trimmed(update.stopReason);
  if (stopReason !== "") event.stopReason = stopReason;
  return event;
}

/**
 * Convert a parsed `session/update` payload into a normalized domain event.
 */
export function eventFromParsed(viewed) {
  if (!viewed || viewed.ignored) return null;
  const kind = viewed.kind;
  const update = viewed.parsed !== null && viewed.source !== "lenient"
    ? { ...viewed.raw, ...viewed.parsed }
    : viewed.raw;

  if (kind === "user_message_chunk" || kind === "user_message") {
    const text = textOf(update && update.content);
    return text === "" ? null : { type: "user", text };
  }
  if (kind === "agent_message_chunk" || kind === "agent_message") {
    const text = textOf(update && update.content);
    return text === "" ? null : { type: "text", text };
  }
  if (kind === "agent_thought_chunk" || kind === "agent_thought") {
    const text = textOf(update && update.content);
    return text === "" ? null : { type: "thought", text };
  }
  if (kind === "tool_call" || kind === "tool_call_update" || kind === "tool_call_content_chunk") {
    return toolEventFromUpdate(update, kind);
  }
  if (kind === "usage_update") {
    const viewedUsage = readUsageUpdate(update);
    return viewedUsage === null ? null : { type: "context", used: viewedUsage.used, size: viewedUsage.size };
  }
  if (kind === "plan" || kind === "plan_update" || kind === "plan_removed") {
    const rec = planFromUpdate(update, viewed.raw, kind);
    return { type: "plan", action: rec.action, planId: rec.planId, plan: rec.plan };
  }
  if (kind === "notice") {
    const text = textOf(update && (update.content !== undefined ? update.content : update.text));
    const level = trimmed(update.level) || trimmed(update.severity);
    return { type: "notice", text: text || "通知", level };
  }
  if (kind === "compaction_update" || kind === "compaction_summary_chunk") {
    const status = trimmed(update.status);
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
    return {
      type: "session_message",
      text: textOf(update && update.content),
      append: kind === "session_message_chunk",
      messageId: trimmed(update.messageId),
      senderSessionId: trimmed(update.senderSessionId),
      recipientSessionId: trimmed(update.recipientSessionId)
    };
  }
  if (kind === "terminal_update" || kind === "terminal_output_chunk") {
    const terminalId = trimmed(update && update.terminalId);
    if (terminalId === "") return null;
    return {
      type: "terminal",
      terminalId,
      sessionUpdate: kind,
      raw: update
    };
  }
  if (kind === "available_commands_update") {
    // Prefer viewed.raw because ACP v2's vecSkipError drops v1 AvailableCommand items lacking a `type` discriminator.
    const parsed = parseAvailableCommands(viewed.raw) ?? parseAvailableCommands(update);
    return parsed === null ? null : { type: "available_commands", commands: parsed.commands };
  }
  if (kind === "replay_complete") {
    return { type: "replay_complete" };
  }
  return null;
}

export function eventFromUpdate(update) {
  return eventFromParsed(parseSessionUpdate(update));
}

export function mergeToolContent(target, event) {
  if (!isObject(event)) return false;
  let changed = false;
  const contentList = Array.isArray(event.content)
    ? event.content
    : (isObject(event.content) ? [event.content] : null);
  if (event.contentAppend && contentList !== null) {
    target.content = [...(Array.isArray(target.content) ? target.content : []), ...contentList];
    changed = true;
  } else if (event.content === null) {
    if (!Array.isArray(target.content) || target.content.length > 0) {
      target.content = [];
      changed = true;
    }
  } else if (contentList !== null) {
    target.content = contentList.slice();
    changed = true;
  }
  if (Object.hasOwn(event, "rawOutput")) {
    const val = tailOutput(event.rawOutput);
    if (target.rawOutput !== val) {
      target.rawOutput = val;
      changed = true;
    }
  }
  if (Array.isArray(target.content)) target.content = tailOutput(target.content);
  return changed;
}
