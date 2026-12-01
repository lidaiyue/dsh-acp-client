/**
 * ACP dialect negotiation (v1 vs v2) and per-session message/thought chunk folding.
 */

import { isObject, textOf } from "../util.js";

function present(obj, key) {
  return isObject(obj) && obj[key] !== undefined && obj[key] !== null;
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
    const resumeCap = present(caps.sessionCapabilities, "resume");
    const loadCap = present(caps.sessionCapabilities, "load")
      || present(caps.session, "resume")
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

/**
 * Per-session v2 update deduplicator.
 * Whole `agent_message` / `agent_thought` snapshots emit only the suffix not yet
 * delivered by earlier `*_chunk` updates (keyed by sessionId + kind + messageId).
 * Preserves `_meta` so v1/v2 attribution metadata is never dropped.
 */
export function createUpdateNormalizer() {
  const seenMap = new Map();

  const remember = (key, value) => {
    if (seenMap.has(key)) seenMap.delete(key);
    seenMap.set(key, value);
    while (seenMap.size > MAX_NORMALIZER_ENTRIES) {
      const oldest = seenMap.keys().next().value;
      if (oldest === undefined) break;
      seenMap.delete(oldest);
    }
  };

  return {
    reset() {
      seenMap.clear();
    },
    normalize(sessionId, update) {
      if (!isObject(update)) return [update];
      const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
      const sid = typeof sessionId === "string" ? sessionId : "";
      if (kind === "agent_message_chunk" || kind === "agent_thought_chunk" || kind === "user_message_chunk") {
        const id = typeof update.messageId === "string" ? update.messageId : "";
        const text = textOf(update.content);
        if (id !== "" && text !== "") {
          const key = `${sid}\0${kind}\0${id}`;
          remember(key, (seenMap.get(key) || "") + text);
        }
        return [update];
      }
      if (kind === "agent_message" || kind === "agent_thought") {
        const chunkKind = `${kind}_chunk`;
        const id = typeof update.messageId === "string" ? update.messageId : "";
        const text = textOf(update.content);
        const key = `${sid}\0${chunkKind}\0${id}`;
        const seen = seenMap.get(key) || "";
        const fresh = text.startsWith(seen) ? text.slice(seen.length) : text;
        remember(key, text);
        if (fresh === "") return [];
        const next = {
          sessionUpdate: chunkKind,
          content: { type: "text", text: fresh }
        };
        if (id !== "") next.messageId = id;
        if (isObject(update._meta)) next._meta = update._meta;
        return [next];
      }
      return [update];
    }
  };
}
