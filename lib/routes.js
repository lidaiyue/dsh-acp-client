/**
 * Same-origin HTTP route exposing configured ACP agent metadata to the web client.
 */

import { listAgents } from "./agents.js";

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

function hostnameOfHost(host) {
  const raw = String(host || "").trim().toLowerCase();
  if (raw === "" || raw.includes("@") || raw.includes("/") || raw.includes("?") || raw.includes("#")) return "";
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    if (end === -1) return "";
    const rest = raw.slice(end + 1);
    if (rest !== "" && !/^:\d+$/.test(rest)) return "";
    return raw.slice(0, end + 1);
  }
  const colon = raw.lastIndexOf(":");
  if (colon === -1) return raw;
  if (!/^\d+$/.test(raw.slice(colon + 1))) return "";
  return raw.slice(0, colon);
}

function portOfHost(host) {
  const raw = String(host || "").trim().toLowerCase();
  if (raw === "" || raw.includes("@") || raw.includes("/") || raw.includes("?") || raw.includes("#")) return "";
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    if (end === -1) return "";
    const rest = raw.slice(end + 1);
    return /^:\d+$/.test(rest) ? rest.slice(1) : "";
  }
  const colon = raw.lastIndexOf(":");
  if (colon === -1) return "";
  return /^\d+$/.test(raw.slice(colon + 1)) ? raw.slice(colon + 1) : "";
}

export function isSameOrigin(req) {
  const origin = req && req.headers && (req.headers.origin || req.headers.Origin);
  if (origin === undefined || origin === "") return true;
  let parsed;
  try { parsed = new URL(String(origin)); } catch { return false; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const host = req.headers.host || req.headers.Host || "";
  const requestHost = hostnameOfHost(host);
  const requestPort = portOfHost(host);
  const originPort = parsed.port !== "" ? parsed.port : (parsed.protocol === "https:" ? "443" : "80");
  const implicit = requestPort === "" ? (parsed.protocol === "https:" ? "443" : "80") : requestPort;
  return parsed.hostname.toLowerCase() === requestHost && originPort === implicit;
}

function isCrossSite(req) {
  const site = String((req.headers && req.headers["sec-fetch-site"]) || "").toLowerCase();
  return site.split(",").map((part) => part.trim()).includes("cross-site");
}

export function createAgentsRoute() {
  return async function handleAgentsRoute(req, res) {
    if (req.method !== "GET") {
      json(res, 405, { ok: false, reason: "method" });
      return;
    }
    if (!isSameOrigin(req) || isCrossSite(req)) {
      json(res, 403, { ok: false, reason: "origin" });
      return;
    }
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
