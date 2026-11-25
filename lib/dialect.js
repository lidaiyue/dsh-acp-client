/**
 * ACP dialect negotiation, following OpenIDEA `ide-agent` `acp::Negotiated`.
 *
 * The generation comes from the initialize *shape*, not `protocolVersion`:
 * some v1 agents report version 2 with `agentInfo` / `agentCapabilities`,
 * and only a v2 response has `info`.
 *
 * On v2, `capabilities.session` is the session baseline. `session/resume`
 * is included even when the object has no `resume` key (claude-agent-acp),
 * and it replaces `session/load`. A v1 agent that advertises
 * `sessionCapabilities.resume` without `loadSession` (DeepSeek Harness)
 * is resumed the same way.
 */

function isObject(value) {
  return value !== undefined && value !== null && typeof value === "object" && !Array.isArray(value);
}

function present(value, key) {
  if (!isObject(value)) return false;
  const item = value[key];
  return item !== undefined && item !== null;
}

function contentText(content) {
  if (content === undefined || content === null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(contentText).join("");
  if (typeof content === "object") {
    if (typeof content.text === "string") return content.text;
    if (content.content !== undefined) return contentText(content.content);
  }
  return "";
}

/**
 * @param {object} response initialize result
 * @returns {{ generation: 1 | 2, loadSession: boolean, resumeMethod: "session/load" | "session/resume" }}
 */
export function negotiateInitialize(response) {
  const result = isObject(response) ? response : {};
  if (!isObject(result.info)) {
    const caps = isObject(result.agentCapabilities)
      ? result.agentCapabilities
      : (isObject(result.capabilities) ? result.capabilities : {});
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
  const caps = isObject(result.capabilities) ? result.capabilities : {};
  const session = isObject(caps.session) ? caps.session : null;
  return {
    generation: 2,
    // OpenIDEA: any v2 session capability object includes resume.
    loadSession: session !== null,
    resumeMethod: "session/resume"
  };
}

/**
 * Per-session v2 update fold. Whole `agent_message` / `agent_thought`
 * payloads become only the suffix their chunks have not already delivered,
 * so a timeline that only appends does not repeat the turn.
 */
export function createUpdateNormalizer() {
  const messages = new Map();
  return {
    reset() {
      messages.clear();
    },
    normalize(sessionId, update) {
      if (!isObject(update)) return [update];
      const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
      const session = typeof sessionId === "string" ? sessionId : "";
      if (kind === "agent_message_chunk" || kind === "agent_thought_chunk" || kind === "user_message_chunk") {
        const id = typeof update.messageId === "string" ? update.messageId : "";
        const text = contentText(update.content);
        if (id !== "" && text !== "") {
          const key = session + "\0" + kind + "\0" + id;
          messages.set(key, (messages.get(key) || "") + text);
        }
        return [update];
      }
      if (kind === "agent_message" || kind === "agent_thought") {
        const chunk = kind + "_chunk";
        const id = typeof update.messageId === "string" ? update.messageId : "";
        const text = contentText(update.content);
        const key = session + "\0" + chunk + "\0" + id;
        const seen = messages.get(key) || "";
        const fresh = text.startsWith(seen) ? text.slice(seen.length) : text;
        messages.set(key, text);
        if (fresh === "") return [];
        const next = { sessionUpdate: chunk, content: { type: "text", text: fresh } };
        if (id !== "") next.messageId = id;
        return [next];
      }
      return [update];
    }
  };
}
