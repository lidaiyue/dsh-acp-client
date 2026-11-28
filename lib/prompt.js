import { textOf } from "./acp.js";

/** Collect visible text from a DSH message content value. */
export function messageText(content) {
  if (content === undefined || content === null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((block) => {
      if (block === undefined || block === null) return "";
      if (typeof block === "string") return block;
      if (typeof block === "object" && block.type === "text" && typeof block.text === "string") return block.text;
      return "";
    }).filter(Boolean).join("");
  }
  if (typeof content === "object") return textOf(content);
  return "";
}

function blocksFromContent(content) {
  if (content === undefined || content === null) return [];
  if (typeof content === "string") {
    return content === "" ? [] : [{ type: "text", text: content }];
  }
  if (!Array.isArray(content)) {
    if (typeof content === "object" && content.type === "image") {
      return [{ type: "image", attachment: content.attachment, offloaded: content.offloaded === true ? true : undefined }];
    }
    const text = messageText(content);
    return text === "" ? [] : [{ type: "text", text }];
  }
  const blocks = [];
  for (const block of content) {
    if (block === undefined || block === null) continue;
    if (typeof block === "string") {
      if (block !== "") blocks.push({ type: "text", text: block });
      continue;
    }
    if (typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      if (block.text !== "") blocks.push({ type: "text", text: block.text });
      continue;
    }
    if (block.type === "image") {
      const next = { type: "image", attachment: block.attachment };
      if (block.offloaded === true) next.offloaded = true;
      blocks.push(next);
    }
  }
  return blocks;
}

function mergeAdjacentText(blocks) {
  const out = [];
  for (const block of blocks) {
    if (block.type === "text" && out.length > 0 && out[out.length - 1].type === "text") {
      out[out.length - 1] = { type: "text", text: out[out.length - 1].text + block.text };
    } else {
      out.push(block);
    }
  }
  return out;
}

function sourceKindOf(message) {
  const source = message && message.source;
  if (source === undefined || source === null || typeof source !== "object") return undefined;
  return typeof source.kind === "string" ? source.kind : undefined;
}

/**
 * True when a role=user message is a DSH harness snapshot rather than typed
 * (or attached) user content. Official runtime-context is injected as
 * `createUserMessage` with `source.kind === "runtime-context"` and a
 * `<system-reminder>` body (cwd, permission policy, GUI URL, checkout, and
 * so on). System prompts are normally role=system, but a user-shaped
 * `system-prompt` source is also dropped. Workspace cwd is passed separately
 * through `session/new` / `host.prompt`, not by forwarding these snapshots.
 */
export function isHarnessSnapshot(message) {
  if (message === undefined || message === null || typeof message !== "object") return false;
  const kind = sourceKindOf(message);
  if (kind === "runtime-context" || kind === "system-prompt") return true;
  if (kind !== undefined) return false;
  const text = messageText(message.content).trim();
  return text !== "" && /^<system-reminder\b[^>]*>[\s\S]*<\/system-reminder\s*>$/i.test(text);
}

/**
 * Take only the latest user turn out of a loop-built request, as text.
 * System, developer, assistant, tool, and DSH harness snapshot messages are
 * ignored so DSH's persona, runtime context, tools, and history are not
 * forwarded to the ACP agent.
 */
export function userPromptOf(messages) {
  return messageText(userTurnContent(messages)).trim();
}

/**
 * Latest user-turn content in official wire order (text and image blocks).
 * Trailing typed user messages are joined; earlier history and harness
 * snapshots such as runtime-context are dropped.
 */
export function userTurnContent(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const trailing = [];
  for (let i = list.length - 1; i >= 0; i--) {
    const message = list[i];
    if (message === undefined || message === null || typeof message !== "object") continue;
    const role = message.role;
    if (role === "system" || role === "developer") continue;
    if (role === "assistant" || role === "tool") break;
    if (role === "user") {
      if (isHarnessSnapshot(message)) continue;
      trailing.push(blocksFromContent(message.content));
    }
  }
  const parts = trailing.reverse();
  const joined = [];
  for (const blocks of parts) {
    if (blocks.length === 0) continue;
    if (joined.length > 0) joined.push({ type: "text", text: "\n\n" });
    for (const block of blocks) joined.push(block);
  }
  return mergeAdjacentText(joined);
}

export function hasUserPrompt(content) {
  if (!Array.isArray(content)) return false;
  return content.some((block) => {
    if (!block || typeof block !== "object") return false;
    if (block.type === "image") return true;
    return block.type === "text" && typeof block.text === "string" && block.text.trim() !== "";
  });
}

/**
 * True when the latest meaningful message (ignoring system/developer messages
 * and DSH harness snapshots) is a tool result (`role === "tool"`). That means
 * the DSH loop is continuing after an ACP tool batch rather than starting a
 * new user prompt.
 */
export function isToolContinuation(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const message = list[i];
    if (message === undefined || message === null || typeof message !== "object") continue;
    const role = message.role;
    if (role === "system" || role === "developer") continue;
    if (role === "user") {
      if (isHarnessSnapshot(message)) continue;
      return false;
    }
    return role === "tool";
  }
  return false;
}

export const NO_WORKSPACE_MESSAGE = "当前会话没有工作区，请先打开一个项目目录。";
export function noPromptMessage(label = "ACP") {
  const who = typeof label === "string" && label.trim() !== "" ? label.trim() : "ACP";
  return `请输入文本或添加图片。${who} 会转发这一轮的用户文本和图片，不会发送 DSH 的系统提示或工具定义。`;
}
export function interruptedTurnMessage(label = "ACP") {
  const who = typeof label === "string" && label.trim() !== "" ? label.trim() : "ACP";
  return `${who} 会话在工具执行期间中断，未能继续本轮。`;
}
export const NO_PROMPT_MESSAGE = noPromptMessage("ACP");
export const IMAGE_READ_ERROR = "无法读取用户图片，已中止本轮。请重新添加后再试。";
