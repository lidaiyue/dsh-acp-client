/**
 * Loopback-fenced HTTP route exposing configured ACP agent metadata to the web client.
 */

import { listAgents } from "./agents.js";

export const AGENTS_PATH = "/plugins/dsh-acp-client/agents";

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1"]);
const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const TRUSTED_FETCH_SITES = new Set(["same-origin", "none"]);
const SAFE_METHODS = new Set(["GET", "HEAD"]);

function canonicalHost(v) {
  const raw = String(v ?? "").trim().toLowerCase();
  return raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
}

function splitHostHeader(host) {
  const raw = String(host || "").trim().toLowerCase();
  if (raw === "" || raw.includes("@") || raw.includes("/") || raw.includes("?") || raw.includes("#")) {
    return { name: "", port: "" };
  }
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    if (end === -1) return { name: "", port: "" };
    const rest = raw.slice(end + 1);
    if (rest !== "" && !/^:\d+$/.test(rest)) return { name: "", port: "" };
    return { name: raw.slice(1, end), port: rest ? rest.slice(1) : "" };
  }
  const colon = raw.lastIndexOf(":");
  if (colon === -1) return { name: raw, port: "" };
  if (!/^\d+$/.test(raw.slice(colon + 1))) return { name: "", port: "" };
  return { name: raw.slice(0, colon), port: raw.slice(colon + 1) };
}

function fetchSiteAllowed(value) {
  if (value === undefined || String(value).trim() === "") return true;
  const parts = String(value).toLowerCase().split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.some((p) => p === "cross-site" || p === "same-site")) return false;
  return parts.every((p) => TRUSTED_FETCH_SITES.has(p));
}

export function loopbackRequest(req) {
  const headers = (req && req.headers) || {};
  const host = headers.host || headers.Host;
  const origin = headers.origin || headers.Origin;
  const fetchSite = headers["sec-fetch-site"];
  const parsedHost = splitHostHeader(host);
  if (!LOOPBACK_HOSTNAMES.has(parsedHost.name)) return false;

  const remote = req && req.socket && req.socket.remoteAddress;
  if (typeof remote === "string" && remote.trim() !== "" && !LOOPBACK_ADDRESSES.has(remote.trim().toLowerCase())) {
    return false;
  }
  if (!fetchSiteAllowed(fetchSite)) return false;

  if (typeof origin === "string" && origin.trim() !== "") {
    let url;
    try { url = new URL(origin.trim()); } catch { return false; }
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const oHost = canonicalHost(url.hostname);
    if (!LOOPBACK_HOSTNAMES.has(oHost) || oHost !== parsedHost.name) return false;
    const defPort = url.protocol === "https:" ? "443" : "80";
    return (url.port || defPort) === (parsedHost.port || defPort);
  }

  const method = typeof (req && req.method) === "string" ? req.method.toUpperCase() : "";
  return SAFE_METHODS.has(method) && fetchSite !== undefined && String(fetchSite).trim() !== "" && fetchSiteAllowed(fetchSite);
}

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload)
  });
  res.end(payload);
}

function checkTrust(req, res, ctx) {
  if (ctx && typeof ctx.get === "function") {
    try {
      const conn = ctx.get("connection");
      if (conn && typeof conn.requestRejection === "function") {
        const rej = conn.requestRejection(req);
        if (rej === undefined) return true;
        res.writeHead(rej);
        res.end(rej === 401 ? "unauthorized" : "forbidden");
        return false;
      }
    } catch {}
  }
  if (loopbackRequest(req)) return true;
  json(res, 403, { error: "request-not-trusted" });
  return false;
}

export function createAgentsRoute(ctx, config = {}) {
  return async function handleAgentsRoute(req, res) {
    if (req.method !== "GET") {
      json(res, 405, { ok: false, reason: "method" });
      return;
    }
    if (!checkTrust(req, res, ctx)) return;
    json(res, 200, {
      ok: true,
      agents: listAgents(config).map((a) => ({ id: a.id, provider: a.provider, name: a.name }))
    });
  };
}
