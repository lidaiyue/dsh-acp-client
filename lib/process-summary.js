/**
 * Parse durable `[工具]` transcript lines and fold them into an
 * OpenIDEA-style process summary. This module is the source of truth;
 * lib/client.js carries a copy of the helpers between the
 * `process-summary:begin` / `process-summary:end` markers.
 */

export const TOOL_STATUS_LABELS = ["等待中", "进行中", "已完成", "失败", "已取消"];

export const LIVE_STATUSES = new Set(["等待中", "进行中"]);

const STATUS_ALT = TOOL_STATUS_LABELS.join("|");

export const TOOL_LINE_RE = new RegExp(
  `^\\[工具\\][ \\t]*(.*?)(?:（(${STATUS_ALT})）)?[ \\t]*$`
);

const MIDDLE_DOT = " · ";

function isBlank(value) {
  return typeof value !== "string" || value.trim() === "";
}

function normalizeName(title) {
  const raw = String(title ?? "");
  const cut = raw.split("：")[0].split(":")[0].trim();
  return cut.toLowerCase().replace(/[_\-\s]+/g, "");
}

/**
 * Classify a tool title into a summary kind.
 * `search` and `fetch` both count as web pages in the done summary.
 * @param {string} title
 * @returns {"search" | "fetch" | "read" | "edit" | "shell" | "other"}
 */
export function classifyToolKind(title) {
  const raw = String(title ?? "");
  const key = normalizeName(raw);
  if (
    /webfetch|webbrowse|webbrowser|openurl|httpget/.test(key)
    || /web\s*fetch/i.test(raw)
    || key === "fetch"
  ) {
    return "fetch";
  }
  if (
    /websearch|googlesearch/.test(key)
    || /web\s*search/i.test(raw)
    || key === "search"
    || /^search/.test(key)
    || key.endsWith("search")
  ) {
    return "search";
  }
  if (
    /^(read|readfile|readfiles|readimage|view)$/.test(key)
    || /^read\b/i.test(String(title ?? "").trim())
  ) {
    return "read";
  }
  if (
    /^(write|edit|strreplace|applypatch|createfile|writefile|editfile|applyedit|deletefile)$/.test(key)
    || /^(write|edit)\b/i.test(String(title ?? "").trim())
  ) {
    return "edit";
  }
  if (
    /^(shell|bash|zsh|sh|execute|exec|command|cmd|terminal|runcommand|run)$/.test(key)
    || /^(shell|bash|execute)\b/i.test(String(title ?? "").trim())
  ) {
    return "shell";
  }
  return "other";
}

/**
 * Parse one transcript line into a tool entry, or null.
 * @param {string} line
 * @returns {{ title: string, status: string, raw: string } | null}
 */
export function matchToolLine(line) {
  const trimmed = String(line ?? "").trim();
  if (trimmed === "") return null;
  const match = TOOL_LINE_RE.exec(trimmed);
  if (!match) return null;
  return {
    title: (match[1] || "").trim(),
    status: match[2] || "",
    raw: trimmed
  };
}

function isBlankLine(line) {
  return String(line ?? "").trim() === "";
}

function stripEdgeBlankLines(lines) {
  let start = 0;
  let end = lines.length;
  while (start < end && isBlankLine(lines[start])) start += 1;
  while (end > start && isBlankLine(lines[end - 1])) end -= 1;
  return lines.slice(start, end);
}

/**
 * Split a message (or a DOM text block) into tool entries and leftover prose.
 * @param {string} text
 * @returns {{ tools: Array<{ title: string, status: string, raw: string }>, prose: string }}
 */
export function parseToolLines(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const tools = [];
  const prose = [];
  for (const line of lines) {
    const match = matchToolLine(line);
    if (match) tools.push(match);
    else prose.push(line);
  }
  return { tools, prose: stripEdgeBlankLines(prose).join("\n") };
}

/**
 * True when the text is only tool lines (and optional blank lines).
 * @param {string} text
 */
export function isPureToolText(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  let count = 0;
  for (const line of lines) {
    if (isBlankLine(line)) continue;
    if (!matchToolLine(line)) return false;
    count += 1;
  }
  return count > 0;
}

export function isLiveStatus(status) {
  return LIVE_STATUSES.has(String(status ?? "").trim());
}

export function toolsAreLive(tools) {
  if (!Array.isArray(tools)) return false;
  return tools.some((tool) => isLiveStatus(tool && tool.status));
}

function plural(n, one, many) {
  return n === 1 ? one : many;
}

function liveLabel(kind, lang) {
  const en = lang === "en";
  switch (kind) {
    case "search":
      return en ? "Searching the web" : "正在搜索网页";
    case "fetch":
      return en ? "Visiting web pages" : "正在访问网页";
    case "read":
      return en ? "Reading files" : "正在读取文件";
    case "edit":
      return en ? "Editing files" : "正在编辑文件";
    case "shell":
      return en ? "Running commands" : "正在运行命令";
    default:
      return en ? "Calling tools" : "正在调用工具";
  }
}

function donePhrase(kind, count, lang) {
  const n = count;
  if (lang === "en") {
    switch (kind) {
      case "web":
        return `Retrieved ${n} web ${plural(n, "page", "pages")}`;
      case "read":
        return `Read ${n} ${plural(n, "file", "files")}`;
      case "edit":
        return `Edited ${n} ${plural(n, "file", "files")}`;
      case "shell":
        return `Ran ${n} ${plural(n, "command", "commands")}`;
      default:
        return `Called ${n} ${plural(n, "tool", "tools")}`;
    }
  }
  switch (kind) {
    case "web":
      return `获取了 ${n} 个网页`;
    case "read":
      return `读取了 ${n} 个文件`;
    case "edit":
      return `编辑了 ${n} 个文件`;
    case "shell":
      return `执行了 ${n} 条命令`;
    default:
      return `调用了 ${n} 个工具`;
  }
}

function countKinds(tools) {
  const counts = { search: 0, fetch: 0, read: 0, edit: 0, shell: 0, other: 0 };
  for (const tool of tools) {
    const kind = classifyToolKind(tool && tool.title);
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  return counts;
}

/**
 * Format a duration only from a known-good number of seconds.
 * Never invent a value; callers must omit this when timing is unreliable.
 * @param {unknown} seconds
 * @returns {string}
 */
export function formatDuration(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "";
  const rounded = Math.round(seconds);
  return `${rounded}s`;
}

/**
 * Build the collapsed process-summary title.
 * @param {Array<{ title?: string, status?: string }>} tools
 * @param {"zh" | "en"} [lang]
 * @param {{ durationSeconds?: number, durationText?: string }} [options]
 * @returns {string}
 */
export function summarizeTools(tools, lang = "zh", options = {}) {
  const list = Array.isArray(tools) ? tools : [];
  if (list.length === 0) return "";
  const locale = lang === "en" ? "en" : "zh";
  const counts = countKinds(list);
  const web = counts.search + counts.fetch;
  let title;
  if (toolsAreLive(list)) {
    const parts = [];
    if (counts.search > 0) parts.push(liveLabel("search", locale));
    if (counts.fetch > 0) parts.push(liveLabel("fetch", locale));
    if (counts.read > 0) parts.push(liveLabel("read", locale));
    if (counts.edit > 0) parts.push(liveLabel("edit", locale));
    if (counts.shell > 0) parts.push(liveLabel("shell", locale));
    if (counts.other > 0) parts.push(liveLabel("other", locale));
    if (parts.length === 0) parts.push(liveLabel("other", locale));
    title = parts.join(MIDDLE_DOT);
  } else {
    const parts = [];
    if (web > 0) parts.push(donePhrase("web", web, locale));
    if (counts.read > 0) parts.push(donePhrase("read", counts.read, locale));
    if (counts.edit > 0) parts.push(donePhrase("edit", counts.edit, locale));
    if (counts.shell > 0) parts.push(donePhrase("shell", counts.shell, locale));
    if (counts.other > 0) parts.push(donePhrase("other", counts.other, locale));
    if (parts.length === 0) parts.push(donePhrase("other", list.length, locale));
    title = parts.join(MIDDLE_DOT);
  }
  const duration = !isBlank(options && options.durationText)
    ? String(options.durationText).trim()
    : formatDuration(options && options.durationSeconds);
  if (duration !== "") title = `${title} ${duration}`;
  return title;
}

/**
 * One expanded-row label, without the `[工具]` prefix.
 * @param {{ title?: string, status?: string }} tool
 * @returns {string}
 */
export function formatToolRow(tool) {
  const title = tool && !isBlank(tool.title) ? String(tool.title).trim() : "";
  const status = tool && !isBlank(tool.status) ? String(tool.status).trim() : "";
  if (title !== "" && status !== "") return `${title}（${status}）`;
  if (title !== "") return title;
  if (status !== "") return `（${status}）`;
  return "";
}
