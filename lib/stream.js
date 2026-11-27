import { WorkspaceError, explainAgentError, redact } from "./acp.js";
import {
  isCancelledError,
  kindOfOptionId,
  pickAllowOptionId,
  pickRejectOptionId,
  decisionNameForKind
} from "./permission.js";
import { mergeToolContent } from "./session-update.js";
import { waitForPermissionAnswer } from "./permission-bridge.js";
import { answerFromQuestions } from "./questions.js";
import { SessionLoadError } from "./session-store.js";
import {
  formatToolFence,
  humanToolTitle,
  isDisplayReady,
  isGenericTitle,
  isTerminalStatus,
  looksLikeToolName,
  snapshotOf,
  planSnapshot,
  noticeSnapshot,
  subagentSnapshot,
  elicitationSnapshot
} from "./tool-presentation.js";
import { CODEBUDDY_ID, agentByPreset, agentByProvider } from "./agents.js";
import { ImagePromptError, acpPromptFromContent, acpPromptHasContent } from "./images.js";
import { NO_WORKSPACE_MESSAGE, IMAGE_READ_ERROR, hasUserPrompt, messageText, noPromptMessage, userPromptOf, userTurnContent } from "./prompt.js";
import { PROVIDER, presetOf, workspaceOf } from "./preset.js";

export function failureOf(message, code = "PROVIDER") {
  return { message: String(message), code: String(code) };
}

export function finishStop() {
  return { type: "finish", reason: { kind: "stop" } };
}

export function finishError(message, code = "PROVIDER") {
  return { type: "finish", reason: { kind: "error", failure: failureOf(message, code) } };
}

export function finishAborted(message = "cancelled", code = "ABORTED") {
  return { type: "finish", reason: { kind: "aborted", failure: failureOf(message, code) } };
}

/**
 * Model id chosen in the DSH picker / loop config.
 * Accepts `config.model` or `options.model`. The legacy dummy id is ignored
 * by AcpHost.setModel, so a stale "codebuddy" value will keep the session default.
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
 * A getter throw is treated as a missing service.
 */
export function serviceOf(ctx, name) {
  if (ctx === undefined || ctx === null || typeof ctx !== "object") return undefined;
  try {
    return ctx[name];
  } catch {
    return undefined;
  }
}

/**
 * Reasoning effort chosen in the DSH composer picker.
 * Accepts official GenerateOptions.reasoningEffort or config.reasoningEffort.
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

/**
 * Official "完全权限" (`danger-full-access`) also sets approval policy to
 * `never`. In that mode `approval.request()` is rejected immediately, which
 * is correct for official sandbox escalation but wrong for ACP
 * tool permissions — the user already granted full access. Honor that
 * preset by selecting an allow option (allow_once, or allow_always if that
 * is the only allow option) and skip the official prompt.
 *
 * Otherwise fail closed: never auto-approve. "allowed-once" maps to
 * allow_once (never upgraded to allow_always). Missing approval service,
 * missing agent, thrown request, or rejected / unavailable maps to a reject
 * option. User abort and a cancelled approval outcome map to cancelled,
 * not reject. allow_always is not remembered by this client.
 */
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
  // Deliberately no fallback to `approval.effectivePolicy`: `never` means the
  // host refuses every approval question without asking, so treating it as
  // "full access" would grant an ACP agent exactly the permission the user
  // turned off. Without the preset service the answer is "not full access".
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

export async function decisionFromApproval(ctx, agent, event, signal, displayName = "CodeBuddy") {
  const options = event && Array.isArray(event.options) ? event.options : [];
  if (signal !== undefined && signal.aborted) return "cancelled";
  if (!agent) return rejectDecisionForOptions(options);
  const hasQuestions = event && Array.isArray(event.questions) && event.questions.length > 0;
  // Question / form prompts must never be auto-approved, even under
  // official danger-full-access. Those are not tool permissions.
  if (isFullAccessSession(ctx, agent) && !hasQuestions) return allowDecisionForOptions(options);
  const answer = await waitForPermissionAnswer(event, signal);
  if (answer && (answer.decision === "cancelled" || answer.decision === "cancel")) return "cancelled";
  if (answer && typeof answer === "object" && answer.answers && typeof answer.answers === "object") {
    const result = { answers: answer.answers };
    if (typeof answer.optionId === "string" && answer.optionId.trim() !== "") result.optionId = answer.optionId.trim();
    if (typeof answer.decision === "string" && answer.decision.trim() !== "") result.decision = answer.decision.trim();
    if (typeof answer.reply === "string") result.reply = answer.reply;
    return result;
  }
  if (answer && typeof answer.optionId === "string" && answer.optionId.trim() !== "") {
    const result = { optionId: answer.optionId.trim() };
    if (typeof answer.decision === "string" && answer.decision.trim() !== "") result.decision = answer.decision.trim();
    return result;
  }
  if (answer && typeof answer.decision === "string" && answer.decision.trim() !== "") {
    return answer.decision.trim();
  }
  return rejectDecisionForOptions(options);
}

function abortPromise(signal) {
  if (signal.aborted) {
    return Promise.reject(Object.assign(new Error("cancelled"), { code: "cancelled" }));
  }
  return new Promise((_, reject) => {
    signal.addEventListener("abort", () => {
      reject(Object.assign(new Error("cancelled"), { code: "cancelled" }));
    }, { once: true });
  });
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

/**
 * Map one ACP client event onto assistant-stream chunks.
 * Tool calls are persisted as ordinary text fences (`dsh-acp-tool`) — never
 * official `tool-call` blocks — so the DSH loop will not try to execute them
 * as host tools.
 *
 * Each toolCallId keeps its own open text block. Status updates append a new
 * closed fence in that block; the client shows only the latest snapshot, so
 * a later completed / failed / cancelled state is not swallowed after an
 * early in-progress flush. Assistant text uses a separate index and may stay
 * open alongside tool blocks.
 */
function toolKey(event, state) {
  if (event && event.toolCallId !== undefined && event.toolCallId !== null && String(event.toolCallId).trim() !== "") {
    return String(event.toolCallId);
  }
  state.anonTools = (state.anonTools ?? 0) + 1;
  return `__anon_${state.anonTools}`;
}

function ensureToolMap(state) {
  if (!(state.tools instanceof Map)) state.tools = new Map();
  return state.tools;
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

function emptyToolEntry() {
  return {
    title: "",
    name: "",
    kind: "",
    status: "",
    rawInput: undefined,
    locations: undefined,
    content: undefined,
    rawOutput: undefined,
    toolCallId: "",
    seq: 0,
    permission: undefined,
    block: undefined
  };
}

function mergeTool(prev, event) {
  const next = prev === undefined ? emptyToolEntry() : prev;
  let changed = prev === undefined;
  if (takeField(next, "name", event.name)) changed = true;
  if ((next.name === "" || next.name === undefined) && looksLikeToolName(event.title)) {
    next.name = event.title.trim();
    changed = true;
  }
  if ((next.name === "" || next.name === undefined) && looksLikeToolName(next.title)) {
    next.name = next.title;
    changed = true;
  }
  if (takeField(next, "title", event.title)) changed = true;
  if (takeField(next, "kind", event.kind)) changed = true;
  if (takeField(next, "rawInput", event.rawInput)) changed = true;
  if (takeField(next, "locations", event.locations)) changed = true;
  if (event.toolCallId !== undefined && event.toolCallId !== null && String(event.toolCallId).trim() !== "") {
    next.toolCallId = String(event.toolCallId);
  }
  if (typeof event.status === "string" && event.status.trim() !== "" && event.status.trim() !== next.status) {
    next.status = event.status.trim();
    changed = true;
  }
  if (mergeToolContent(next, event)) changed = true;
  return { next, changed };
}

function permissionsEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Identity of the card the user needs to see change. Output, diffs, and
 * subagent transcripts are omitted: those grow on every chunk and were being
 * appended into the durable assistant event (message text and stream), which
 * made history open parse multi-megabyte lines.
 */
function fencePaintKey(body) {
  if (!body || typeof body !== "object") return "";
  const entries = Array.isArray(body.entries)
    ? body.entries.map((item) => {
      if (!item || typeof item !== "object") return item;
      const content = typeof item.content === "string" ? item.content.slice(0, 120) : item.content;
      return {
        toolCallId: item.toolCallId,
        title: item.title,
        content,
        status: item.status,
        priority: item.priority
      };
    })
    : undefined;
  return JSON.stringify({
    type: body.type,
    toolCallId: body.toolCallId,
    id: body.id,
    planId: body.planId,
    action: body.action,
    title: body.title,
    name: body.name,
    kind: body.kind,
    status: body.status,
    summary: body.summary,
    permission: body.permission,
    activity: body.activity,
    tools: body.tools,
    error: body.error,
    level: body.level,
    text: body.text,
    description: body.description,
    resolved: body.resolved,
    expired: body.expired,
    chosen: body.chosen,
    cancellable: body.cancellable,
    entries
  });
}

function fenceCarriesResult(body) {
  if (!body || typeof body !== "object") return true;
  const status = typeof body.status === "string" ? body.status : "";
  if (isTerminalStatus(status) || status === "rejected" || status === "complete") return true;
  if (body.resolved === true || body.expired === true) return true;
  if (body.action === "remove") return true;
  return false;
}

function fenceDeltaText(body, fullText) {
  if (fenceCarriesResult(body)) return fullText;
  const next = { ...body };
  delete next.output;
  delete next.diffs;
  delete next.prompt;
  delete next.reply;
  delete next.content;
  return formatToolFence(next);
}

function* emitFence(state, entry, snapshot) {
  if (entry === undefined || entry === null) return;
  if (entry.block !== undefined && entry.block.closed) return;
  entry.seq = (entry.seq ?? 0) + 1;
  const body = snapshot && typeof snapshot === "object" ? { ...snapshot, seq: entry.seq } : snapshot;
  const text = formatToolFence(body);
  const first = entry.block === undefined;
  if (first) {
    yield* closeBlock(state, "thought");
    yield* closeBlock(state, "text");
    entry.block = { index: state.nextIndex++, text: "", paintKey: undefined };
    yield { type: "block-start", index: entry.block.index, blockType: "text" };
  }
  // block-end reads this string. Keep the latest fence only so message.content
  // stores one snapshot, not every intermediate one concatenated.
  entry.block.text = text;
  const paintKey = fencePaintKey(body);
  if (!first && paintKey === entry.block.paintKey) return;
  entry.block.paintKey = paintKey;
  yield { type: "text-delta", index: entry.block.index, text: fenceDeltaText(body, text) };
}

function* emitToolSnapshot(state, entry) {
  yield* emitFence(state, entry, snapshotOf(entry));
}

function ensureMap(state, key) {
  if (!(state[key] instanceof Map)) state[key] = new Map();
  return state[key];
}

function childSessionId(event, state) {
  const sid = event && typeof event.sessionId === "string" ? event.sessionId.trim() : "";
  if (sid === "") return "";
  if (state.parentSessionId && sid === state.parentSessionId) return "";
  if (state.subagents instanceof Map && state.subagents.has(sid)) return sid;
  if (state.parentSessionId && sid !== state.parentSessionId) return sid;
  return "";
}

function emptySubagentEntry(id) {
  return {
    id,
    title: "",
    description: "",
    status: "running",
    prompt: "",
    reply: "",
    error: "",
    cancellable: false,
    entries: [],
    tools: 0,
    seq: 0,
    block: undefined
  };
}

function* emitSubagent(state, entry) {
  yield* emitFence(state, entry, subagentSnapshot(entry, entry.seq + 1));
}

function* applyPlanEvent(event, state) {
  const plans = ensureMap(state, "plans");
  const planId = typeof event.planId === "string" && event.planId.trim() !== "" ? event.planId.trim() : "default";
  if (event.action === "remove") {
    const entry = plans.get(planId);
    if (entry === undefined) {
      plans.delete(planId);
      return;
    }
    yield* emitFence(state, entry, planSnapshot(entry.plan, { planId, action: "remove", seq: (entry.seq ?? 0) + 1 }));
    yield* closeToolBlock(entry);
    plans.delete(planId);
    return;
  }
  const entry = plans.get(planId) || { planId, plan: undefined, seq: 0, block: undefined };
  entry.plan = event.plan;
  entry.action = event.action || "update";
  plans.set(planId, entry);
  yield* emitFence(state, entry, planSnapshot(entry.plan, { planId, action: entry.action, seq: (entry.seq ?? 0) + 1 }));
}

function* applyNoticeEvent(event, state) {
  const notices = ensureMap(state, "notices");
  const compaction = event && event.type === "compaction";
  const key = compaction ? "compaction" : ("notice:" + String((state.noticeSeq = (state.noticeSeq ?? 0) + 1)));
  const entry = notices.get(key) || { id: compaction ? "compaction" : key, seq: 0, block: undefined };
  if (compaction) event = { ...event, id: "compaction" };
  else if (!event.id) event = { ...event, id: entry.id };
  entry.event = event;
  notices.set(key, entry);
  yield* emitFence(state, entry, noticeSnapshot(event, (entry.seq ?? 0) + 1));
  if (!compaction || (event && (event.status === "completed" || event.inProgress === false))) {
    yield* closeToolBlock(entry);
  }
}

function* applySubagentEvent(event, state) {
  if (!event || !event.id) return;
  const subagents = ensureMap(state, "subagents");
  const entry = subagents.get(event.id) || emptySubagentEntry(event.id);
  if (typeof event.title === "string" && event.title.trim() !== "") entry.title = event.title.trim();
  if (typeof event.description === "string" && event.description.trim() !== "") entry.description = event.description.trim();
  if (typeof event.status === "string" && event.status.trim() !== "") entry.status = event.status.trim();
  if (typeof event.error === "string") entry.error = event.error;
  if (typeof event.activity === "string") entry.activity = event.activity;
  if (event.cancellable === true) entry.cancellable = true;
  subagents.set(event.id, entry);
  yield* emitSubagent(state, entry);
  if (isTerminalStatus(entry.status) || entry.status === "complete" || entry.status === "completed") {
    yield* closeToolBlock(entry);
  }
}

function* applySessionMessageEvent(event, state) {
  const childId = event && event.recipientSessionId && state.subagents instanceof Map && state.subagents.has(event.recipientSessionId)
    ? event.recipientSessionId
    : (event && event.senderSessionId && state.subagents instanceof Map && state.subagents.has(event.senderSessionId) ? event.senderSessionId : "");
  if (childId === "") return;
  const entry = state.subagents.get(childId) || emptySubagentEntry(childId);
  const incoming = event.recipientSessionId === childId;
  const field = incoming ? "prompt" : "reply";
  const text = typeof event.text === "string" ? event.text : "";
  if (event.append === true && typeof entry[field] === "string") entry[field] += text;
  else entry[field] = text;
  state.subagents.set(childId, entry);
  yield* emitSubagent(state, entry);
}

function* applyChildTool(event, state, childId) {
  const subagents = ensureMap(state, "subagents");
  const entry = subagents.get(childId) || emptySubagentEntry(childId);
  if (!Array.isArray(entry.entries)) entry.entries = [];
  const toolCallId = event && event.toolCallId ? String(event.toolCallId) : "";
  const title = typeof event.title === "string" && event.title.trim() !== "" ? event.title.trim() : (typeof event.name === "string" ? event.name : "工具");
  const status = typeof event.status === "string" ? event.status : "";
  const item = { toolCallId, title, status };
  const index = toolCallId !== "" ? entry.entries.findIndex((row) => row && row.toolCallId === toolCallId) : -1;
  if (index >= 0) entry.entries[index] = { ...entry.entries[index], ...item };
  else entry.entries.push(item);
  entry.tools = entry.entries.length;
  if (typeof event.title === "string" && entry.title === "") entry.title = event.title;
  subagents.set(childId, entry);
  yield* emitSubagent(state, entry);
}

function* applyElicitationEvent(event, state) {
  const elicitations = ensureMap(state, "elicitations");
  const id = event && event.id !== undefined && event.id !== null ? String(event.id) : "";
  if (id === "") return;
  const entry = elicitations.get(id) || { id, seq: 0, block: undefined };
  entry.title = event && typeof event.title === "string" ? event.title : entry.title;
  entry.form = event && event.form !== undefined ? event.form : entry.form;
  if (event && event.resolved === true) entry.resolved = true;
  if (event && event.expired === true) entry.expired = true;
  if (event && typeof event.chosen === "string") entry.chosen = event.chosen;
  elicitations.set(id, entry);
  yield* emitFence(state, entry, elicitationSnapshot(entry, (entry.seq ?? 0) + 1));
  if (entry.resolved === true || entry.expired === true) yield* closeToolBlock(entry);
}

function* applyElicitationSettled(event, state) {
  const elicitations = state.elicitations;
  if (!(elicitations instanceof Map)) return;
  const id = event && event.id !== undefined ? String(event.id) : "";
  const entry = elicitations.get(id);
  if (!entry) return;
  entry.resolved = true;
  if (typeof event.chosen === "string") entry.chosen = event.chosen;
  if (!entry.block || entry.block.closed) return;
  yield* emitFence(state, entry, elicitationSnapshot(entry, (entry.seq ?? 0) + 1));
  yield* closeToolBlock(entry);
}

function* closeToolBlock(entry) {
  if (!entry || !entry.block || entry.block.closed) return;
  yield { type: "block-end", index: entry.block.index, block: { type: "text", text: entry.block.text } };
  entry.block.closed = true;
}

function shouldEmitTool(entry, changed, becameTerminal) {
  if (!changed && !becameTerminal) return false;
  return isDisplayReady(entry) || isTerminalStatus(entry.status) || humanToolTitle(entry) !== "";
}

function* applyToolEvent(event, state) {
  const childId = childSessionId(event, state);
  if (childId !== "") {
    yield* applyChildTool(event, state, childId);
    return;
  }
  const tools = ensureToolMap(state);
  const id = toolKey(event, state);
  const prev = tools.get(id);
  const prevStatus = prev && prev.status ? prev.status : "";
  const { next, changed } = mergeTool(prev, event);
  if (!next.toolCallId) next.toolCallId = id;
  const becameTerminal = isTerminalStatus(next.status) && !isTerminalStatus(prevStatus);
  tools.set(id, next);
  if (!shouldEmitTool(next, changed, becameTerminal)) return;
  if (isTerminalStatus(next.status) && next.permission) {
    next.permission = { ...next.permission, resolved: true };
  }
  yield* emitToolSnapshot(state, next);
  if (isTerminalStatus(next.status)) {
    yield* closeToolBlock(next);
  }
}

function* applyPermissionEvent(event, state) {
  const tools = ensureToolMap(state);
  const permission = {
    id: event && event.id !== undefined ? String(event.id) : "",
    title: event && typeof event.title === "string" ? event.title : "",
    description: event && typeof event.description === "string" ? event.description : "",
    options: event && Array.isArray(event.options) ? event.options : [],
    questions: event && Array.isArray(event.questions) ? event.questions : [],
    byIndex: event && event.byIndex === true
  };
  const toolCallId = event && event.toolCallId ? String(event.toolCallId) : "";
  const key = toolCallId !== "" ? toolCallId : (permission.id !== "" ? `permission:${permission.id}` : toolKey(event, state));
  const prev = tools.get(key);
  const next = prev === undefined ? emptyToolEntry() : prev;
  if (toolCallId !== "") next.toolCallId = toolCallId;
  if (!next.toolCallId) next.toolCallId = key;
  if (next.title === "" && permission.title !== "") next.title = permission.title;
  if (next.status === "") next.status = "pending";
  if (permissionsEqual(next.permission, permission) && prev !== undefined) return;
  next.permission = permission;
  tools.set(key, next);
  yield* emitToolSnapshot(state, next);
}

function* applyPermissionSettled(event, state) {
  const tools = ensureToolMap(state);
  const toolCallId = event && event.toolCallId ? String(event.toolCallId) : "";
  const permissionId = event && event.id !== undefined ? String(event.id) : "";
  let entry;
  if (toolCallId !== "" && tools.has(toolCallId)) entry = tools.get(toolCallId);
  if (entry === undefined && permissionId !== "" && tools.has(`permission:${permissionId}`)) {
    entry = tools.get(`permission:${permissionId}`);
  }
  if (entry === undefined) {
    for (const candidate of tools.values()) {
      if (candidate && candidate.permission && String(candidate.permission.id) === permissionId) {
        entry = candidate;
        break;
      }
    }
  }
  if (entry === undefined || entry.permission === undefined) return;
  entry.permission = { ...entry.permission, resolved: true };
  if (!entry.block || entry.block.closed) return;
  yield* emitToolSnapshot(state, entry);
}

export function* chunksFromEvent(event, state) {
  if (event === undefined || event === null || typeof event !== "object") return;
  if (event.type === "thought") {
    yield* closeBlock(state, "text");
    if (state.thought === undefined) {
      state.thought = { index: state.nextIndex++, text: "" };
      yield { type: "block-start", index: state.thought.index, blockType: "reasoning" };
    }
    const text = typeof event.text === "string" ? event.text : "";
    if (text !== "") {
      state.thought.text += text;
      yield { type: "reasoning-delta", index: state.thought.index, text };
    }
    return;
  }
  if (event.type === "text") {
    yield* closeBlock(state, "thought");
    if (state.text === undefined) {
      state.text = { index: state.nextIndex++, text: "" };
      yield { type: "block-start", index: state.text.index, blockType: "text" };
    }
    const text = typeof event.text === "string" ? event.text : "";
    if (text !== "") {
      state.text.text += text;
      yield { type: "text-delta", index: state.text.index, text };
    }
    return;
  }
  if (event.type === "tool") {
    yield* applyToolEvent(event, state);
    return;
  }
  if (event.type === "permission") {
    yield* applyPermissionEvent(event, state);
    return;
  }
  if (event.type === "permission-settled") {
    yield* applyPermissionSettled(event, state);
    return;
  }
  if (event.type === "plan") {
    yield* applyPlanEvent(event, state);
    return;
  }
  if (event.type === "notice" || event.type === "compaction") {
    yield* applyNoticeEvent(event, state);
    return;
  }
  if (event.type === "subagent") {
    yield* applySubagentEvent(event, state);
    return;
  }
  if (event.type === "session_message") {
    yield* applySessionMessageEvent(event, state);
    return;
  }
  if (event.type === "elicitation") {
    yield* applyElicitationEvent(event, state);
    return;
  }
  if (event.type === "elicitation-settled") {
    yield* applyElicitationSettled(event, state);
    return;
  }
}

function* emitPlainText(state, text) {
  if (typeof text !== "string" || text === "") return;
  yield* closeBlock(state, "thought");
  if (state.text === undefined) {
    state.text = { index: state.nextIndex++, text: "" };
    yield { type: "block-start", index: state.text.index, blockType: "text" };
  }
  state.text.text += text;
  yield { type: "text-delta", index: state.text.index, text };
}

export function* closeBlock(state, which) {
  if (which === "thought" || which === "all") {
    if (state.thought !== undefined) {
      yield { type: "block-end", index: state.thought.index, block: { type: "reasoning", text: state.thought.text } };
      state.thought = undefined;
    }
  }
  if (which === "text" || which === "all") {
    if (state.text !== undefined) {
      yield { type: "block-end", index: state.text.index, block: { type: "text", text: state.text.text } };
      state.text = undefined;
    }
  }
}

function* finalizeTools(state) {
  const tools = state.tools;
  if (!(tools instanceof Map)) return;
  for (const entry of tools.values()) {
    if (!entry) continue;
    if (entry.permission && !entry.permission.resolved) {
      entry.permission = { ...entry.permission, expired: true };
    }
    const open = entry.block !== undefined && !entry.block.closed;
    if (open || entry.block === undefined) {
      if (open || isDisplayReady(entry) || humanToolTitle(entry) !== "" || isTerminalStatus(entry.status)) {
        yield* emitToolSnapshot(state, entry);
      }
    }
    yield* closeToolBlock(entry);
  }
}

function* finalizeTyped(state, key, snapshotFor) {
  const map = state[key];
  if (!(map instanceof Map)) return;
  for (const entry of map.values()) {
    if (!entry) continue;
    if (key === "elicitations" && !entry.resolved && !entry.expired) entry.expired = true;
    const open = entry.block !== undefined && !entry.block.closed;
    if (open || entry.block === undefined) {
      const snapshot = snapshotFor(entry);
      if (snapshot) yield* emitFence(state, entry, snapshot);
    }
    yield* closeToolBlock(entry);
  }
}

export function* closeAll(state) {
  yield* finalizeTools(state);
  yield* finalizeTyped(state, "plans", (entry) => planSnapshot(entry.plan, {
    planId: entry.planId || "default",
    action: entry.action || "update",
    seq: (entry.seq ?? 0) + 1
  }));
  yield* finalizeTyped(state, "notices", (entry) => noticeSnapshot(entry.event || { type: "notice", id: entry.id, text: entry.title || "" }, (entry.seq ?? 0) + 1));
  yield* finalizeTyped(state, "subagents", (entry) => subagentSnapshot(entry, (entry.seq ?? 0) + 1));
  yield* finalizeTyped(state, "elicitations", (entry) => elicitationSnapshot(entry, (entry.seq ?? 0) + 1));
  yield* closeBlock(state, "all");
}

/** DSH frames the source messages as a JSON array after this sentence. */
const TITLE_FRAME = /\[\s*\{[\s\S]*$|\[\s*\]\s*$|^\s*\[[\s\S]*$/;

/**
 * Recover the original human messages from a `session-title` purpose request.
 *
 * The DSH title provider sends system instructions plus a framed input such as
 * `Generate the session title from this JSON array of human messages:\n[{...}]`.
 * Returning that prompt verbatim would pin a useless title, so the JSON frame
 * is decoded (keeping each message's logged `seq`). `null` means no frame was
 * found and the caller may fall back to the plain prompt; an empty array means
 * a decoded frame with no usable text, which is "no title" rather than an
 * instruction-shaped title. The agent is never started for an auxiliary call.
 */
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

/** Drop markdown/structural noise that makes a poor one-line title. */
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

/** Strip leading `@"path/with spaces"` / `@path/` mention tokens when prose follows. */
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

/** Take one line worth of leading text, capped per script like DSH's fallback. */
function titleFromText(input) {
  const rawClean = titlePlainText(input);
  if (rawClean === "") return "";
  const clean = stripLeadingMentions(rawClean) || rawClean;
  const leading = /^[^\s\u3400-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]+/.exec(clean);
  if (leading !== null && leading[0].length <= 24) {
    // Keep a leading path/qualifier (`@pkg/…`, `src/auth.ts:`) whole so a
    // mixed-script prompt is not cut right after its ASCII prefix.
    const prefix = leading[0].trimEnd();
    const rest = clean.slice(leading[0].length);
    const suffix = /^[\u3400-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]+/.exec(rest);
    const tail = suffix === null
      ? rest.split(" ").filter(Boolean).slice(0, TITLE_MAX_WORDS - 1).join(" ")
      : Array.from(suffix[0]).slice(0, TITLE_MAX_CJK - 2).join("");
    return clampTitleBytes([prefix, tail].filter(Boolean).join(" "));
  }
  let out;
  if (/[\u3400-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/.test(clean)) {
    out = Array.from(clean).slice(0, TITLE_MAX_CJK).join("");
  } else {
    out = clean.split(" ").filter(Boolean).slice(0, TITLE_MAX_WORDS).join(" ");
  }
  return clampTitleBytes(out);
}

/** Cut one title to the byte and character budgets without splitting a code point. */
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

/**
 * Derive a session title locally from an auxiliary request, or "" when the
 * request carries no visible human text. Later messages win only when the
 * newest one is empty after cleanup.
 */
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

/**
 * Answer an auxiliary (`purpose`) request without a model call. Session-title
 * requests are named locally from the user's own words; anything else gets a
 * readable one-line summary so a model-name title is never pinned either.
 */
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
 */
export async function* streamTurn(options, deps) {
  const signal = options && options.signal;
  if (signal !== undefined && signal.aborted) {
    yield finishAborted();
    return;
  }
  const ctx = deps && deps.ctx;
  const agent = agentOf(ctx, options);
  const label = displayNameOf(agent, options);
  const agentId = agentIdOf(agent, options);

  const purpose = options && options.purpose !== undefined && options.purpose !== null ? String(options.purpose) : "";
  if (purpose !== "") {
    // Only the title request can be answered without a model call. Compaction
    // and review purposes also arrive here, and answering them with a one-line
    // title would look like success while dropping the context they summarise.
    if (purpose !== "session-title") {
      yield finishError(label + " cannot serve the " + purpose + " request", "UNSUPPORTED");
      return;
    }
    yield* emitTitle(options, label);
    return;
  }

  const content = userTurnContent(options && options.messages);
  if (!hasUserPrompt(content)) {
    yield finishError(noPromptMessage(label), "INVALID_ARGS");
    return;
  }

  const director = deps && deps.director;
  const cwd = workspaceOf(agent);
  if (cwd === "") {
    yield finishError(NO_WORKSPACE_MESSAGE, "INVALID_ARGS");
    return;
  }
  if (director === undefined || typeof director.hostFor !== "function") {
    yield finishError(label + " adapter is not initialized", "PROVIDER");
    return;
  }

  const sessionId = agent && agent.id !== undefined ? String(agent.id) : String(options && options.sessionId ? options.sessionId : "default");
  const host = director.hostFor(sessionId, agentId);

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

  const state = {
    nextIndex: 0,
    text: undefined,
    thought: undefined,
    tools: new Map(),
    plans: new Map(),
    notices: new Map(),
    subagents: new Map(),
    elicitations: new Map(),
    parentSessionId: host && host.sessionId ? String(host.sessionId) : ""
  };

  const queue = [];
  let wake;
  let settled = false;
  let endError;

  const bump = () => {
    if (wake !== undefined) {
      const fn = wake;
      wake = undefined;
      fn();
    }
  };

  const onEvent = (event) => {
    queue.push(event);
    bump();
  };

  const model = selectedModelId(options);
  const reasoningEffort = selectedReasoningEffort(options);
  const mode = typeof director.modeFor === "function" ? director.modeFor(sessionId, agentId) : "";
  const turn = host.prompt(prompt, cwd, { onEvent, signal, model, reasoningEffort, mode }).then(
    () => {
      settled = true;
      bump();
    },
    (err) => {
      endError = err;
      settled = true;
      bump();
    }
  );

  const onAbort = () => {
    if (endError === undefined) {
      endError = Object.assign(new Error("cancelled"), { code: "cancelled" });
    }
    settled = true;
    bump();
  };
  if (signal !== undefined) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }

  const permissionTasks = [];
  const resolvePermissionPayload = (result) => {
    if (result !== undefined && result !== null && typeof result === "object") {
      const payload = {};
      if (typeof result.optionId === "string" && result.optionId.trim() !== "") payload.optionId = result.optionId.trim();
      if (typeof result.decision === "string" && result.decision.trim() !== "") payload.decision = result.decision.trim();
      if (result.answers && typeof result.answers === "object") payload.answers = result.answers;
      if (typeof result.reply === "string") payload.reply = result.reply;
      return payload;
    }
    return { decision: result };
  };
  const resolvePermissionEvent = async (event) => {
    let result;
    if (signal !== undefined && signal.aborted) {
      result = "cancelled";
    } else {
      result = await decisionFromApproval(ctx, agent, event, signal, label);
    }
    if (result && typeof result === "object" && result.answers && typeof result.answers === "object") {
      const built = answerFromQuestions(event, result.answers);
      if (built && built.optionId) result = { ...built, answers: built.answers || result.answers };
    }
    const payload = resolvePermissionPayload(result);
    payload.id = event.id;
    try {
      await host.resolvePermission(payload);
    } catch {
      try { await host.resolvePermission({ id: event.id, decision: "cancelled" }); } catch {}
    }
    onEvent({
      type: "permission-settled",
      id: event.id,
      toolCallId: event.toolCallId,
      optionId: payload.optionId,
      decision: payload.decision
    });
  };
  const resolveElicitationEvent = async (event) => {
    let result;
    if (signal !== undefined && signal.aborted) {
      result = { decision: "cancelled" };
    } else {
      result = await waitForPermissionAnswer(event, signal);
    }
    const decision = result && typeof result.decision === "string" ? result.decision : "";
    const reply = result && result.reply !== undefined
      ? result.reply
      : (decision === "decline" ? "decline" : undefined);
    let chosen = "";
    try {
      const response = await host.resolveElicitation({ id: event.id, reply, decision });
      chosen = response && response.action ? String(response.action) : "";
    } catch {
      try {
        const response = await host.resolveElicitation({ id: event.id, decision: "cancelled" });
        chosen = response && response.action ? String(response.action) : "cancel";
      } catch {}
    }
    onEvent({ type: "elicitation-settled", id: event.id, chosen: chosen || decision });
  };

  try {
    while (!settled || queue.length > 0) {
      if (queue.length === 0) {
        if (settled) break;
        await new Promise((resolve) => { wake = resolve; });
        continue;
      }
      const event = queue.shift();
      if (event && !state.parentSessionId && host && host.sessionId) {
        state.parentSessionId = String(host.sessionId);
      }
      if (event && event.type === "permission") {
        // Render the option overlay on the tool card, but do not block later
        // session updates / tool lines while waiting for the answer.
        yield* chunksFromEvent(event, state);
        permissionTasks.push(resolvePermissionEvent(event));
        continue;
      }
      if (event && event.type === "elicitation") {
        yield* chunksFromEvent(event, state);
        permissionTasks.push(resolveElicitationEvent(event));
        continue;
      }
      if (event && (event.type === "user" || event.type === "done" || event.type === "error")) continue;
      if (event && event.type === "context") continue;
      if (event && event.type === "usage") {
        if (event.usage) state.usage = event.usage;
        continue;
      }
      yield* chunksFromEvent(event, state);
    }
    if (permissionTasks.length > 0) {
      await Promise.all(permissionTasks);
    }
    while (queue.length > 0) {
      const event = queue.shift();
      if (event && (event.type === "permission-settled" || event.type === "tool" || event.type === "text" || event.type === "thought" || event.type === "plan" || event.type === "notice" || event.type === "compaction" || event.type === "subagent" || event.type === "session_message" || event.type === "elicitation" || event.type === "elicitation-settled")) {
        yield* chunksFromEvent(event, state);
      }
    }
    if (isCancelledError(endError, signal) && state.tools instanceof Map) {
      for (const entry of state.tools.values()) {
        if (entry && !isTerminalStatus(entry.status)) entry.status = "cancelled";
        if (entry && entry.permission && !entry.permission.resolved) {
          entry.permission = { ...entry.permission, expired: true };
        }
      }
    }
    if (endError instanceof SessionLoadError) {
      yield* emitPlainText(state, endError.userMessage("zh"));
    }
    yield* closeAll(state);
    if (state.usage) yield { type: "usage", usage: state.usage };
    if (isCancelledError(endError, signal)) {
      yield finishAborted(redact((endError && endError.message) || "cancelled"));
      return;
    }
    if (endError instanceof SessionLoadError) {
      yield finishError(endError.userMessage("zh"), "PROVIDER");
      return;
    }
    if (endError) {
      yield finishError(errorMessage(endError, host.command, host.loginName || label), errorCode(endError));
      return;
    }
    yield finishStop();
  } finally {
    if (signal !== undefined) signal.removeEventListener("abort", onAbort);
    try { await turn; } catch {}
  }
}

export { PROVIDER };
