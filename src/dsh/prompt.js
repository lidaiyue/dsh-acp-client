/**
 * Prompt extraction, image attachment loading, upstream failure notice parsing, and title generation.
 */

import { textOf, trimmed } from "../util.js";

const IMAGE_MEDIA_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
export const MAX_IMAGE_PAYLOAD_BYTES = 12 * 1024 * 1024;
export const MAX_NOTICE_CHARS = 600;
export const NO_WORKSPACE_MESSAGE = "当前会话没有工作区，请先打开一个项目目录。";
export const IMAGE_READ_ERROR = "无法读取用户图片，已中止本轮。请重新添加后再试。";
export const IMAGE_TOO_LARGE_ERROR = "图片总大小超过限制，已中止本轮。请压缩或减少图片后再试。";

export function noPromptMessage(label = "ACP") {
  const who = trimmed(label) || "ACP";
  return `请输入文本或添加图片。${who} 会转发这一轮的用户文本和图片，不会发送 DSH 的系统提示或工具定义。`;
}

export function interruptedTurnMessage(label = "ACP") {
  const who = trimmed(label) || "ACP";
  return `${who} 会话在工具执行期间中断，未能继续本轮。`;
}

export class ImagePromptError extends Error {
  constructor(message) {
    super(message || IMAGE_READ_ERROR);
    this.name = "ImagePromptError";
    this.code = "INVALID_ARGS";
  }
}

function messageText(content) {
  if (content === undefined || content === null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((b) => {
      if (typeof b === "string") return b;
      if (b && typeof b === "object" && b.type === "text" && typeof b.text === "string") return b.text;
      return "";
    }).filter(Boolean).join("");
  }
  return typeof content === "object" ? textOf(content) : "";
}

function blocksFromContent(content) {
  if (content === undefined || content === null) return [];
  if (typeof content === "string") return content === "" ? [] : [{ type: "text", text: content }];
  if (!Array.isArray(content)) {
    if (typeof content === "object" && content.type === "image") {
      return [{ type: "image", attachment: content.attachment, ...(content.offloaded === true ? { offloaded: true } : {}) }];
    }
    const text = messageText(content);
    return text === "" ? [] : [{ type: "text", text }];
  }
  const out = [];
  for (const b of content) {
    if (!b) continue;
    if (typeof b === "string") { if (b !== "") out.push({ type: "text", text: b }); continue; }
    if (typeof b !== "object") continue;
    if (b.type === "text" && typeof b.text === "string" && b.text !== "") { out.push({ type: "text", text: b.text }); continue; }
    if (b.type === "image") out.push({ type: "image", attachment: b.attachment, ...(b.offloaded === true ? { offloaded: true } : {}) });
  }
  return out;
}

function mergeAdjacentText(blocks) {
  const out = [];
  for (const b of blocks) {
    if (b.type === "text" && out.length > 0 && out[out.length - 1].type === "text") {
      out[out.length - 1] = { type: "text", text: out[out.length - 1].text + b.text };
    } else {
      out.push(b);
    }
  }
  return out;
}

export function isHarnessSnapshot(message) {
  if (!message || typeof message !== "object") return false;
  const source = message.source;
  if (source && typeof source === "object") {
    const kind = source.kind;
    if (kind === "user" || kind === "retry" || kind === "agent-message") return false;
    if (typeof kind === "string" && kind !== "") return true;
  }
  const t = messageText(message.content).trim();
  return t !== "" && /^<system-reminder\b[^>]*>(?:(?!<\/system-reminder\b)[\s\S])*<\/system-reminder\s*>$/i.test(t);
}

function contentSignature(content) {
  const blocks = blocksFromContent(content);
  if (blocks.length === 0) return "";
  return blocks.map((b) => {
    if (b.type === "text") return `t:${b.text}`;
    if (b.type === "image") {
      const id = b.attachment && b.attachment.attachmentId !== undefined && b.attachment.attachmentId !== null
        ? String(b.attachment.attachmentId)
        : "";
      return `i:${id}:${b.offloaded === true ? 1 : 0}`;
    }
    return "";
  }).filter(Boolean).join("\x1f");
}

export function userTurnKey(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const parts = [];
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (!m || typeof m !== "object") continue;
    if (m.role === "system" || m.role === "developer") continue;
    if (m.role === "assistant" || m.role === "tool") break;
    if (m.role === "user" && !isHarnessSnapshot(m)) {
      const sig = contentSignature(m.content);
      if (sig === "") continue;
      const id = typeof m.id === "string" && m.id !== "" ? m.id : "";
      parts.push(id !== "" ? `${i}:${id}` : `${i}::${sig}`);
    }
  }
  if (parts.length === 0) return "";
  return parts.reverse().join("\x1e");
}

export function userTurnContent(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const trailing = [];
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (!m || typeof m !== "object") continue;
    if (m.role === "system" || m.role === "developer") continue;
    if (m.role === "assistant" || m.role === "tool") break;
    if (m.role === "user" && !isHarnessSnapshot(m)) trailing.push(blocksFromContent(m.content));
  }
  const joined = [];
  for (const blocks of trailing.reverse()) {
    if (blocks.length === 0) continue;
    if (joined.length > 0) joined.push({ type: "text", text: "\n\n" });
    joined.push(...blocks);
  }
  return mergeAdjacentText(joined);
}

function userPromptOf(messages) {
  return messageText(userTurnContent(messages)).trim();
}

export function hasUserPrompt(content) {
  if (!Array.isArray(content)) return false;
  return content.some((b) => b && typeof b === "object" && (
    b.type === "image" || (b.type === "text" && typeof b.text === "string" && b.text.trim() !== "")
  ));
}

export function isToolContinuation(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (!m || typeof m !== "object") continue;
    if (m.role === "system" || m.role === "developer") continue;
    if (m.role === "user") { if (isHarnessSnapshot(m)) continue; return false; }
    return m.role === "tool";
  }
  return false;
}

function textOnlyImageText(ref) {
  const id = ref && ref.attachmentId !== undefined && ref.attachmentId !== null ? String(ref.attachmentId) : "";
  const digest = id.startsWith("sha256:") ? id.slice(7, 15) : id.slice(0, 8);
  return `[image omitted because this model accepts text only; attachment sha256:${digest}]`;
}

export async function acpPromptFromContent(content, opts = {}) {
  const blocks = Array.isArray(content) ? content : [];
  const attachments = opts.attachments;
  const signal = opts.signal;
  const maxBytes = Number.isFinite(opts.maxImageBytes) && opts.maxImageBytes > 0
    ? Number(opts.maxImageBytes)
    : MAX_IMAGE_PAYLOAD_BYTES;
  const prompt = [];
  let totalImageBytes = 0;
  for (const b of blocks) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "text") {
      if (typeof b.text === "string" && b.text !== "") prompt.push({ type: "text", text: b.text });
      continue;
    }
    if (b.type !== "image") continue;
    if (b.offloaded === true) {
      if (!b.attachment) throw new ImagePromptError(IMAGE_READ_ERROR);
      prompt.push({ type: "text", text: textOnlyImageText(b.attachment) });
      continue;
    }
    if (!b.attachment || !attachments || typeof attachments.readImage !== "function") {
      throw new ImagePromptError(IMAGE_READ_ERROR);
    }
    let stored;
    try {
      stored = await attachments.readImage(b.attachment, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new ImagePromptError(IMAGE_READ_ERROR);
    }
    const mediaType = stored && stored.ref && IMAGE_MEDIA_TYPES.includes(stored.ref.mediaType) ? stored.ref.mediaType : undefined;
    if (!mediaType || stored.data === undefined || stored.data === null) throw new ImagePromptError(IMAGE_READ_ERROR);
    let buf;
    try {
      buf = Buffer.isBuffer(stored.data) ? stored.data : Buffer.from(stored.data);
    } catch {
      throw new ImagePromptError(IMAGE_READ_ERROR);
    }
    if (buf.length === 0) throw new ImagePromptError(IMAGE_READ_ERROR);
    const data = buf.toString("base64");
    if (data === "") throw new ImagePromptError(IMAGE_READ_ERROR);
    totalImageBytes += data.length;
    if (totalImageBytes > maxBytes) throw new ImagePromptError(IMAGE_TOO_LARGE_ERROR);
    prompt.push({ type: "image", data, mimeType: mediaType });
  }
  return prompt;
}

export function acpPromptHasContent(prompt) {
  if (!Array.isArray(prompt)) return false;
  return prompt.some((b) => b && typeof b === "object" && (
    (b.type === "image" && typeof b.data === "string" && b.data !== "" && typeof b.mimeType === "string")
    || (b.type === "text" && typeof b.text === "string" && b.text.trim() !== "")
  ));
}

export function asAcpPromptInput(input) {
  if (typeof input === "string") return input.trim() === "" ? [] : [{ type: "text", text: input }];
  return Array.isArray(input) ? input : [];
}

export function promptPreview(prompt) {
  if (typeof prompt === "string") return prompt.trim();
  if (!Array.isArray(prompt)) return "";
  return prompt.map((b) => {
    if (!b || typeof b !== "object") return "";
    if (b.type === "text" && typeof b.text === "string") return b.text;
    if (b.type === "image") return "[image]";
    return "";
  }).join("").trim();
}

// ── Upstream failure notice detection ────────────────────────────────────

export const CONTINUATION_RETRY_PROMPT = Object.freeze([
  Object.freeze({
    type: "text",
    text: "The previous model request was interrupted by a transient upstream error. Continue from where you left off in the same language without repeating already completed tool calls or output."
  })
]);

const HEADER_LINE = /^\(?\s*agent execution terminated due to error\s*\)?\.?$/i;
const ERROR_ID_LINE = /^error\s*id\s*:\s*\S+$/i;
const NOTICE_LINE = /^(?:(\u26A0\uFE0F?|\u25B3)\s*)?(?:([A-Z][A-Z0-9_]{2,})\s*\(\s*code\s+(\d{3})\s*\)|HTTP\s+([45]\d{2}))(?:(\s*:)[ \t]*|[ \t]+)(.+)$/;
const INLINE_REASON_CODE = /\b([A-Z][A-Z0-9_]{2,})\s*\(\s*code\s+(\d{3})\s*\)\s*:?[ \t]*([^\r\n]+)/;
const INLINE_HTTP_ERROR = /\btransport\s+error\s*\(([^,)]+),\s*HTTP\s+([45]\d{2})\)\s*:?[ \t]*([^\r\n]+)|\bHTTP\s+([45]\d{2})\b\s*:[ \t]*([^\r\n]+)/i;

const RETRYABLE_UPSTREAM_STATUS = new Set(["404", "408", "429", "500", "502", "503", "504", "529"]);
const RETRYABLE_UPSTREAM_REASON = new Set([
  "NOT_FOUND",
  "DEADLINE_EXCEEDED",
  "RESOURCE_EXHAUSTED",
  "TOO_MANY_REQUESTS",
  "INTERNAL",
  "UNAVAILABLE",
  "OVERLOADED",
  "ABORTED",
  "UNKNOWN"
]);
const NON_RETRYABLE_UPSTREAM_STATUS = new Set(["400", "401", "403", "422"]);
const NON_RETRYABLE_UPSTREAM_REASON = new Set([
  "INVALID_ARGUMENT",
  "UNAUTHENTICATED",
  "PERMISSION_DENIED",
  "FAILED_PRECONDITION",
  "UNIMPLEMENTED"
]);

function normalizeReasonToken(raw) {
  const t = trimmed(raw);
  if (t === "") return "";
  return t.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[\s-]+/g, "_").toUpperCase();
}

export function upstreamFailureNotice(text) {
  const raw = trimmed(text);
  if (raw === "" || raw.length > MAX_NOTICE_CHARS) return undefined;
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0 || lines.length > 4) return undefined;
  let seenHeader = false;
  let notice;
  for (const line of lines) {
    if (HEADER_LINE.test(line)) { seenHeader = true; continue; }
    if (ERROR_ID_LINE.test(line)) continue;
    const m = NOTICE_LINE.exec(line);
    if (!m) return undefined;
    const hasPrefix = Boolean(m[1]);
    const isHttp = typeof m[4] === "string";
    const hasColon = Boolean(m[5]);
    if (isHttp && !hasPrefix && !seenHeader && !hasColon) return undefined;
    const message = m[6].trim();
    if (message === "") return undefined;
    if (!notice) {
      notice = { status: String(m[3] || m[4] || ""), reason: typeof m[2] === "string" ? m[2] : "", message };
    }
  }
  return notice;
}

export function upstreamFailureFromError(err) {
  if (!err || typeof err !== "object") return undefined;
  const raw = trimmed(err.message);
  if (raw === "") return undefined;
  const direct = upstreamFailureNotice(raw);
  if (direct) return direct;
  const byCode = INLINE_REASON_CODE.exec(raw);
  if (byCode) {
    const message = trimmed(byCode[3]);
    if (message !== "") {
      return { status: String(byCode[2]), reason: normalizeReasonToken(byCode[1]), message };
    }
  }
  const byHttp = INLINE_HTTP_ERROR.exec(raw);
  if (byHttp) {
    const status = String(byHttp[2] || byHttp[4] || "");
    const reason = normalizeReasonToken(byHttp[1] || "");
    const message = trimmed(byHttp[3] || byHttp[5] || "");
    if (status !== "" && message !== "") {
      return { status, reason, message };
    }
  }
  return undefined;
}

export function isRetryableUpstreamNotice(notice) {
  if (!notice || typeof notice !== "object") return false;
  const status = trimmed(notice.status);
  const reason = normalizeReasonToken(notice.reason);
  if (NON_RETRYABLE_UPSTREAM_STATUS.has(status) || NON_RETRYABLE_UPSTREAM_REASON.has(reason)) return false;
  return RETRYABLE_UPSTREAM_STATUS.has(status) || RETRYABLE_UPSTREAM_REASON.has(reason);
}

export function upstreamFailureMessage(label, notice, attempts = 1) {
  const who = trimmed(label) || "ACP";
  const detail = [notice && notice.status, notice && notice.reason].filter(Boolean).join(" ");
  const msg = trimmed(notice && notice.message);
  const summary = detail && msg ? `${detail}：${msg}` : (detail || msg);
  const tries = Number.isFinite(attempts) && attempts > 1 ? Math.floor(attempts) : 1;
  const tail = tries > 1 ? `已自动重试 ${tries - 1} 次仍失败，可再次重试。` : "本轮已中止，可直接重试。";
  return `${who} 上游请求失败（${summary}），${tail}`;
}

function startsWithNoticeMarker(text) {
  return typeof text === "string" && /^\s*(?:\u26A0|\u25B3)/.test(text);
}

function startsWithNoticeHeader(text) {
  return typeof text === "string" && /^\s*\(?\s*agent execution terminated due to error/i.test(text);
}

export function startsWithNoticeStart(text) {
  if (typeof text !== "string") return false;
  return startsWithNoticeMarker(text)
    || startsWithNoticeHeader(text)
    || /^\s*(?:[A-Z][A-Z0-9_]{2,}\s*\(\s*code\s+\d{3}\s*\)|HTTP\s+[45]\d{2}(?:\s*:|$))/.test(text);
}

// ── Session title generation ─────────────────────────────────────────────

const TITLE_FRAME = /\[\s*\{[\s\S]*$|\[\s*\]\s*$|^\s*\[[\s\S]*$/;

export function titleFromTitleRequest(options) {
  const list = Array.isArray(options && options.messages) ? options.messages : [];
  let candidates = null;
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (!m || m.role !== "user") continue;
    const match = TITLE_FRAME.exec(messageText(m.content));
    if (!match) continue;
    try {
      const decoded = JSON.parse(match[0]);
      if (Array.isArray(decoded)) {
        candidates = decoded.filter((x) => x && typeof x.text === "string" && x.text.trim() !== "").map((x) => x.text);
        break;
      }
    } catch {}
  }
  const texts = candidates ?? [userPromptOf(list)];
  for (let i = texts.length - 1; i >= 0; i--) {
    const clean = String(texts[i] ?? "")
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/`([^`]*)`/g, "$1")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[*_#>]+/g, " ")
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^(?:@(?:"[^"]*"|'[^']*'|[^\s]+)\s*)+/, "")
      .trim();
    if (clean === "") continue;
    const raw = /[\u3400-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/.test(clean)
      ? Array.from(clean).slice(0, 10).join("")
      : clean.split(" ").filter(Boolean).slice(0, 5).join(" ");
    let out = "";
    let bytes = 0;
    for (const ch of Array.from(raw).slice(0, 24)) {
      const b = Buffer.byteLength(ch, "utf8");
      if (bytes + b > 80) break;
      out += ch;
      bytes += b;
    }
    if (out.trim() !== "") return out.trim();
  }
  return "";
}
