/**
 * Map ACP tool calls, plans, subagents, and outcomes onto official DSH
 * tool names, JSON arguments, and `tool/result` payloads so official Web
 * and Mobile UIs render native tool cards, diffs, and todo checklists.
 */

import { tailText } from "./output-limit.js";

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

const BASH_NAMES = /^(?:bash|shell|sh|zsh|exec|execute|run_command|terminal|command|pwsh|powershell|run_terminal_cmd)$/i;
const READ_NAMES = /^(?:read|read_file|view_file|cat|open_file|get_file|view_file_outline|view_code_item)$/i;
const WRITE_NAMES = /^(?:write|write_file|write_to_file|create_file)$/i;
const EDIT_NAMES = /^(?:edit|edit_file|str_replace|str_replace_editor|replace_file_content|multi_replace_file_content|patch|apply_patch|modify_file|notebook_edit)$/i;
const GREP_NAMES = /^(?:grep|grep_search|ripgrep|rg|search_content|find_in_files|codebase_search)$/i;
const GLOB_NAMES = /^(?:glob|find_files|find_by_name|list_files|list_dir|ls)$/i;
const WEB_SEARCH_NAMES = /^(?:web_search|search_web|google_search|internet_search)$/i;
const WEB_FETCH_NAMES = /^(?:web_fetch|fetch_url|read_url|read_url_content|browse|http_get|fetch)$/i;
const TODO_NAMES = /^(?:todo_write|todowrite|update_plan|write_todos|plan)$/i;
const SUBAGENT_NAMES = /^(?:subagent|task|agent|delegate)$/i;

function isObject(value) {
  return value !== undefined && value !== null && typeof value === "object" && !Array.isArray(value);
}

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
  return /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(value.trim());
}

export function isTerminalStatus(status) {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function firstString(obj, keys) {
  if (!isObject(obj)) return "";
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
    if (Array.isArray(value)) {
      const joined = value.filter((item) => typeof item === "string" && item.trim() !== "").map((item) => item.trim()).join(" ");
      if (joined !== "") return joined;
    }
  }
  return "";
}

function firstPath(entry) {
  const fromInput = firstString(entry && entry.rawInput, ["file_path", "filePath", "filepath", "path", "target_file", "target", "file"]);
  if (fromInput !== "") return fromInput;
  const locations = entry && Array.isArray(entry.locations) ? entry.locations : [];
  for (const loc of locations) {
    if (isObject(loc) && typeof loc.path === "string" && loc.path.trim() !== "") {
      return loc.path.trim();
    }
  }
  return "";
}

function positiveInt(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : undefined;
}

/**
 * Whether an ACP tool entry has enough identity/arguments to emit its official
 * `tool-call` block instead of waiting for a richer follow-up update.
 */
export function isToolReady(entry) {
  if (!isObject(entry)) return false;
  if (isTerminalStatus(entry.status)) return true;
  if (!isGenericTitle(entry.title)) return true;
  if (isObject(entry.rawInput) && Object.keys(entry.rawInput).length > 0) return true;
  if (typeof entry.rawInput === "string" && entry.rawInput.trim() !== "") return true;
  if (Array.isArray(entry.locations) && entry.locations.length > 0) return true;
  return false;
}

function normalizeTodoStatus(status) {
  const raw = typeof status === "string" ? status.trim().toLowerCase() : "";
  if (raw === "completed" || raw === "done") return "completed";
  if (raw === "in_progress" || raw === "running" || raw === "active") return "in_progress";
  return "pending";
}

export function normalizeTodos(list) {
  const items = Array.isArray(list) ? list : [];
  const out = [];
  for (const item of items) {
    if (typeof item === "string" && item.trim() !== "") {
      out.push({ content: item.trim(), status: "pending" });
      continue;
    }
    if (!isObject(item)) continue;
    const content = firstString(item, ["content", "title", "text", "task", "description"]);
    if (content === "") continue;
    const entry = { content, status: normalizeTodoStatus(item.status) };
    if (typeof item.priority === "string" && item.priority.trim() !== "") entry.priority = item.priority.trim();
    out.push(entry);
  }
  return out;
}

function normalizeCandidate(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/-/g, "_").toLowerCase();
}

function detectOfficialName(entry) {
  const name = typeof entry.name === "string" ? entry.name.trim() : "";
  const title = typeof entry.title === "string" ? entry.title.trim() : "";
  const kind = typeof entry.kind === "string" ? entry.kind.trim().toLowerCase() : "";
  const input = isObject(entry.rawInput) ? entry.rawInput : undefined;
  const candidate = name || (looksLikeToolName(title) ? title : "");

  if (candidate !== "") {
    const normalized = normalizeCandidate(candidate);
    if (TODO_NAMES.test(normalized)) return "todo_write";
    if (BASH_NAMES.test(normalized)) return "bash";
    if (READ_NAMES.test(normalized)) return "read";
    if (WRITE_NAMES.test(normalized)) return "write";
    if (EDIT_NAMES.test(normalized)) return "edit";
    if (WEB_SEARCH_NAMES.test(normalized)) return "web_search";
    if (WEB_FETCH_NAMES.test(normalized)) return "web_fetch";
    if (GREP_NAMES.test(normalized)) return "grep";
    if (GLOB_NAMES.test(normalized)) return "glob";
    if (SUBAGENT_NAMES.test(normalized)) return "subagent";
  }

  if (kind === "execute") return "bash";
  if (kind === "read") return "read";
  if (kind === "edit" || kind === "delete" || kind === "move") return "edit";
  if (kind === "fetch") return "web_fetch";
  if (kind === "search") {
    if (input && (Array.isArray(input.queries) || (typeof input.query === "string" && !input.path && !input.pattern))) {
      return "web_search";
    }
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
      if (typeof input.new_string === "string") args.new_string = input.new_string;
      else if (typeof input.new_str === "string") args.new_string = input.new_str;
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
      const todos = normalizeTodos(input.todos || input.entries || (entry.plan && entry.plan.entries));
      return { todos };
    }
    case "subagent": {
      const description = firstString(input, ["description", "title"]) || title || entry.description || "Subagent";
      const prompt = firstString(input, ["prompt", "task"]) || entry.prompt || "";
      const args = { description };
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

/**
 * Map an ACP tool entry onto an official DSH `ToolCallBlock` payload.
 * @returns {{ id: string, name: string, arguments: string }}
 */
export function mapToolCall(entry) {
  const id = entry && entry.toolCallId !== undefined && entry.toolCallId !== null && String(entry.toolCallId).trim() !== ""
    ? String(entry.toolCallId).trim()
    : "acp-tool";
  const name = detectOfficialName(entry || {});
  const args = buildOfficialArgs(name, entry || {});
  return {
    id,
    name,
    arguments: JSON.stringify(args)
  };
}

/**
 * Extract official `dsh-client-ui-tool` diffs (`{ path, oldText, newText }[]`)
 * from ACP v1 or v2 tool call content items.
 */
export function extractOfficialDiffs(content) {
  const items = Array.isArray(content) ? content : [];
  const diffs = [];
  for (const item of items) {
    if (!isObject(item)) continue;
    if (item.type === "diff" && Array.isArray(item.changes) && item.changes.length > 0) {
      for (const change of item.changes) {
        if (!isObject(change)) continue;
        const path = typeof change.path === "string" ? change.path.trim() : "";
        const oldText = change.oldText !== undefined ? change.oldText : change.old_text;
        const newText = change.newText !== undefined ? change.newText : (change.new_text !== undefined ? change.new_text : change.text);
        if (path === "" && typeof newText !== "string") continue;
        diffs.push({
          path: path || "file",
          oldText: typeof oldText === "string" ? oldText : null,
          newText: typeof newText === "string" ? newText : ""
        });
      }
      continue;
    }
    const isDiff = item.type === "diff"
      || (typeof item.path === "string" && (item.oldText !== undefined || item.newText !== undefined || item.old_text !== undefined || item.new_text !== undefined));
    if (!isDiff) continue;
    const path = typeof item.path === "string" ? item.path.trim() : "";
    const oldText = item.oldText !== undefined ? item.oldText : item.old_text;
    const newText = item.newText !== undefined ? item.newText : item.new_text;
    if (typeof newText !== "string" && typeof oldText !== "string") continue;
    diffs.push({
      path: path || "file",
      oldText: typeof oldText === "string" ? oldText : null,
      newText: typeof newText === "string" ? newText : ""
    });
  }
  return diffs;
}

export function extractOutputText(entry) {
  if (!isObject(entry)) return "";
  if (typeof entry.rawOutput === "string" && entry.rawOutput.trim() !== "") {
    return tailText(entry.rawOutput);
  }
  if (isObject(entry.rawOutput)) {
    const direct = firstString(entry.rawOutput, ["output", "stdout", "text", "result", "message"]);
    if (direct !== "") return tailText(direct);
  }
  const content = Array.isArray(entry.content) ? entry.content : [];
  const parts = [];
  for (const item of content) {
    if (!isObject(item) || item.type === "diff") continue;
    if (typeof item.text === "string") parts.push(item.text);
    else if (isObject(item.content) && typeof item.content.text === "string") {
      parts.push(item.content.text);
    }
  }
  const joined = parts.join("\n");
  return joined === "" ? "" : tailText(joined);
}

/**
 * Map a settled ACP tool entry onto an official DSH `tool/result` outcome.
 */
export function mapToolResult(entry, mappedCall) {
  const status = entry && typeof entry.status === "string" ? entry.status.trim() : "";
  const cancelled = status === "cancelled";
  const failed = status === "failed";
  const isError = cancelled || failed;

  const diffs = extractOfficialDiffs(entry && entry.content);
  let text = extractOutputText(entry);

  if (text === "" && entry && entry.subagentSummary) {
    text = tailText(String(entry.subagentSummary));
  }
  if (text === "" && mappedCall && mappedCall.name === "todo_write") {
    text = "Updated todo list";
  }
  if (text === "" && diffs.length > 0) {
    text = diffs.map((d) => `Updated ${d.path}`).join("\n");
  }
  if (text === "" && cancelled) {
    text = "Cancelled";
  }
  if (text === "" && failed) {
    text = (entry && typeof entry.error === "string" && entry.error.trim() !== "")
      ? entry.error.trim()
      : "Tool execution failed";
  }

  const result = {
    content: [{ type: "text", text }],
    isError
  };

  if (cancelled) {
    result.error = {
      message: text || "cancelled",
      info: { name: "AbortError", code: "interrupted" }
    };
  } else if (failed) {
    result.error = {
      message: text || "tool failed",
      info: { name: "ToolError", code: "TOOL_FAILED" }
    };
  }

  const meta = {};
  const path = (diffs[0] && diffs[0].path) || firstPath(entry);
  if (path !== "" && (path.startsWith("/") || /^[A-Za-z]:[/\\]/.test(path))) {
    meta.path = path;
  }
  if (diffs.length > 0) {
    meta.diffs = diffs;
  }
  if (Object.keys(meta).length > 0) {
    result.meta = meta;
  }

  return result;
}
