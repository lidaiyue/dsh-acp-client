/**
 * Explicit bidirectional SubagentRouter (T3 + Zed architecture).
 *
 * ZERO heuristics:
 * - No `#reuseUnlinkedMirror()` guessing.
 * - No `live.length === 1` stealing of unattributed parent tools.
 * - Links parent Agent/Task `toolCallId` <-> ACP child `sessionId` strictly via:
 *   1. ACP v2 `tool_call.content` `{ type: "session", sessionId }`
 *   2. Explicit child `event.sessionId !== rootSessionId`
 *   3. Explicit v1 `_meta.parentToolCallId` / `parentToolUseId`
 *
 * Zed + T3 upgrades:
 * - Session-scoped lifetime (carryover across turns & multi-turn child reuse).
 * - Nested subagent lineage (`parentSessionId`) with strict cycle prevention.
 * - Zed JSON Patch semantics (`undefined` = keep, `null` = clear) via `patchAssociation()`.
 * - T3-style `terminalizeRunning()` on unexpected ACP process exit.
 *
 * Each SubagentNode owns its own ToolCallStore (so child toolCallIds never collide
 * with root or sibling toolCallIds) and its own single-source-of-truth Mirror handle.
 */

import { trimmed } from "../util.js";
import { ToolCallStore } from "./tool-store.js";

const DEFAULT_MAX_COMPLETED_NODES = 64;
const CRASH_RETAINED_TOOLS = 16;

function isTerminalNodeStatus(status) {
  return status === "done" || status === "failed" || status === "cancelled";
}

export class SubagentRouter {
  constructor({ createMirror, rootSessionId = "", maxCompletedNodes = DEFAULT_MAX_COMPLETED_NODES } = {}) {
    this.createMirror = typeof createMirror === "function" ? createMirror : () => null;
    this.rootSessionId = trimmed(rootSessionId);
    this.maxCompletedNodes = Number.isFinite(maxCompletedNodes)
      ? Math.max(1, Math.floor(Number(maxCompletedNodes)))
      : DEFAULT_MAX_COMPLETED_NODES;
    this.nodes = new Set();
    this.bySessionId = new Map();
    this.byToolCallId = new Map();
    this.usedNames = new Set();
    this.seq = 0;
    this.rootTodoSnapshot = "";
  }

  setMirrorFactory(fn) {
    if (typeof fn === "function") this.createMirror = fn;
  }

  clearMirrorFactory(expectedFn) {
    if (expectedFn === undefined || this.createMirror === expectedFn) {
      this.createMirror = () => null;
    }
  }

  remapToolCallId(oldToolCallId, newToolCallId) {
    const oldId = trimmed(oldToolCallId);
    const newId = trimmed(newToolCallId);
    if (oldId === "" || newId === "" || oldId === newId) return;
    const node = this.byToolCallId.get(oldId);
    if (!node) return;
    this.byToolCallId.delete(oldId);
    if (node.parentToolCallId === oldId) node.parentToolCallId = newId;
    this.byToolCallId.set(newId, node);
  }

  setRootSessionId(sessionId) {
    const sid = trimmed(sessionId);
    if (sid !== "") this.rootSessionId = sid;
  }

  #allocName(preferred) {
    const clean = trimmed(preferred);
    if (
      clean !== ""
      && clean !== "agent"
      && /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(clean)
      && !this.usedNames.has(clean)
    ) {
      this.usedNames.add(clean);
      return clean;
    }
    let name;
    do {
      this.seq += 1;
      name = `agent-${this.seq}`;
    } while (this.usedNames.has(name));
    this.usedNames.add(name);
    return name;
  }

  #wouldCreateCycle(childSid, parentSid, rootSid = this.rootSessionId) {
    if (childSid === "") return false;
    if (rootSid !== "" && childSid === rootSid) return true;
    if (parentSid === "") return false;
    if (childSid === parentSid) return true;
    const seen = new Set([childSid]);
    let curSid = parentSid;
    while (curSid !== "") {
      if (seen.has(curSid)) return true;
      seen.add(curSid);
      const node = this.bySessionId.get(curSid);
      if (!node) break;
      curSid = trimmed(node.parentSessionId);
    }
    return false;
  }

  #recomputeLabel(node) {
    const next = trimmed(node.title) || trimmed(node.description) || trimmed(node.label) || node.name;
    node.label = next || node.name;
  }

  #createNode({
    acpSessionId = "",
    parentSessionId = "",
    parentToolCallId = "",
    name = "",
    title = "",
    description = "",
    label = "",
    prompt = "",
    cwd = ""
  } = {}) {
    const allocatedName = this.#allocName(name);
    const cleanTitle = trimmed(title);
    const cleanDesc = trimmed(description);
    const cleanLabel = trimmed(label) || cleanTitle || cleanDesc || allocatedName;
    const node = {
      name: allocatedName,
      title: cleanTitle,
      description: cleanDesc,
      label: cleanLabel,
      prompt: trimmed(prompt) || cleanDesc,
      cwd: trimmed(cwd),
      acpSessionId: trimmed(acpSessionId),
      parentSessionId: trimmed(parentSessionId),
      parentToolCallId: trimmed(parentToolCallId),
      status: "running",
      summary: "",
      error: "",
      cancellable: false,
      tools: new ToolCallStore(),
      mirror: null
    };
    this.nodes.add(node);
    if (node.acpSessionId !== "") this.bySessionId.set(node.acpSessionId, node);
    if (node.parentToolCallId !== "") this.byToolCallId.set(node.parentToolCallId, node);
    this.#pruneCompletedNodes();
    return node;
  }

  #isEvictableCompletedNode(node) {
    if (!node || node.asyncPending) return false;
    if (!isTerminalNodeStatus(node.status)) return false;
    if (node.mirror && typeof node.mirror.isTurnOpen === "function" && node.mirror.isTurnOpen()) {
      return false;
    }
    return true;
  }

  #evictNode(node) {
    this.nodes.delete(node);
    for (const [k, v] of this.bySessionId.entries()) {
      if (v === node) this.bySessionId.delete(k);
    }
    for (const [k, v] of this.byToolCallId.entries()) {
      if (v === node) this.byToolCallId.delete(k);
    }
    if (node.name) {
      this.usedNames.delete(node.name);
    }
    if (node.tools) {
      node.tools.finalizeAll({
        failed: node.status === "failed",
        cancelled: node.status === "cancelled"
      });
      node.tools.pruneSettled();
    }
    if (node.mirror && typeof node.mirror.close === "function") {
      Promise.resolve(node.mirror.close({
        text: node.summary,
        failed: node.status === "failed",
        cancelled: node.status === "cancelled"
      })).catch(() => {});
      node.mirror = null;
    }
  }

  #pruneCompletedNodes() {
    const completed = [];
    for (const node of this.nodes) {
      if (this.#isEvictableCompletedNode(node)) completed.push(node);
    }
    const excess = completed.length - this.maxCompletedNodes;
    if (excess <= 0) return;
    for (let i = 0; i < excess; i += 1) {
      this.#evictNode(completed[i]);
    }
  }

  /**
   * Ensure the DSH mirrored child session exists for `node` (lazy creation so
   * we capture rich label/prompt when available, yet still create immediately
   * on first real activity).
   */
  ensureMirror(node) {
    if (!node) return null;
    if (node.mirror) return node.mirror;
    node.mirror = this.createMirror({
      name: node.name,
      label: node.label || node.name,
      prompt: node.prompt || node.label || node.name,
      cwd: node.cwd,
      acpSessionId: node.acpSessionId
    });
    return node.mirror;
  }

  getBySessionId(sessionId) {
    const id = trimmed(sessionId);
    return id !== "" ? this.bySessionId.get(id) : undefined;
  }

  getByToolCallId(toolCallId) {
    const id = trimmed(toolCallId);
    return id !== "" ? this.byToolCallId.get(id) : undefined;
  }

  /**
   * Ensure a SubagentNode exists for a parent Agent/Task tool call.
   * Pass `{ deferMirror: true }` while tool arguments are still streaming so the
   * child DSH session & `subagent/catalog` capture the final label and prompt.
   */
  ensureForToolCall(parentToolCallId, info = {}, { deferMirror = false } = {}) {
    const id = trimmed(parentToolCallId);
    if (id === "") return null;
    let node = this.byToolCallId.get(id);
    if (!node) {
      node = this.#createNode({
        parentToolCallId: id,
        name: info.name,
        label: info.label,
        prompt: info.prompt,
        cwd: info.cwd
      });
    } else {
      this.#patchMeta(node, info);
    }
    if (!deferMirror) this.ensureMirror(node);
    return node;
  }

  /**
   * Ensure a SubagentNode exists for an ACP child sessionId (from `subagent_update`,
   * `session_message`, or an out-of-order child event). Rejects cycles.
   */
  ensureForSession(acpSessionId, info = {}) {
    const sid = trimmed(acpSessionId);
    if (sid === "") return null;
    const parentSid = trimmed(info.parentSessionId);
    const rootSid = trimmed(info.rootSessionId) || this.rootSessionId;
    if (this.#wouldCreateCycle(sid, parentSid, rootSid)) return null;

    let node = this.bySessionId.get(sid);
    if (!node) {
      node = this.#createNode({
        acpSessionId: sid,
        parentSessionId: parentSid && parentSid !== rootSid ? parentSid : "",
        name: info.name,
        title: info.title,
        description: info.description,
        label: info.label,
        prompt: info.prompt,
        cwd: info.cwd
      });
    } else {
      if (parentSid && parentSid !== rootSid && !node.parentSessionId && !this.#wouldCreateCycle(sid, parentSid, rootSid)) {
        node.parentSessionId = parentSid;
      }
      this.#patchMeta(node, info);
    }
    if (info.cancellable === true) node.cancellable = true;
    this.ensureMirror(node);
    return node;
  }

  /**
   * Apply a Zed/ACP v2 `subagent_update` JSON Patch (`undefined` = keep, `null` = clear).
   */
  patchAssociation(acpSessionId, patch = {}) {
    const sid = trimmed(acpSessionId);
    if (sid === "") return null;
    const parentSid = trimmed(patch.parentSessionId);
    const rootSid = trimmed(patch.rootSessionId) || this.rootSessionId;
    if (this.#wouldCreateCycle(sid, parentSid, rootSid)) return null;

    let node = this.bySessionId.get(sid);
    if (!node) {
      node = this.#createNode({
        acpSessionId: sid,
        parentSessionId: parentSid && parentSid !== rootSid ? parentSid : "",
        title: typeof patch.title === "string" ? patch.title : "",
        description: typeof patch.description === "string" ? patch.description : "",
        cwd: typeof patch.cwd === "string" ? patch.cwd : ""
      });
    } else if (parentSid && parentSid !== rootSid && !node.parentSessionId) {
      node.parentSessionId = parentSid;
    }

    const hasTitle = patch.hasTitle === true || Object.hasOwn(patch, "title");
    const updatedTitle = hasTitle && patch.title !== undefined;
    if (updatedTitle) {
      node.title = patch.title === null ? "" : trimmed(patch.title);
    }

    const hasDescription = patch.hasDescription === true || Object.hasOwn(patch, "description");
    const updatedDescription = hasDescription && patch.description !== undefined;
    if (updatedDescription) {
      node.description = patch.description === null ? "" : trimmed(patch.description);
      if (node.description !== "" && node.prompt === "") node.prompt = node.description;
    }

    if (updatedTitle || updatedDescription) {
      node.label = node.title || node.description || node.name;
    }

    const hasCwd = patch.hasCwd === true || Object.hasOwn(patch, "cwd");
    if (hasCwd && patch.cwd !== undefined) {
      node.cwd = patch.cwd === null ? "" : trimmed(patch.cwd);
    }

    const hasCapabilities = patch.hasCapabilities === true || Object.hasOwn(patch, "cancellable");
    if (hasCapabilities && patch.cancellable !== undefined) {
      node.cancellable = patch.cancellable === true;
    }

    const hasState = patch.hasState === true || (typeof patch.status === "string" && patch.status !== "");
    if (hasState && typeof patch.status === "string" && patch.status !== "") {
      node.status = patch.status;
      if (patch.status === "running") {
        node.error = "";
      } else if (trimmed(patch.error) !== "") {
        node.error = trimmed(patch.error);
      }
    }

    this.ensureMirror(node);
    if (isTerminalNodeStatus(node.status)) this.#pruneCompletedNodes();
    return node;
  }

  /**
   * Explicit 1:1 link between a parent toolCallId and an ACP child sessionId
   * (from ACP v2 `tool_call.content` `{ type: "session", sessionId }`).
   * If two separate nodes already existed (out-of-order delivery), merge them into
   * the primary node so both indexes resolve to the same mirror.
   */
  linkToolToSession(parentToolCallId, acpSessionId, info = {}) {
    const tid = trimmed(parentToolCallId);
    const sid = trimmed(acpSessionId);
    if (tid === "" || sid === "") return null;
    if (this.rootSessionId !== "" && sid === this.rootSessionId) return null;

    const byTool = this.byToolCallId.get(tid);
    const bySess = this.bySessionId.get(sid);

    if (byTool && bySess && byTool === bySess) {
      this.#patchMeta(byTool, info);
      return byTool;
    }
    if (byTool && bySess) {
      const bySessHasActivity = Boolean(
        bySess.mirror && typeof bySess.mirror.hasActivity === "function" && bySess.mirror.hasActivity()
      );
      const byToolHasActivity = Boolean(
        byTool.mirror && typeof byTool.mirror.hasActivity === "function" && byTool.mirror.hasActivity()
      );
      const keep = bySess.mirror && (!byTool.mirror || bySessHasActivity || !byToolHasActivity)
        ? bySess
        : byTool;
      const drop = keep === byTool ? bySess : byTool;
      const prevKeepTid = trimmed(keep.parentToolCallId);
      const prevKeepSid = trimmed(keep.acpSessionId);
      if (prevKeepTid !== "" && prevKeepTid !== tid && this.byToolCallId.get(prevKeepTid) === keep) {
        this.byToolCallId.delete(prevKeepTid);
      }
      if (prevKeepSid !== "" && prevKeepSid !== sid && this.bySessionId.get(prevKeepSid) === keep) {
        this.bySessionId.delete(prevKeepSid);
      }
      keep.parentToolCallId = tid;
      keep.acpSessionId = sid;
      if (drop.parentSessionId && !keep.parentSessionId && !this.#wouldCreateCycle(sid, drop.parentSessionId, this.rootSessionId)) {
        keep.parentSessionId = drop.parentSessionId;
      }
      if (drop.status && (!keep.status || (!isTerminalNodeStatus(keep.status) && isTerminalNodeStatus(drop.status)))) {
        keep.status = drop.status;
      }
      if (drop.summary && !keep.summary) keep.summary = drop.summary;
      if (drop.error && !keep.error) keep.error = drop.error;
      if (drop.cwd && !keep.cwd) keep.cwd = drop.cwd;
      if (drop.cancellable) keep.cancellable = true;
      if (drop.asyncPending && !isTerminalNodeStatus(keep.status)) keep.asyncPending = true;
      if (drop.lastTodoSnapshot && !keep.lastTodoSnapshot) keep.lastTodoSnapshot = drop.lastTodoSnapshot;
      if (drop.taskBoard && !keep.taskBoard) keep.taskBoard = drop.taskBoard;
      if (drop.name && drop.name !== keep.name && this.usedNames && typeof this.usedNames.delete === "function") {
        this.usedNames.delete(drop.name);
      }
      if (drop.tools && drop.tools.tracks && drop.tools.tracks.size > 0) {
        for (const [callId, track] of [...drop.tools.tracks.entries()]) {
          if (keep.tools && keep.tools.tracks && !keep.tools.tracks.has(callId)) {
            keep.tools.tracks.set(callId, track);
            drop.tools.tracks.delete(callId);
          }
        }
        if (drop.tools.tracks.size > 0) {
          drop.tools.finalizeAll({ cancelled: false, failed: false });
        }
      }
      const dropLabel = drop.label && drop.label !== drop.name ? drop.label : "";
      this.#patchMeta(keep, {
        ...(drop.title ? { title: drop.title } : {}),
        ...(drop.description ? { description: drop.description } : {}),
        ...(dropLabel !== "" ? { label: dropLabel } : {}),
        ...(drop.prompt ? { prompt: drop.prompt } : {}),
        ...(drop.cwd ? { cwd: drop.cwd } : {})
      });
      this.#patchMeta(keep, info);
      for (const [k, v] of this.bySessionId.entries()) {
        if (v === drop) this.bySessionId.set(k, keep);
      }
      for (const [k, v] of this.byToolCallId.entries()) {
        if (v === drop) this.byToolCallId.set(k, keep);
      }
      this.bySessionId.set(sid, keep);
      this.byToolCallId.set(tid, keep);
      this.nodes.delete(drop);
      if (drop.mirror && drop.mirror !== keep.mirror && typeof drop.mirror.close === "function") {
        drop.mirror.close({ cancelled: false }).catch(() => {});
      }
      this.ensureMirror(keep);
      return keep;
    }

    const node = byTool || bySess || this.#createNode({
      parentToolCallId: tid,
      acpSessionId: sid,
      name: info.name,
      label: info.label,
      prompt: info.prompt,
      cwd: info.cwd
    });
    const prevTid = trimmed(node.parentToolCallId);
    const prevSid = trimmed(node.acpSessionId);
    if (prevTid !== "" && prevTid !== tid && this.byToolCallId.get(prevTid) === node) {
      this.byToolCallId.delete(prevTid);
    }
    if (prevSid !== "" && prevSid !== sid && this.bySessionId.get(prevSid) === node) {
      this.bySessionId.delete(prevSid);
    }
    node.parentToolCallId = tid;
    node.acpSessionId = sid;
    this.byToolCallId.set(tid, node);
    this.bySessionId.set(sid, node);
    this.#patchMeta(node, info);
    this.ensureMirror(node);
    return node;
  }

  /**
   * Link an ACP child sessionId to a unique unlinked parent subagent tool call
   * whose prompt matches the child's initial `user_message_chunk` verbatim
   * (e.g. Grok ACP v1 `spawn_subagent`). Never guesses on ambiguity.
   */
  linkSessionByExactPrompt(acpSessionId, promptText, rootSessionId = this.rootSessionId) {
    const sid = trimmed(acpSessionId);
    const rootSid = trimmed(rootSessionId) || this.rootSessionId;
    if (sid === "" || (rootSid !== "" && sid === rootSid)) return null;
    const existing = this.bySessionId.get(sid);
    if (existing) return existing;
    const needle = trimmed(promptText);
    if (needle === "") return null;
    const matches = [];
    for (const node of this.nodes) {
      if (node.acpSessionId === "" && node.parentToolCallId !== "" && trimmed(node.prompt) === needle) {
        matches.push(node);
      }
    }
    if (matches.length !== 1) return null;
    return this.linkToolToSession(matches[0].parentToolCallId, sid);
  }

  /**
   * Resolve the strict owner of an incoming event.
   * Returns `{ kind: "child", node }` ONLY when an explicit childSessionId or
   * parentToolCallId is present; otherwise returns `{ kind: "root" }`.
   */
  resolveOwner(event, rootSessionId = this.rootSessionId) {
    if (!event || typeof event !== "object") return { kind: "root" };
    const rootSid = trimmed(rootSessionId) || this.rootSessionId;

    // 1. Explicit ACP v2 child sessionId (different from rootSessionId).
    const sid = trimmed(event.sessionId);
    if (sid !== "" && rootSid !== "" && sid !== rootSid) {
      const node = this.ensureForSession(sid, { rootSessionId: rootSid });
      return node ? { kind: "child", node } : { kind: "root" };
    }

    // 2. Explicit v1 `_meta.parentToolCallId` / `parentToolUseId`.
    const parentCallId = trimmed(event.parentToolCallId);
    if (parentCallId !== "") {
      const node = this.ensureForToolCall(parentCallId);
      return node ? { kind: "child", node } : { kind: "root" };
    }

    // 3. No explicit child attribution -> always belongs to root.
    return { kind: "root" };
  }

  /**
   * Human-readable context prefix when a permission/elicitation prompt originates
   * from a child session.
   */
  labelForSession(sessionId, rootSessionId = this.rootSessionId) {
    const sid = trimmed(sessionId);
    const rootSid = trimmed(rootSessionId) || this.rootSessionId;
    if (sid === "" || sid === rootSid) return "";
    const node = this.bySessionId.get(sid);
    return node ? (node.label || node.name) : "";
  }

  allNodes() {
    return [...this.nodes];
  }

  /**
   * End a child node's current turn, pruning settled tool outputs and bounding
   * completed historical nodes.
   */
  endTurn(node, { text, failed = false, cancelled = false } = {}) {
    if (!node) return;
    node.asyncPending = false;
    if (node.tools) {
      node.tools.finalizeAll({
        failed: failed || node.status === "failed",
        cancelled: cancelled || node.status === "cancelled"
      });
      node.tools.pruneSettled();
    }
    if (node.mirror && typeof node.mirror.endTurn === "function") {
      node.mirror.endTurn({
        text: text !== undefined ? text : node.summary,
        failed: failed || node.status === "failed",
        cancelled: cancelled || node.status === "cancelled"
      });
    }
    this.#pruneCompletedNodes();
  }

  /**
   * T3-style process-crash / cancellation cleanup: mark all still-running subagents
   * and their open tools terminal without sealing the router.
   */
  terminalizeRunning({ failed = true, cancelled = false, error = "" } = {}) {
    const errText = trimmed(error);
    for (const node of this.nodes) {
      node.asyncPending = false;
      if (node.status === "running") {
        node.status = cancelled ? "cancelled" : (failed ? "failed" : "done");
        if (errText !== "" && !node.error) node.error = errText;
      }
      if (node.tools) {
        node.tools.pruneSettled();
        node.tools.finalizeAll({ failed, cancelled });
        node.tools.pruneSettled({ keep: CRASH_RETAINED_TOOLS });
      }
      if (node.mirror && typeof node.mirror.endTurn === "function") {
        node.mirror.endTurn({
          text: errText || node.summary,
          failed: failed || node.status === "failed",
          cancelled: cancelled || node.status === "cancelled"
        });
      }
    }
    this.#pruneCompletedNodes();
  }

  /**
   * Durably flush all mirrors without closing their file handles (used between turns
   * when this router is shared across a DSH session).
   */
  async flushAll() {
    const jobs = [];
    for (const node of this.nodes) {
      if (node.mirror && typeof node.mirror.flush === "function") {
        jobs.push(node.mirror.flush());
      }
    }
    if (jobs.length > 0) await Promise.allSettled(jobs);
  }

  /**
   * Finalize and seal every mirrored child session (used on DSH session release/dispose
   * or standalone TurnMachine cleanup).
   */
  async closeAll({ failed = false, cancelled = false } = {}) {
    const jobs = [];
    for (const node of this.nodes) {
      if (node.tools) {
        node.tools.finalizeAll({ failed, cancelled });
        node.tools.pruneSettled();
      }
      if (node.mirror && typeof node.mirror.close === "function") {
        jobs.push(node.mirror.close({
          text: node.summary,
          failed: failed || node.status === "failed",
          cancelled: cancelled || node.status === "cancelled"
        }));
      }
    }
    if (jobs.length > 0) await Promise.allSettled(jobs);
  }

  #patchMeta(node, info) {
    if (!info || typeof info !== "object") return;
    const mutable = !node.mirror;
    const title = trimmed(info.title);
    if (title !== "" && (mutable || node.title === "")) node.title = title;
    const desc = trimmed(info.description);
    if (desc !== "" && (mutable || node.description === "")) node.description = desc;
    const label = trimmed(info.label);
    if (label !== "" && (mutable || node.label === "" || node.label === node.name)) {
      node.label = label;
    } else if (node.label === "" || node.label === node.name) {
      this.#recomputeLabel(node);
    }
    const prompt = trimmed(info.prompt);
    if (prompt !== "" && (mutable || node.prompt === "")) {
      node.prompt = prompt;
    }
    const cwd = trimmed(info.cwd);
    if (cwd !== "" && (mutable || node.cwd === "")) {
      node.cwd = cwd;
    }
  }
}
