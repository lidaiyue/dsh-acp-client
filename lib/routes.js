/**
 * Same-origin HTTP route exposing configured ACP agent metadata to the web client.
 */

import { listAgents } from "./agents.js";
import { applyTrustDecision, loopbackRequest } from "./request-trust.js";

export const AGENTS_PATH = "/plugins/dsh-acp-client/agents";

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload)
  });
  res.end(payload);
}

/** Tight loopback same-origin check used when no connection fence is mounted. */
export const isSameOrigin = loopbackRequest;

export function createAgentsRoute(ctx) {
  return async function handleAgentsRoute(req, res) {
    if (req.method !== "GET") {
      json(res, 405, { ok: false, reason: "method" });
      return;
    }
    if (!applyTrustDecision(req, res, ctx, json)) return;
    json(res, 200, {
      ok: true,
      agents: listAgents().map((agent) => ({
        id: agent.id,
        provider: agent.provider,
        name: agent.name
      }))
    });
  };
}
