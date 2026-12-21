/**
 * ACP dialect negotiation (v1 vs v2) and per-session message/thought chunk folding.
 */

import { isObject, textOf } from "../util.js";

function present(obj, key) {
  return isObject(obj) && obj[key] !== undefined && obj[key] !== null && obj[key] !== false;
}

/**
 * Determine protocol generation from initialize response shape.
 * Only ACP v2 returns top-level `info`; v1 returns `agentInfo` / `agentCapabilities`.
 */
export function negotiateInitialize(response) {
  const res = isObject(response) ? response : {};
  if (!isObject(res.info)) {
    const caps = isObject(res.agentCapabilities)
      ? res.agentCapabilities
      : (isObject(res.capabilities) ? res.capabilities : {});
    const loadSessionFlag = caps.loadSession === true;
    const resumeCap = present(caps.sessionCapabilities, "resume")
      || present(caps.session, "resume");
    const loadCap = present(caps.sessionCapabilities, "load")
      || present(caps.session, "load")
      || present(caps.session, "loadSession");
    return {
      generation: 1,
      loadSession: loadSessionFlag || resumeCap || loadCap,
      resumeMethod: !loadSessionFlag && resumeCap ? "session/resume" : "session/load"
    };
  }
  const caps = isObject(res.capabilities) ? res.capabilities : {};
  const session = isObject(caps.session) ? caps.session : null;
  return {
    generation: 2,
    loadSession: session !== null,
    resumeMethod: "session/resume"
  };
}

const MAX_NORMALIZER_ENTRIES = 256;
const MAX_SEEN_ENTRY_CHARS = 64 * 1024;
const MAX_SEEN_TOTAL_CHARS = 512 * 1024;

function nonTextBlocksOf(content) {
  if (Array.isArray(content)) {
    return content.filter((b) => isObject(b) && b.type !== "text");
  }
  if (isObject(content) && content.type !== undefined && content.type !== "text" && typeof content.text !== "string") {
    return [content];
  }
  return [];
}

/**
 * Per-session v2 update deduplicator.
 * Whole `agent_message` / `agent_thought` snapshots emit only the suffix not yet
 * delivered by earlier `*_chunk` updates (keyed by sessionId + kind + messageId).
 * Preserves `_meta` so v1/v2 attribution metadata is never dropped.
 */
export function createUpdateNormalizer() {
  const seenMap = new Map();
  let totalChars = 0;

  const dropKey = (key) => {
    const prev = seenMap.get(key);
    if (prev !== undefined) {
      totalChars = Math.max(0, totalChars - prev.prefix.length);
      seenMap.delete(key);
    }
  };

  const remember = (key, prefix, deliveredLength) => {
    const capped = prefix.length > MAX_SEEN_ENTRY_CHARS ? prefix.slice(0, MAX_SEEN_ENTRY_CHARS) : prefix;
    dropKey(key);
    seenMap.set(key, { prefix: capped, deliveredLength });
    totalChars += capped.length;
    while (seenMap.size > MAX_NORMALIZER_ENTRIES || totalChars > MAX_SEEN_TOTAL_CHARS) {
      const oldest = seenMap.keys().next().value;
      if (oldest === undefined) break;
      dropKey(oldest);
    }
  };

  return {
    reset() {
      seenMap.clear();
      totalChars = 0;
    },
    normalize(sessionId, update) {
      if (!isObject(update)) return [update];
      const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
      const sid = typeof sessionId === "string" ? sessionId : "";
      if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
        const id = typeof update.messageId === "string" ? update.messageId : "";
        const text = textOf(update.content);
        if (id !== "" && text !== "") {
          const key = `${sid}\0${kind}\0${id}`;
          const prev = seenMap.get(key);
          const prevPrefix = prev ? prev.prefix : "";
          const prevDelivered = prev ? prev.deliveredLength : 0;
          const nextPrefix = prevPrefix.length < MAX_SEEN_ENTRY_CHARS
            ? (prevPrefix + text).slice(0, MAX_SEEN_ENTRY_CHARS)
            : prevPrefix;
          remember(key, nextPrefix, prevDelivered + text.length);
        }
        return [update];
      }
      if (kind === "agent_message" || kind === "agent_thought") {
        const chunkKind = `${kind}_chunk`;
        const id = typeof update.messageId === "string" ? update.messageId : "";
        if (id === "") {
          return [{ ...update, sessionUpdate: chunkKind }];
        }
        const text = textOf(update.content);
        const nonText = nonTextBlocksOf(update.content);
        const key = `${sid}\0${chunkKind}\0${id}`;
        const prev = seenMap.get(key);
        const matchedPrefix = Boolean(prev && text.startsWith(prev.prefix));
        const fresh = matchedPrefix
          ? (text.length > prev.deliveredLength ? text.slice(prev.deliveredLength) : "")
          : text;
        remember(key, text, Math.max(matchedPrefix ? prev.deliveredLength : 0, text.length));
        if (fresh === "" && nonText.length === 0) return [];
        let content;
        if (nonText.length === 0) content = { type: "text", text: fresh };
        else if (fresh === "") content = nonText.length === 1 ? nonText[0] : nonText;
        else content = [{ type: "text", text: fresh }, ...nonText];
        const next = {
          sessionUpdate: chunkKind,
          content,
          messageId: id
        };
        if (isObject(update._meta)) next._meta = update._meta;
        return [next];
      }
      return [update];
    }
  };
}
