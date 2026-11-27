/**
 * Durable, non-executable presentation for ACP tool calls.
 *
 * Official `tool-call` StreamChunks would be dispatched by the DSH agent
 * loop, so tools are persisted as ordinary text blocks containing a
 * `dsh-acp-tool` markdown fence. The web client renders the fence through
 * the official `conversation.chat.markdown.fence` slot. Each toolCallId
 * keeps one open text block; later snapshots are appended as additional
 * closed fences in that block, and the UI shows only the latest.
 */

import { MAX_OUTPUT, tailText } from "./output-limit.js";

export const FENCE_LANG = "dsh-acp-tool";
export const FENCE_LANGS = {
  tool: "dsh-acp-tool",
  plan: "dsh-acp-plan",
  notice: "dsh-acp-notice",
  compaction: "dsh-acp-notice",
  subagent: "dsh-acp-subagent",
  elicitation: "dsh-acp-elicit"
};
export const SCHEMA_VERSION = 1;
export const DIFF_PREVIEW_LIMIT = 4000;

export const TOOL_STATUS_ZH = {
  pending: "等待中",
  in_progress: "进行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消"
};

export const TOOL_STATUS_EN = {
  pending: "pending",
  in_progress: "in progress",
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled"
};

const GENERIC_TITLES = new Set([
  "工具",
  "tool",
  "tools",
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other"
]);

const DETAIL_KEYS = [
  "query",
  "q",
  "keyword",
  "keywords",
  "search",
  "pattern",
  "glob",
  "path",
  "file",
  "filepath",
  "filePath",
  "file_path",
  "target",
  "url",
  "uri",
  "command",
  "cmd",
  "input",
  "text",
  "prompt"
];

const QUOTE_PAIRS = [
  ['"', '"'],
  ["'", "'"],
  ["\u201c", "\u201d"],
  ["\u2018", "\u2019"],
  ["「", "」"],
  ["『", "』"]
];

const FENCE_RE = /```(dsh-acp-tool|dsh-acp-plan|dsh-acp-notice|dsh-acp-subagent|dsh-acp-elicit)[ \t]*\r?\n([\s\S]*?)```/g;

export function isBlank(value) {
  return typeof value !== "string" || value.trim() === "";
}

export function isGenericTitle(value) {
  if (isBlank(value)) return true;
  const trimmed = value.trim();
  if (trimmed === "工具") return true;
  return GENERIC_TITLES.has(trimmed.toLowerCase());
}

export function looksLikeToolName(value) {
  if (isBlank(value)) return false;
  return /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value.trim());
}

export function looksLikeDetail(value) {
  if (isBlank(value)) return false;
  const trimmed = value.trim();
  if (isQuoted(trimmed)) return true;
  return !looksLikeToolName(trimmed);
}

export function isTerminalStatus(status) {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export function isLiveStatus(status) {
  return status === "pending" || status === "in_progress";
}

export function statusLabel(status, lang = "zh") {
  if (isBlank(status)) return "";
  const trimmed = status.trim();
  const table = lang === "en" ? TOOL_STATUS_EN : TOOL_STATUS_ZH;
  return Object.prototype.hasOwnProperty.call(table, trimmed) ? table[trimmed] : trimmed;
}

export function stripQuotes(text) {
  const trimmed = String(text).trim();
  for (const [open, close] of QUOTE_PAIRS) {
    if (trimmed.startsWith(open) && trimmed.endsWith(close) && trimmed.length > open.length + close.length) {
      return trimmed.slice(open.length, -close.length).trim();
    }
  }
  return trimmed;
}

function isQuoted(text) {
  if (isBlank(text)) return false;
  return stripQuotes(text) !== text.trim();
}

function firstPathSep(text) {
  const forward = text.indexOf("/");
  const backward = text.indexOf("\\");
  if (forward < 0) return backward;
  if (backward < 0) return forward;
  return Math.min(forward, backward);
}

/**
 * Clip a long command or path so the prefix (tool/command) and the
 * trailing path segment stay readable, instead of cutting in the middle.
 * @param {string} text
 * @param {number} [max]
 * @returns {string}
 */
export function truncateDetail(text, max = 48) {
  const trimmed = String(text).replace(/\s+/g, " ").trim();
  if (trimmed.length <= max) return trimmed;
  const ellipsis = "…";
  const budget = Math.max(1, max - ellipsis.length);
  const slash = firstPathSep(trimmed);
  if (slash > 0) {
    let prefix = trimmed.slice(0, slash);
    const prefixLimit = Math.max(8, Math.floor(budget * 0.5));
    if (prefix.length > prefixLimit) prefix = prefix.slice(0, prefixLimit);
    const tailBudget = Math.max(8, budget - prefix.length);
    const path = trimmed.slice(slash);
    let tail = path.length <= tailBudget ? path : path.slice(path.length - tailBudget);
    if (path.length > tailBudget) {
      const innerForward = tail.indexOf("/");
      const innerBackward = tail.indexOf("\\");
      const inner = innerForward >= 0 && innerBackward >= 0
        ? Math.min(innerForward, innerBackward)
        : (innerForward >= 0 ? innerForward : innerBackward);
      if (inner > 0 && inner < tail.length - 3) tail = tail.slice(inner);
    }
    return `${prefix}${ellipsis}${tail}`;
  }
  const prefixLen = Math.max(8, Math.ceil(budget * 0.45));
  const suffixLen = Math.max(4, budget - prefixLen);
  return `${trimmed.slice(0, prefixLen)}${ellipsis}${trimmed.slice(-suffixLen)}`;
}

export function detailFromRawInput(rawInput) {
  if (rawInput === undefined || rawInput === null) return "";
  if (typeof rawInput === "string") return rawInput.trim();
  if (typeof rawInput !== "object") return "";
  for (const key of DETAIL_KEYS) {
    const value = rawInput[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
    if (Array.isArray(value)) {
      const joined = value
        .filter((item) => typeof item === "string")
        .map((item) => item.trim())
        .filter((item) => item !== "")
        .join(" ");
      if (joined !== "") return joined;
    }
  }
  return "";
}

export function detailFromLocations(locations) {
  if (!Array.isArray(locations) || locations.length === 0) return "";
  const first = locations[0];
  if (first === undefined || first === null || typeof first !== "object") return "";
  return typeof first.path === "string" ? first.path.trim() : "";
}

function formatNameDetail(name, detail) {
  const clipped = truncateDetail(stripQuotes(detail));
  if (clipped === "") return name;
  if (clipped.toLowerCase() === name.toLowerCase()) return name;
  return `${name}：「${clipped}」`;
}

export function humanToolTitle(entry) {
  if (entry === undefined || entry === null) return "";
  const official = typeof entry.title === "string" ? entry.title.trim() : "";
  const name = typeof entry.name === "string" ? entry.name.trim() : "";
  const kind = typeof entry.kind === "string" ? entry.kind.trim() : "";
  const detail = detailFromRawInput(entry.rawInput) || detailFromLocations(entry.locations);
  const label = looksLikeToolName(name)
    ? name
    : (looksLikeToolName(official)
      ? official
      : (name !== "" ? name : (kind !== "" && !isGenericTitle(kind) ? kind : "")));

  if (!isGenericTitle(official)) {
    if (label !== "" && official.toLowerCase() === label.toLowerCase() && detail !== "") {
      return formatNameDetail(label, detail);
    }
    if (label !== "" && looksLikeDetail(official) && !official.toLowerCase().startsWith(label.toLowerCase())) {
      return formatNameDetail(label, official);
    }
    return official;
  }
  if (label !== "" && detail !== "") return formatNameDetail(label, detail);
  if (label !== "") return label;
  if (detail !== "") return truncateDetail(detail);
  if (kind !== "") return kind;
  return "";
}

export function isDisplayReady(entry) {
  if (!isGenericTitle(entry && entry.title)) return true;
  if (detailFromRawInput(entry && entry.rawInput) || detailFromLocations(entry && entry.locations)) return true;
  if (entry && entry.permission && typeof entry.permission === "object") return true;
  return false;
}


export function lineStats(oldText, newText) {
  const oldLines = String(oldText ?? "").split("\n");
  const newLines = String(newText ?? "").split("\n");
  const counts = new Map();
  for (const line of oldLines) counts.set(line, (counts.get(line) || 0) + 1);
  let added = 0;
  let removed = 0;
  for (const line of newLines) {
    const n = counts.get(line) || 0;
    if (n > 0) counts.set(line, n - 1);
    else added += 1;
  }
  for (const n of counts.values()) removed += n;
  return { added, removed };
}

function unifiedPreview(path, oldText, newText, max = DIFF_PREVIEW_LIMIT) {
  const oldLines = String(oldText ?? "").split("\n");
  const newLines = String(newText ?? "").split("\n");
  const lines = [];
  if (typeof path === "string" && path.trim() !== "") {
    lines.push("--- " + path);
    lines.push("+++ " + path);
  }
  const oldSet = new Map();
  for (const line of oldLines) oldSet.set(line, (oldSet.get(line) || 0) + 1);
  const newSet = new Map();
  for (const line of newLines) newSet.set(line, (newSet.get(line) || 0) + 1);
  for (const line of oldLines) {
    const left = newSet.get(line) || 0;
    if (left > 0) newSet.set(line, left - 1);
    else lines.push("- " + line);
  }
  for (const line of newLines) {
    const left = oldSet.get(line) || 0;
    if (left > 0) oldSet.set(line, left - 1);
    else lines.push("+ " + line);
  }
  let preview = lines.join("\n");
  if (preview.length > max) preview = tailText(preview, max);
  return preview;
}

export function diffsFromContent(content) {
  const items = Array.isArray(content) ? content : [];
  const diffs = [];
  for (const item of items) {
    if (!isDiffItem(item)) continue;
    const path = typeof item.path === "string" ? item.path.trim() : "";
    const oldText = item.oldText !== undefined ? item.oldText : item.old_text;
    const newText = item.newText !== undefined ? item.newText : item.new_text;
    const counts = (typeof oldText === "string" || typeof newText === "string")
      ? lineStats(oldText ?? "", newText ?? "")
      : { added: Number.isFinite(item.added) ? item.added : 0, removed: Number.isFinite(item.removed) ? item.removed : 0 };
    const entry = { path, added: counts.added, removed: counts.removed };
    if (typeof oldText === "string" || typeof newText === "string") {
      entry.preview = unifiedPreview(path, oldText ?? "", newText ?? "");
    }
    diffs.push(entry);
  }
  return diffs;
}

export function outputFromEntry(entry) {
  if (!entry || typeof entry !== "object") return "";
  if (typeof entry.rawOutput === "string" && entry.rawOutput.trim() !== "") return tailText(entry.rawOutput);
  const content = Array.isArray(entry.content) ? entry.content : [];
  const parts = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "diff") continue;
    if (typeof item.text === "string") parts.push(item.text);
    else if (item.content && typeof item.content === "object" && typeof item.content.text === "string") {
      parts.push(item.content.text);
    }
  }
  const text = parts.join("\n");
  return text === "" ? "" : tailText(text);
}

function isDiffItem(item) {
  if (!item || typeof item !== "object") return false;
  if (item.type === "diff") return true;
  if (typeof item.path === "string" && (item.oldText !== undefined || item.newText !== undefined || item.new_text !== undefined || item.old_text !== undefined)) {
    return true;
  }
  return false;
}

export function restrainedSummary(entry) {
  if (!entry || typeof entry !== "object") return "";
  const diffs = Array.isArray(entry.diffs) ? entry.diffs : diffsFromContent(entry.content);
  if (diffs.length > 0) {
    const first = diffs[0];
    const path = (first && typeof first.path === "string" && first.path.trim() !== "")
      ? first.path.trim()
      : detailFromLocations(entry.locations);
    const counts = first && (first.added > 0 || first.removed > 0)
      ? `  +${first.added} −${first.removed}`
      : "";
    const extra = diffs.length > 1 ? ` 等 ${diffs.length} 个文件` : "";
    if (path !== "") return `含差异：${truncateDetail(path, 40)}${counts}${extra}`;
    return counts !== "" ? `含差异${counts}${extra}` : "含差异";
  }
  return "";
}

export function optionLabel(option, lang = "zh") {
  if (!option || typeof option !== "object") return lang === "en" ? "Option" : "选项";
  if (typeof option.name === "string" && option.name.trim() !== "") return option.name.trim();
  const kind = typeof option.kind === "string" ? option.kind : "";
  if (lang === "en") {
    if (kind === "allow_once") return "Allow once";
    if (kind === "allow_always") return "Always allow";
    if (kind === "reject_once") return "Reject";
    if (kind === "reject_always") return "Always reject";
    return "Option";
  }
  if (kind === "allow_once") return "允许一次";
  if (kind === "allow_always") return "始终允许";
  if (kind === "reject_once") return "拒绝";
  if (kind === "reject_always") return "始终拒绝";
  return "选项";
}

function sanitizeOptions(options) {
  if (!Array.isArray(options)) return [];
  const out = [];
  for (const item of options) {
    if (!item || typeof item !== "object") continue;
    const optionId = typeof item.optionId === "string" && item.optionId.trim() !== ""
      ? item.optionId.trim()
      : (typeof item.id === "string" && item.id.trim() !== "" ? item.id.trim() : "");
    if (optionId === "") continue;
    const next = { optionId };
    if (typeof item.name === "string" && item.name.trim() !== "") next.name = item.name.trim();
    if (typeof item.kind === "string" && item.kind.trim() !== "") next.kind = item.kind.trim();
    out.push(next);
  }
  return out;
}

export function sanitizePermission(permission) {
  if (!permission || typeof permission !== "object") return undefined;
  const id = permission.id !== undefined && permission.id !== null ? String(permission.id) : "";
  const options = sanitizeOptions(permission.options);
  const view = {
    id,
    options
  };
  if (typeof permission.title === "string" && permission.title.trim() !== "") view.title = permission.title.trim();
  if (typeof permission.description === "string" && permission.description.trim() !== "") {
    view.description = permission.description.trim();
  }
  if (permission.resolved === true) view.resolved = true;
  if (permission.expired === true) view.expired = true;
  if (permission.byIndex === true) view.byIndex = true;
  if (Array.isArray(permission.questions) && permission.questions.length > 0) {
    view.questions = permission.questions;
  }
  if (permission.form && typeof permission.form === "object") view.form = permission.form;
  if (typeof permission.chosen === "string" && permission.chosen.trim() !== "") view.chosen = permission.chosen.trim();
  return view;
}

export function snapshotOf(entry) {
  const toolCallId = entry && entry.toolCallId !== undefined && entry.toolCallId !== null
    ? String(entry.toolCallId)
    : "";
  const diffs = diffsFromContent(entry && entry.content);
  const snapshot = {
    v: SCHEMA_VERSION,
    type: "tool",
    toolCallId,
    title: humanToolTitle(entry) || "工具",
    status: entry && typeof entry.status === "string" ? entry.status : "",
    seq: entry && Number.isFinite(entry.seq) ? entry.seq : 0
  };
  if (entry && typeof entry.name === "string" && entry.name.trim() !== "") snapshot.name = entry.name.trim();
  if (entry && typeof entry.kind === "string" && entry.kind.trim() !== "") snapshot.kind = entry.kind.trim();
  const summary = restrainedSummary({ ...entry, diffs });
  if (summary !== "") snapshot.summary = summary;
  if (diffs.length > 0) snapshot.diffs = diffs;
  const output = outputFromEntry(entry);
  if (output !== "") snapshot.output = output;
  if (entry && entry.permission && typeof entry.permission === "object") {
    const permission = sanitizePermission(entry.permission);
    if (permission !== undefined) snapshot.permission = permission;
  }
  return snapshot;
}

export function formatFence(lang, snapshot) {
  const name = typeof lang === "string" && lang.trim() !== "" ? lang.trim() : FENCE_LANG;
  // A backtick inside the payload would close the fence early: FENCE_RE stops
  // at the first ``` no matter where it sits, the JSON then fails to parse, and
  // the whole tool card disappears. JSON has no backtick syntax of its own, so
  // every one of them is inside a string literal and `\u0060` is equivalent.
  const body = JSON.stringify(snapshot).replace(/`/g, "\\u0060");
  return `\n\`\`\`${name}\n${body}\n\`\`\`\n`;
}

export function formatToolFence(snapshot) {
  const lang = snapshot && snapshot.type && FENCE_LANGS[snapshot.type] ? FENCE_LANGS[snapshot.type] : FENCE_LANG;
  return formatFence(lang, snapshot);
}

export function planSnapshot(plan, { planId = "default", action = "update", seq = 0 } = {}) {
  const record = plan && typeof plan === "object" ? plan : {};
  const entries = Array.isArray(record.entries) ? record.entries : [];
  const done = entries.filter((item) => item && item.status === "completed").length;
  const live = entries.some((item) => item && item.status === "in_progress");
  const title = live
    ? (entries.length ? `正在执行 ${entries.length} 步计划` : "正在执行计划")
    : (done === entries.length && entries.length > 0
      ? `完成了 ${entries.length} 步计划`
      : (entries.length ? `计划了 ${entries.length} 项` : "计划"));
  const snapshot = {
    v: SCHEMA_VERSION,
    type: "plan",
    planId: typeof planId === "string" && planId.trim() !== "" ? planId : "default",
    action,
    title,
    entries,
    done,
    seq
  };
  if (typeof record.content === "string" && record.content.trim() !== "") snapshot.content = record.content;
  if (typeof record.path === "string" && record.path.trim() !== "") snapshot.path = record.path;
  if (typeof record.type === "string") snapshot.planType = record.type;
  return snapshot;
}

export function noticeSnapshot(event, seq = 0) {
  const text = event && typeof event.text === "string" ? event.text.trim() : "";
  const kind = event && event.type === "compaction" ? "compaction" : "notice";
  const status = event && typeof event.status === "string" ? event.status : "";
  let title = text;
  if (kind === "compaction") {
    if (status === "in_progress" || event && event.inProgress === true) title = title || "正在压缩上下文";
    else title = title || "已压缩上下文";
  }
  if (title === "") title = "通知";
  const snapshot = {
    v: SCHEMA_VERSION,
    type: kind,
    id: kind === "compaction" ? "compaction" : (event && event.id !== undefined && event.id !== null ? String(event.id) : `notice-${seq}`),
    title,
    seq
  };
  if (text !== "" && text !== title) snapshot.text = text;
  if (status !== "") snapshot.status = status;
  if (event && typeof event.level === "string") snapshot.level = event.level;
  return snapshot;
}

export function subagentSnapshot(entry, seq = 0) {
  const record = entry && typeof entry === "object" ? entry : {};
  const id = record.id !== undefined && record.id !== null ? String(record.id) : "";
  const title = typeof record.title === "string" && record.title.trim() !== ""
    ? record.title.trim()
    : (typeof record.description === "string" && record.description.trim() !== "" ? record.description.trim() : "子智能体");
  const tools = Number.isFinite(record.tools) ? record.tools : (Array.isArray(record.entries) ? record.entries.length : 0);
  const snapshot = {
    v: SCHEMA_VERSION,
    type: "subagent",
    id,
    title,
    status: typeof record.status === "string" && record.status.trim() !== "" ? record.status : "running",
    tools,
    seq
  };
  if (typeof record.description === "string" && record.description.trim() !== "") snapshot.description = record.description.trim();
  if (typeof record.activity === "string" && record.activity.trim() !== "") snapshot.activity = record.activity.trim();
  if (typeof record.prompt === "string" && record.prompt !== "") snapshot.prompt = tailText(record.prompt);
  if (typeof record.reply === "string" && record.reply !== "") snapshot.reply = tailText(record.reply);
  if (typeof record.error === "string" && record.error.trim() !== "") snapshot.error = record.error.trim();
  if (record.cancellable === true) snapshot.cancellable = true;
  if (Array.isArray(record.entries) && record.entries.length > 0) snapshot.entries = record.entries;
  return snapshot;
}

export function elicitationSnapshot(entry, seq = 0) {
  const record = entry && typeof entry === "object" ? entry : {};
  const snapshot = {
    v: SCHEMA_VERSION,
    type: "elicitation",
    id: record.id !== undefined && record.id !== null ? String(record.id) : "",
    title: typeof record.title === "string" && record.title.trim() !== "" ? record.title.trim() : "需要填写表单",
    form: record.form,
    seq
  };
  if (record.resolved === true) snapshot.resolved = true;
  if (record.expired === true) snapshot.expired = true;
  if (typeof record.chosen === "string") snapshot.chosen = record.chosen;
  return snapshot;
}

export function parseSnapshotLine(line) {
  if (typeof line !== "string") return null;
  const trimmed = line.trim();
  if (trimmed === "" || !trimmed.startsWith("{")) return null;
  try {
    const value = JSON.parse(trimmed);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    if (typeof value.toolCallId !== "string" && typeof value.title !== "string" && typeof value.type !== "string") return null;
    return value;
  } catch {
    return null;
  }
}

export function snapshotsFromFenceCode(code) {
  if (typeof code !== "string" || code.trim() === "") return [];
  const snapshots = [];
  for (const line of code.split(/\r?\n/)) {
    const snapshot = parseSnapshotLine(line);
    if (snapshot !== null) snapshots.push(snapshot);
  }
  return snapshots;
}

export function latestSnapshotFromCode(code) {
  const snapshots = snapshotsFromFenceCode(code);
  return snapshots.length > 0 ? snapshots[snapshots.length - 1] : null;
}

export function parseToolFences(text) {
  if (typeof text !== "string" || text === "") return [];
  const snapshots = [];
  const pattern = new RegExp(FENCE_RE.source, "g");
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const snapshotsInFence = snapshotsFromFenceCode(match[2]);
    const lang = match[1];
    for (const snapshot of snapshotsInFence) {
      if (!snapshot.type) {
        if (lang === "dsh-acp-plan") snapshot.type = "plan";
        else if (lang === "dsh-acp-notice") snapshot.type = "notice";
        else if (lang === "dsh-acp-subagent") snapshot.type = "subagent";
        else if (lang === "dsh-acp-elicit") snapshot.type = "elicitation";
        else snapshot.type = "tool";
      }
      snapshots.push(snapshot);
    }
  }
  return snapshots;
}

function snapshotKey(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return "";
  if (snapshot.type === "plan" && typeof snapshot.planId === "string" && snapshot.planId.trim() !== "") {
    return "plan:" + snapshot.planId.trim();
  }
  if (snapshot.type === "subagent" && snapshot.id !== undefined && String(snapshot.id).trim() !== "") {
    return "subagent:" + String(snapshot.id).trim();
  }
  if (snapshot.type === "elicitation" && snapshot.id !== undefined && String(snapshot.id).trim() !== "") {
    return "elicitation:" + String(snapshot.id).trim();
  }
  if ((snapshot.type === "notice" || snapshot.type === "compaction") && snapshot.id !== undefined && String(snapshot.id).trim() !== "") {
    return "notice:" + String(snapshot.id).trim();
  }
  if (typeof snapshot.toolCallId === "string" && snapshot.toolCallId.trim() !== "") return snapshot.toolCallId.trim();
  if (snapshot.permission && snapshot.permission.id !== undefined) return `permission:${snapshot.permission.id}`;
  return "";
}

function isNewerSnapshot(next, prev) {
  if (prev === undefined || prev === null) return true;
  const nextSeq = Number.isFinite(next.seq) ? next.seq : 0;
  const prevSeq = Number.isFinite(prev.seq) ? prev.seq : 0;
  return nextSeq >= prevSeq;
}

export function latestToolsFromSnapshots(snapshots) {
  const map = new Map();
  let anon = 0;
  for (const snapshot of snapshots) {
    let key = snapshotKey(snapshot);
    if (key === "") {
      anon += 1;
      key = `__anon_${anon}`;
    }
    const prev = map.get(key);
    if (isNewerSnapshot(snapshot, prev)) map.set(key, snapshot);
  }
  return [...map.values()];
}

export function latestToolsFromText(text) {
  return latestToolsFromSnapshots(parseToolFences(text));
}

export function toolTitles(tools) {
  return tools.map((tool) => {
    const title = tool && typeof tool.title === "string" && tool.title.trim() !== "" ? tool.title.trim() : "工具";
    const label = statusLabel(tool && tool.status);
    return label !== "" ? `${title}（${label}）` : title;
  });
}
