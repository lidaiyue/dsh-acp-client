/**
 * Map normalized ACP tool calls and outcomes onto official DSH tool cards,
 * diffs, todo checklists, and subagent references.
 */

import { isBlank, isObject, tailText, trimmed } from "../util.js";

const GENERIC_TITLES = new Set([
  "工具", "tool", "tools", "read", "write", "edit", "bash", "grep", "glob",
  "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"
]);

const BASH_NAMES = /^(?:bash|shell|sh|zsh|exec|execute|run_command|terminal|command|pwsh|powershell|run_terminal_cmd)$/i;
const READ_NAMES = /^(?:read|read_file|view_file|cat|open_file|get_file|view_file_outline|view_code_item)$/i;
const WRITE_NAMES = /^(?:write|write_file|write_to_file|create_file)$/i;
const EDIT_NAMES = /^(?:edit|edit_file|search_replace|str_replace|str_replace_editor|replace_file_content|multi_replace_file_content|patch|apply_patch|modify_file|notebook_edit)$/i;
const GREP_NAMES = /^(?:grep|grep_search|ripgrep|rg|search_content|find_in_files|codebase_search)$/i;
const GLOB_NAMES = /^(?:glob|find_files|find_by_name|list_files|list_dir|ls)$/i;
const WEB_SEARCH_NAMES = /^(?:web_search|search_web|google_search|internet_search)$/i;
const WEB_FETCH_NAMES = /^(?:web_fetch|fetch_url|read_url|read_url_content|browse|http_get|fetch)$/i;
const TODO_NAMES = /^(?:todo_write|todowrite|update_plan|update_steps|write_todos|plan)$/i;
const INCREMENTAL_TODO_CREATE_NAMES = /^(?:task_?create|create_?task)$/i;
const INCREMENTAL_TODO_UPDATE_NAMES = /^(?:task_?update|update_?task)$/i;
const INCREMENTAL_TODO_DELETE_NAMES = /^(?:task_?delete|delete_?task)$/i;
const SUBAGENT_NAMES = /^(?:subagent|invoke_subagent|spawn_subagent|run_subagent|call_subagent|create_subagent|dispatch_subagent|task|agent|delegate|agent_task)$/i;

const WEAK_SUBAGENT_LABELS = new Set([
  "agent", "task", "subagent", "delegate", "sub-agent", "sub_agent", "子智能体",
  "invoke_subagent", "spawn_subagent", "run_subagent", "call_subagent",
  "create_subagent", "dispatch_subagent", "agent_task"
]);
const WEAK_SUBAGENT_LABEL_RE = /^(?:run\s+)?(?:invoke[_-]?|spawn[_-]?|run[_-]?|call[_-]?|create[_-]?|dispatch[_-]?)?(?:sub[_-]?agent|agent(?:[_-]?task)?|task|delegate)$/i;

export function isGenericTitle(value) {
  if (isBlank(value)) return true;
  const t = value.trim();
  return t === "工具" || GENERIC_TITLES.has(t.toLowerCase());
}

export function isWeakSubagentLabel(value) {
  if (isBlank(value)) return true;
  const t = value.trim();
  return WEAK_SUBAGENT_LABELS.has(t.toLowerCase()) || WEAK_SUBAGENT_LABEL_RE.test(t);
}

const MAX_DIFF_TEXT_CHARS = 256 * 1024;
const RAW_HEAD_MATCH_CHARS = 4096;

function capDiffText(value, max = MAX_DIFF_TEXT_CHARS) {
  if (typeof value !== "string" || value.length <= max) return value;
  let end = max;
  const code = value.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${value.slice(0, end)}\n…[truncated]`;
}

function extractRawOutputHead(entry, maxChars = RAW_HEAD_MATCH_CHARS) {
  if (!isObject(entry)) return "";
  if (typeof entry.rawOutput === "string" && entry.rawOutput.trim() !== "") return entry.rawOutput.slice(0, maxChars);
  if (isObject(entry.rawOutput)) {
    const direct = firstString(entry.rawOutput, ["output", "Output", "stdout", "text", "result", "Result", "message", "Message"]);
    if (direct !== "") return direct.slice(0, maxChars);
  }
  const content = Array.isArray(entry.content) ? entry.content : [];
  const parts = [];
  let total = 0;
  for (const item of content) {
    if (!isObject(item) || item.type === "diff" || item.type === "session") continue;
    let part = "";
    if (typeof item.text === "string") part = item.text;
    else if (item.type === "terminal" && typeof item.output === "string" && item.output !== "") part = item.output;
    else if (isObject(item.content) && typeof item.content.text === "string") part = item.content.text;
    if (part !== "") {
      parts.push(part);
      total += part.length;
      if (total >= maxChars) break;
    }
  }
  return parts.join("\n").slice(0, maxChars);
}

function firstUsefulLine(text, max = 80) {
  if (typeof text !== "string") return "";
  const line = text.trim().split(/\r?\n/, 1)[0].trim();
  if (line === "") return "";
  if (line.length <= max) return line;
  let end = Math.max(1, max - 1);
  if (end < line.length) {
    const code = line.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end = Math.max(1, end - 1);
  }
  return line.slice(0, end).trimEnd() + "…";
}

export function looksLikeToolName(value) {
  return !isBlank(value) && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(value.trim());
}

export function isTerminalStatus(status) {
  return status === "completed" || status === "failed" || status === "cancelled" || status === "rejected";
}

function firstString(obj, keys) {
  if (!isObject(obj)) return "";
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim() !== "") return val.trim();
    if (Array.isArray(val)) {
      const joined = val.filter((x) => typeof x === "string" && x.trim() !== "").map((x) => x.trim()).join(" ");
      if (joined !== "") return joined;
    }
  }
  return "";
}

function firstPath(entry) {
  const fromInput = firstString(entry && entry.rawInput, ["file_path", "filePath", "filepath", "path", "target_file", "target", "file"]);
  if (fromInput !== "") return fromInput;
  const locs = entry && Array.isArray(entry.locations) ? entry.locations : [];
  for (const loc of locs) {
    if (isObject(loc) && trimmed(loc.path) !== "") return trimmed(loc.path);
  }
  return "";
}

function positiveInt(v) {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : undefined;
}

function normalizeTodoStatus(status) {
  const raw = trimmed(status).toLowerCase();
  if (raw === "completed" || raw === "done" || raw === "complete" || raw === "finished") return "completed";
  if (raw === "in_progress" || raw === "in-progress" || raw === "inprogress" || raw === "running" || raw === "active" || raw === "working" || raw === "started") {
    return "in_progress";
  }
  return "pending";
}

export function normalizeTodos(list) {
  const items = Array.isArray(list) ? list : [];
  const out = [];
  const indexByContent = new Map();
  for (const item of items) {
    let content = "";
    let status = "pending";
    if (typeof item === "string" && item.trim() !== "") {
      content = item.trim();
    } else if (isObject(item)) {
      content = firstString(item, ["content", "title", "text", "task", "description"]);
      status = normalizeTodoStatus(item.status);
    }
    if (content === "") continue;
    const existingIdx = indexByContent.get(content);
    if (existingIdx !== undefined) {
      out[existingIdx] = { content, status };
    } else {
      indexByContent.set(content, out.length);
      out.push({ content, status });
    }
  }
  return out;
}

export function extractTodosFromCall(entry, mappedCall) {
  const input = isObject(entry && entry.rawInput) ? entry.rawInput : undefined;
  const rawList = (input && (input.todos || input.steps || input.entries))
    || (entry && isObject(entry.plan) && entry.plan.entries);
  if (Array.isArray(rawList)) return normalizeTodos(rawList);
  if (mappedCall && typeof mappedCall.arguments === "string") {
    try {
      const parsed = JSON.parse(mappedCall.arguments);
      if (isObject(parsed) && Array.isArray(parsed.todos)) return normalizeTodos(parsed.todos);
    } catch {}
  }
  return undefined;
}

function formatTodoSummary(todos) {
  const list = Array.isArray(todos) ? todos : [];
  let pending = 0;
  let inProgress = 0;
  let completed = 0;
  for (const item of list) {
    if (item && item.status === "completed") completed += 1;
    else if (item && item.status === "in_progress") inProgress += 1;
    else pending += 1;
  }
  return `Updated todo list: ${pending} pending, ${inProgress} in progress, ${completed} completed.`;
}

function incrementalTodoKind(entry) {
  if (!isObject(entry)) return "";
  const name = trimmed(entry.name);
  const title = trimmed(entry.title);
  const candidate = name || (looksLikeToolName(title) ? title : "");
  if (candidate === "") return "";
  const n = normalizeCandidate(candidate);
  if (INCREMENTAL_TODO_CREATE_NAMES.test(n)) return "create";
  if (INCREMENTAL_TODO_UPDATE_NAMES.test(n)) return "update";
  if (INCREMENTAL_TODO_DELETE_NAMES.test(n)) return "delete";
  return "";
}

export function isIncrementalTodoTool(entry) {
  return incrementalTodoKind(entry) !== "";
}

export function createTaskBoard() {
  return { items: new Map(), nextId: 1 };
}

function firstTaskId(obj, keys) {
  if (!isObject(obj)) return "";
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim() !== "") return val.trim();
    if (typeof val === "number" && Number.isFinite(val)) return String(val);
  }
  return "";
}

export function applyIncrementalTodo(board, entry) {
  const kind = incrementalTodoKind(entry);
  if (!board || !board.items || kind === "") return [];
  const input = isObject(entry && entry.rawInput) ? entry.rawInput : {};
  const outText = extractRawOutputHead(entry);

  if (kind === "create") {
    const outIdMatch = outText.match(/Task\s*#([A-Za-z0-9_-]+)/i);
    const id = firstTaskId(input, ["taskId", "task_id", "id"])
      || (outIdMatch ? outIdMatch[1] : "")
      || String(board.nextId);
    const num = Number(id);
    if (Number.isInteger(num) && num >= board.nextId) board.nextId = num + 1;
    else board.nextId += 1;
    const outSubjectMatch = outText.match(/Task\s*#[A-Za-z0-9_-]+\s+created(?:\s+successfully)?:\s*(.+)/i);
    const content = firstString(input, ["subject", "content", "title", "activeForm", "description"])
      || (outSubjectMatch ? outSubjectMatch[1].trim() : "");
    const status = trimmed(input.status) !== "" ? normalizeTodoStatus(input.status) : "pending";
    if (content !== "") board.items.set(id, { id, content, status });
  } else if (kind === "update") {
    const outIdMatch = outText.match(/(?:Updated\s+)?task\s*#([A-Za-z0-9_-]+)/i);
    const id = firstTaskId(input, ["taskId", "task_id", "id"]) || (outIdMatch ? outIdMatch[1] : "");
    const rawStatus = trimmed(input.status).toLowerCase();
    if (rawStatus === "deleted" || rawStatus === "removed" || rawStatus === "delete") {
      if (id !== "") board.items.delete(id);
    } else if (id !== "") {
      const existing = board.items.get(id);
      const content = firstString(input, ["subject", "content", "title", "activeForm"])
        || (existing && existing.content)
        || firstString(input, ["description"]);
      const status = rawStatus !== ""
        ? normalizeTodoStatus(rawStatus)
        : ((existing && existing.status) || "pending");
      if (content !== "") board.items.set(id, { id, content, status });
    }
  } else if (kind === "delete") {
    const outIdMatch = outText.match(/task\s*#([A-Za-z0-9_-]+)/i);
    const id = firstTaskId(input, ["taskId", "task_id", "id"]) || (outIdMatch ? outIdMatch[1] : "");
    if (id !== "") board.items.delete(id);
  }

  return normalizeTodos([...board.items.values()]);
}

function normalizeCandidate(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/-/g, "_").toLowerCase();
}

export function detectOfficialName(entry) {
  const name = trimmed(entry && entry.name);
  const title = trimmed(entry && entry.title);
  const kind = trimmed(entry && entry.kind).toLowerCase();
  const input = isObject(entry && entry.rawInput) ? entry.rawInput : undefined;
  const candidate = name || (looksLikeToolName(title) ? title : "");

  if (candidate !== "") {
    const n = normalizeCandidate(candidate);
    if (TODO_NAMES.test(n)) return "todo_write";
    if (BASH_NAMES.test(n)) return "bash";
    if (READ_NAMES.test(n)) return "read";
    if (WRITE_NAMES.test(n)) return "write";
    if (EDIT_NAMES.test(n)) return "edit";
    if (WEB_SEARCH_NAMES.test(n)) return "web_search";
    if (WEB_FETCH_NAMES.test(n)) return "web_fetch";
    if (GREP_NAMES.test(n)) return "grep";
    if (GLOB_NAMES.test(n)) return "glob";
    if (SUBAGENT_NAMES.test(n)) return "subagent";
  }

  if (kind === "execute") return "bash";
  if (kind === "read") return "read";
  if (kind === "edit" || kind === "delete" || kind === "move") return "edit";
  if (kind === "fetch") return "web_fetch";
  if (kind === "search") {
    if (input && (Array.isArray(input.queries) || (typeof input.query === "string" && !input.path && !input.pattern))) return "web_search";
    if (input && typeof input.glob === "string" && !input.pattern) return "glob";
    return "grep";
  }
  if (input) {
    if (typeof input.command === "string" || typeof input.cmd === "string") return "bash";
    if (typeof input.url === "string" || typeof input.uri === "string") return "web_fetch";
    if (Array.isArray(input.todos)) return "todo_write";
  }
  if (candidate !== "") return candidate;
  if (kind !== "" && kind !== "other") return kind;
  return "tool";
}

export function isOfficialSubagentTool(entry) {
  if (!isObject(entry)) return false;
  if (Array.isArray(entry.linkedSessionIds) && entry.linkedSessionIds.length > 0) return true;
  return detectOfficialName(entry) === "subagent";
}

export function subagentPrompt(entry) {
  if (!isObject(entry)) return "";
  const input = isObject(entry.rawInput) ? entry.rawInput : {};
  return firstString(input, [
    "prompt", "Prompt",
    "task", "Task",
    "instruction", "Instruction",
    "goal", "Goal",
    "query", "Query"
  ]) || trimmed(entry.prompt);
}

export function subagentDescription(entry) {
  if (!isObject(entry)) return "";
  const input = isObject(entry.rawInput) ? entry.rawInput : {};
  const fromInput = firstString(input, [
    "description", "Description",
    "role", "Role",
    "title", "Title",
    "label", "Label"
  ]);
  if (fromInput !== "" && !isWeakSubagentLabel(fromInput)) return firstUsefulLine(fromInput);
  if (trimmed(entry.description) !== "" && !isWeakSubagentLabel(entry.description)) return firstUsefulLine(entry.description);
  const title = !isGenericTitle(entry.title) && !isWeakSubagentLabel(entry.title) ? entry.title.trim() : "";
  if (title !== "") return firstUsefulLine(title);
  return firstUsefulLine(subagentPrompt(entry));
}

export function subagentActivationName(entry, fallback = "agent") {
  if (!isObject(entry)) return fallback;
  if (trimmed(entry.activationName) !== "") return trimmed(entry.activationName);
  const input = isObject(entry.rawInput) ? entry.rawInput : {};
  const named = firstString(input, ["name", "Name", "agent", "agent_name", "subagent_name", "subagentName"]);
  if (named !== "" && /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(named) && !isWeakSubagentLabel(named)) return named;
  return fallback;
}

export function isWeakSubagentEntry(entry) {
  if (!isOfficialSubagentTool(entry)) return false;
  if (isTerminalStatus(entry.status)) return false;
  return subagentDescription(entry) === "";
}

function buildOfficialArgs(toolName, entry) {
  const input = isObject(entry.rawInput) ? entry.rawInput : {};
  const rawString = typeof entry.rawInput === "string" ? entry.rawInput.trim() : "";
  const title = !isGenericTitle(entry.title) ? entry.title.trim() : "";
  const path = firstPath(entry);

  switch (toolName) {
    case "bash": {
      const command = firstString(input, ["command", "cmd", "script", "input"]) || rawString || title || "command";
      const description = firstString(input, ["description"]) || title || command;
      const args = { command, description };
      const workdir = firstString(input, ["workdir", "cwd", "directory"]);
      if (workdir !== "") args.workdir = workdir;
      return args;
    }
    case "read": {
      const filePath = path || rawString || title;
      const args = {};
      if (filePath !== "") args.file_path = filePath;
      const offset = positiveInt(input.offset ?? input.start_line ?? input.startLine);
      const limit = positiveInt(input.limit ?? input.line_count);
      if (offset !== undefined) args.offset = offset;
      if (limit !== undefined) args.limit = limit;
      return Object.keys(args).length > 0 ? args : (title ? { description: title } : {});
    }
    case "write": {
      const filePath = path || rawString || title;
      const args = {};
      if (filePath !== "") args.file_path = filePath;
      if (typeof input.content === "string") args.content = input.content;
      else if (typeof input.file_text === "string") args.content = input.file_text;
      return Object.keys(args).length > 0 ? args : (title ? { description: title } : {});
    }
    case "edit": {
      const filePath = path || rawString || title;
      const args = {};
      if (filePath !== "") args.file_path = filePath;
      if (typeof input.old_string === "string") args.old_string = input.old_string;
      else if (typeof input.old_str === "string") args.old_string = input.old_str;
      else if (typeof input.old_text === "string") args.old_string = input.old_text;
      else if (typeof input.search === "string") args.old_string = input.search;
      if (typeof input.new_string === "string") args.new_string = input.new_string;
      else if (typeof input.new_str === "string") args.new_string = input.new_str;
      else if (typeof input.new_text === "string") args.new_string = input.new_text;
      else if (typeof input.replace === "string") args.new_string = input.replace;
      if (typeof input.replace_all === "boolean") args.replace_all = input.replace_all;
      if (Object.keys(args).length === 0 && Object.keys(input).length > 0) return input;
      return Object.keys(args).length > 0 ? args : (title ? { description: title } : {});
    }
    case "grep": {
      const pattern = firstString(input, ["pattern", "query", "regex", "q", "search", "keyword"]) || rawString || title;
      const args = {};
      if (pattern !== "") args.pattern = pattern;
      if (path !== "") args.path = path;
      const include = firstString(input, ["include", "glob"]);
      if (include !== "") args.include = include;
      return args;
    }
    case "glob": {
      const pattern = firstString(input, ["pattern", "glob", "query"]) || rawString || path || title || "*";
      const args = { pattern };
      if (path !== "" && path !== pattern) args.path = path;
      return args;
    }
    case "web_search": {
      const queries = Array.isArray(input.queries)
        ? input.queries.filter((q) => typeof q === "string" && q.trim() !== "").map((q) => q.trim())
        : [];
      if (queries.length === 0) {
        const single = firstString(input, ["query", "q", "search", "keyword"]) || rawString || title;
        if (single !== "") queries.push(single);
      }
      return queries.length > 0 ? { queries } : (title ? { query: title } : {});
    }
    case "web_fetch": {
      const url = firstString(input, ["url", "uri"]) || rawString || title;
      return url !== "" ? { url } : {};
    }
    case "todo_write": {
      const rawList = input.todos || input.steps || input.entries || (entry.plan && entry.plan.entries);
      if (Array.isArray(rawList)) return { todos: normalizeTodos(rawList) };
      if (Object.keys(input).length > 0) return input;
      return {};
    }
    case "subagent": {
      const name = subagentActivationName(entry, "");
      const cleanTitle = !isWeakSubagentLabel(title) ? title : "";
      const description = subagentDescription(entry) || name || cleanTitle || "Subagent";
      const prompt = subagentPrompt(entry);
      const args = { description };
      if (name !== "") args.name = name;
      if (prompt !== "") args.prompt = prompt;
      return args;
    }
    default: {
      if (Object.keys(input).length > 0) {
        return title && input.description === undefined ? { description: title, ...input } : input;
      }
      if (rawString !== "") return { input: rawString };
      if (path !== "") return { path };
      if (title !== "") return { description: title };
      return {};
    }
  }
}

export function mapToolCall(entry) {
  const id = entry && entry.toolCallId !== undefined && entry.toolCallId !== null && String(entry.toolCallId).trim() !== ""
    ? String(entry.toolCallId).trim()
    : "acp-tool";
  const name = isOfficialSubagentTool(entry) ? "subagent" : detectOfficialName(entry || {});
  const args = buildOfficialArgs(name, entry || {});
  let serialized = "{}";
  try {
    serialized = JSON.stringify(args);
  } catch {
    serialized = "{}";
  }
  return { id, name, arguments: serialized };
}

function extractOfficialDiffs(content) {
  const items = Array.isArray(content) ? content : [];
  const diffs = [];
  for (const item of items) {
    if (!isObject(item)) continue;
    if (item.type === "diff" && Array.isArray(item.changes) && item.changes.length > 0) {
      for (const ch of item.changes) {
        if (!isObject(ch)) continue;
        const path = trimmed(ch.path);
        const oldText = ch.oldText !== undefined ? ch.oldText : ch.old_text;
        const newText = ch.newText !== undefined ? ch.newText : (ch.new_text !== undefined ? ch.new_text : ch.text);
        if (path === "" && typeof newText !== "string") continue;
        diffs.push({
          path: path || "file",
          oldText: typeof oldText === "string" ? capDiffText(oldText) : null,
          newText: typeof newText === "string" ? capDiffText(newText) : ""
        });
      }
      continue;
    }
    const isDiff = item.type === "diff"
      || (typeof item.path === "string" && (item.oldText !== undefined || item.newText !== undefined || item.old_text !== undefined || item.new_text !== undefined));
    if (!isDiff) continue;
    const path = trimmed(item.path);
    const oldText = item.oldText !== undefined ? item.oldText : item.old_text;
    const newText = item.newText !== undefined ? item.newText : item.new_text;
    if (typeof newText !== "string" && typeof oldText !== "string") continue;
    diffs.push({
      path: path || "file",
      oldText: typeof oldText === "string" ? capDiffText(oldText) : null,
      newText: typeof newText === "string" ? capDiffText(newText) : ""
    });
  }
  return diffs;
}

export function extractOutputText(entry) {
  if (!isObject(entry)) return "";
  if (typeof entry.rawOutput === "string" && entry.rawOutput.trim() !== "") return tailText(entry.rawOutput);
  if (isObject(entry.rawOutput)) {
    const direct = firstString(entry.rawOutput, ["output", "Output", "stdout", "text", "result", "Result", "message", "Message"]);
    if (direct !== "") return tailText(direct);
  }
  const content = Array.isArray(entry.content) ? entry.content : [];
  const parts = [];
  for (const item of content) {
    if (!isObject(item) || item.type === "diff" || item.type === "session") continue;
    if (typeof item.text === "string") parts.push(item.text);
    else if (item.type === "terminal" && typeof item.output === "string" && item.output !== "") parts.push(item.output);
    else if (isObject(item.content) && typeof item.content.text === "string") parts.push(item.content.text);
  }
  const joined = parts.join("\n");
  return joined === "" ? "" : tailText(joined);
}

export function mapToolResult(entry, mappedCall) {
  const status = trimmed(entry && entry.status);
  const cancelled = status === "cancelled";
  const rejected = status === "rejected";
  const failed = status === "failed";
  const isError = cancelled || rejected || failed;

  const diffs = extractOfficialDiffs(entry && entry.content);
  let text = extractOutputText(entry);
  if (text === "" && !isError && mappedCall && mappedCall.name === "todo_write") {
    const todos = extractTodosFromCall(entry, mappedCall);
    text = todos !== undefined ? formatTodoSummary(todos) : "Updated todo list";
  }
  if (text === "" && diffs.length > 0) text = diffs.map((d) => `Updated ${d.path}`).join("\n");
  if (text === "" && cancelled) text = "Cancelled";
  if (text === "" && rejected) text = trimmed(entry && entry.error) || "Tool execution rejected";
  if (text === "" && failed) text = trimmed(entry && entry.error) || "Tool execution failed";

  const result = { content: [{ type: "text", text }], isError };

  if (cancelled) {
    result.error = { message: text || "cancelled", info: { name: "AbortError", code: "interrupted" } };
  } else if (rejected) {
    result.error = { message: text || "tool rejected", info: { name: "ToolError", code: "TOOL_REJECTED" } };
  } else if (failed) {
    result.error = { message: text || "tool failed", info: { name: "ToolError", code: "TOOL_FAILED" } };
  }

  const meta = {};
  const path = (diffs[0] && diffs[0].path) || firstPath(entry);
  if (path !== "" && (path.startsWith("/") || /^[A-Za-z]:[/\\]/.test(path))) meta.path = path;
  if (diffs.length > 0) meta.diffs = diffs;

  // Link subagent tool card to its mirrored DSH child session (read-only subagentchat).
  // DSH 0.3 `subagentDetails()` requires `meta.kind === "activation"` with `name` or `subagentId`.
  const subagentId = trimmed(entry && entry.subagentId);
  const activationName = trimmed(entry && entry.activationName);
  if (subagentId !== "") {
    meta.kind = "activation";
    meta.subagentId = subagentId;
    if (activationName !== "") meta.name = activationName;
  } else if (mappedCall && mappedCall.name === "subagent" && activationName !== "") {
    meta.kind = "activation";
    meta.name = activationName;
  }

  if (Object.keys(meta).length > 0) result.meta = meta;
  return result;
}
