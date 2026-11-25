import { explainAgentError, redact } from "./acp.js";

export const EMPTY_CATALOG_CODE = "empty-catalog";

export function emptyCatalogError(name) {
  const label = typeof name === "string" && name.trim() !== "" ? name.trim() : "ACP";
  const err = new Error(`${label} 模型目录为空（ACP session/new 没有返回可用模型）。`);
  err.code = EMPTY_CATALOG_CODE;
  return err;
}

/**
 * User-facing, secret-stripped catalog failure message.
 * Official `buildModelCatalog` shows `error.message` on the picker failures list.
 */
export function formatCatalogFailure(err, { name, command } = {}) {
  const label = typeof name === "string" && name.trim() !== "" ? name.trim() : "ACP";
  if (err && typeof err === "object" && err.code === EMPTY_CATALOG_CODE) {
    const text = typeof err.message === "string" ? err.message.trim() : "";
    const message = text !== "" && text !== "empty catalog"
      ? text
      : `${label} 模型目录为空（ACP session/new 没有返回可用模型）。`;
    return redact(message);
  }
  const exe = typeof command === "string" && command.trim() !== "" ? command.trim() : label;
  const explained = explainAgentError(err, exe, label);
  const text = redact(explained);
  return text.trim() !== "" ? text : redact(`${label} catalog refresh failed`);
}

/**
 * Write a catalog failure to the host logger (Cordis `ctx.logger.warn`).
 * Falls back to console.warn so the line is still visible in `dsh web` stderr.
 */
export function logCatalogFailure(logger, provider, message) {
  const id = typeof provider === "string" && provider.trim() !== "" ? provider.trim() : "acp";
  const detail = typeof message === "string" && message.trim() !== "" ? message.trim() : "catalog refresh failed";
  const line = `[dsh-acp-client] ${id} catalog refresh failed: ${detail}`;
  try {
    if (logger && typeof logger.warn === "function") {
      logger.warn(line);
      return line;
    }
  } catch {}
  try { console.warn(line); } catch {}
  return line;
}
