import { IMAGE_READ_ERROR } from "./prompt.js";

/** Raster formats shared by official ACP image blocks and DSH attachments. */
export const IMAGE_MEDIA_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];

/**
 * Official `@deepseek-ai/dsh-llm` `textOnlyImageText` wording.
 * Offloaded images must not be reconstructed from guessed bytes.
 */
export function textOnlyImageText(ref) {
  const id = ref && ref.attachmentId !== undefined && ref.attachmentId !== null ? String(ref.attachmentId) : "";
  const digest = id.startsWith("sha256:") ? id.slice("sha256:".length, "sha256:".length + 8) : id.slice(0, 8);
  return `[image omitted because this model accepts text only; attachment sha256:${digest}]`;
}

export class ImagePromptError extends Error {
  constructor(message) {
    super(message || IMAGE_READ_ERROR);
    this.name = "ImagePromptError";
    this.code = "INVALID_ARGS";
  }
}

function mediaTypeOf(value) {
  return IMAGE_MEDIA_TYPES.includes(value) ? value : undefined;
}

function toCanonicalBase64(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return buf.toString("base64");
}

/**
 * Turn one latest-user-turn content list into official ACP prompt blocks.
 * Images are re-read through the official attachment store and integrity-checked
 * by `attachments.readImage`. Offloaded images become official placeholder text.
 * Fail closed if any image cannot be resolved — never drop images silently.
 *
 * @param {Array} content
 * @param {{ attachments?: { readImage?: Function }, signal?: AbortSignal }} [opts]
 */
export async function acpPromptFromContent(content, opts = {}) {
  const blocks = Array.isArray(content) ? content : [];
  const attachments = opts && opts.attachments;
  const signal = opts && opts.signal;
  const prompt = [];
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text") {
      if (typeof block.text === "string" && block.text !== "") prompt.push({ type: "text", text: block.text });
      continue;
    }
    if (block.type !== "image") continue;
    if (block.offloaded === true) {
      if (!block.attachment) throw new ImagePromptError(IMAGE_READ_ERROR);
      prompt.push({ type: "text", text: textOnlyImageText(block.attachment) });
      continue;
    }
    if (!block.attachment) throw new ImagePromptError(IMAGE_READ_ERROR);
    if (attachments === undefined || attachments === null || typeof attachments.readImage !== "function") {
      throw new ImagePromptError(IMAGE_READ_ERROR);
    }
    let stored;
    try {
      stored = await attachments.readImage(block.attachment, signal);
    } catch {
      throw new ImagePromptError(IMAGE_READ_ERROR);
    }
    const mediaType = mediaTypeOf(stored && stored.ref && stored.ref.mediaType);
    if (mediaType === undefined || stored.data === undefined || stored.data === null) {
      throw new ImagePromptError(IMAGE_READ_ERROR);
    }
    let data;
    try {
      data = toCanonicalBase64(stored.data);
    } catch {
      throw new ImagePromptError(IMAGE_READ_ERROR);
    }
    prompt.push({ type: "image", data, mimeType: mediaType });
  }
  return prompt;
}

export function acpPromptHasContent(prompt) {
  if (!Array.isArray(prompt)) return false;
  return prompt.some((block) => {
    if (!block || typeof block !== "object") return false;
    if (block.type === "image" && typeof block.data === "string" && block.data !== "" && typeof block.mimeType === "string") {
      return true;
    }
    return block.type === "text" && typeof block.text === "string" && block.text.trim() !== "";
  });
}

/** Short user-turn preview for host transcripts; never includes image bytes. */
export function promptPreview(prompt) {
  if (typeof prompt === "string") return prompt.trim();
  if (!Array.isArray(prompt)) return "";
  const parts = [];
  for (const block of prompt) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
    else if (block.type === "image") parts.push("[image]");
  }
  return parts.join("").trim();
}

export function asAcpPromptInput(input) {
  if (typeof input === "string") {
    const text = input;
    return text.trim() === "" ? [] : [{ type: "text", text }];
  }
  if (Array.isArray(input)) return input;
  return [];
}
