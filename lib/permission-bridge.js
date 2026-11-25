/**
 * In-process broker between an ACP connection's permission overlay and streamTurn.
 *
 * T3 Code answers `session/request_permission` on the connection that received
 * the JSON-RPC request (`effect-acp` request id, `provider-acp`
 * `pendingRuntimeRequests`). This map is that table for the browser POST.
 * The public id is minted by the connection (`<connectionId>:perm:<rpcId>`),
 * so two conversations never share `perm-1`. A second wait on an id that is
 * already live observes the same answer; it does not cancel the first request.
 * The client does not keep an allow-always whitelist — it only forwards the
 * option the agent offered.
 */

const waiters = new Map();

function keyOf(id) {
  return id === undefined || id === null ? "" : String(id);
}

function abortable(promise, signal) {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.resolve({ decision: "cancelled" });
  return new Promise((resolve) => {
    const onAbort = () => resolve({ decision: "cancelled" });
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then((value) => {
      try { signal.removeEventListener("abort", onAbort); } catch {}
      resolve(value);
    });
  });
}

export function resetPermissionBridge() {
  for (const entry of waiters.values()) {
    try { entry.settle({ decision: "cancelled", reason: "reset" }); } catch {}
  }
  waiters.clear();
}

export function pendingPermissionIds() {
  return [...waiters.keys()];
}

export function pendingPermission(id) {
  return waiters.get(keyOf(id));
}

/**
 * Resolve a waiting overlay, if one is still open.
 * @returns {{ ok: boolean, reason?: string }}
 */
export function answerPermission(id, payload = {}) {
  const key = keyOf(id);
  if (key === "") return { ok: false, reason: "missing" };
  const entry = waiters.get(key);
  if (entry === undefined) return { ok: false, reason: "missing" };
  const optionId = typeof payload.optionId === "string" ? payload.optionId.trim() : "";
  const decision = typeof payload.decision === "string" ? payload.decision.trim() : "";
  const answers = payload.answers && typeof payload.answers === "object" ? payload.answers : undefined;
  const reply = typeof payload.reply === "string" ? payload.reply : undefined;
  if (optionId === "" && decision === "" && answers === undefined && reply === undefined) return { ok: false, reason: "invalid" };
  const value = {};
  if (optionId !== "") value.optionId = optionId;
  if (decision !== "") value.decision = decision;
  if (answers !== undefined) value.answers = answers;
  if (reply !== undefined) value.reply = reply;
  try { entry.settle(value); } catch { return { ok: false, reason: "settled" }; }
  return { ok: true };
}

export function cancelPermission(id, reason = "cancelled") {
  const key = keyOf(id);
  const entry = waiters.get(key);
  if (entry === undefined) return { ok: false, reason: "missing" };
  try { entry.settle({ decision: "cancelled", reason }); } catch { return { ok: false, reason: "settled" }; }
  return { ok: true };
}

export function waitForPermissionAnswer(event, signal) {
  const id = event && event.id !== undefined && event.id !== null ? String(event.id) : "";
  if (id === "") return Promise.resolve({ decision: "reject" });
  if (signal !== undefined && signal.aborted) return Promise.resolve({ decision: "cancelled" });

  const previous = waiters.get(id);
  if (previous !== undefined) return abortable(previous.promise, signal);

  let settleFn;
  const promise = new Promise((resolve) => {
    let settled = false;
    settleFn = (value) => {
      if (settled) return;
      settled = true;
      waiters.delete(id);
      if (signal !== undefined) {
        try { signal.removeEventListener("abort", onAbort); } catch {}
      }
      resolve(value && typeof value === "object" ? value : { decision: "reject" });
    };
    const onAbort = () => settleFn({ decision: "cancelled" });
    if (signal !== undefined) signal.addEventListener("abort", onAbort, { once: true });
  });
  waiters.set(id, { settle: settleFn, event, promise });
  return promise;
}
