/**
 * Same-origin HTTP route that forwards a tool-card permission choice
 * to the in-process permission bridge.
 */

import { listAgents } from "./agents.js";
import { answerPermission } from "./permission-bridge.js";

export const PERMISSION_PATH = "/plugins/dsh-acp-client/permission";
export const ELICITATION_PATH = "/plugins/dsh-acp-client/elicitation";
export const MODE_PATH = "/plugins/dsh-acp-client/mode";
export const AGENTS_PATH = "/plugins/dsh-acp-client/agents";
export const MAX_BODY = 64 * 1024;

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

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) {
        cleanup();
        reject(Object.assign(new Error("payload too large"), { code: "payload-too-large" }));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
    };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}

/** Browsers label cross-site requests and pages cannot forge the header. */
function isCrossSite(req) {
  const site = String((req.headers && req.headers["sec-fetch-site"]) || "").toLowerCase();
  return site.split(",").map((part) => part.trim()).includes("cross-site");
}

// The three media types a cross-site `fetch` or form post can send without a
// preflight. A JSON body is impossible without one, so refusing these keeps the
// route out of reach of a page that somehow reaches it without an Origin.
const SIMPLE_MEDIA_TYPES = new Set(["text/plain", "application/x-www-form-urlencoded", "multipart/form-data"]);

export async function handlePermissionRoute(req, res) {
  if (req.method !== "POST") {
    json(res, 405, { ok: false, reason: "method" });
    return;
  }
  if (!isSameOrigin(req) || isCrossSite(req)) {
    json(res, 403, { ok: false, reason: "origin" });
    return;
  }
  const mediaType = String((req.headers && req.headers["content-type"]) || "").split(";", 1)[0].trim().toLowerCase();
  if (SIMPLE_MEDIA_TYPES.has(mediaType)) {
    json(res, 415, { ok: false, reason: "media-type" });
    return;
  }
  let raw;
  try {
    raw = await readBody(req);
  } catch (err) {
    json(res, err && err.code === "payload-too-large" ? 413 : 400, { ok: false, reason: "body" });
    return;
  }
  let payload;
  try {
    payload = raw.length === 0 ? {} : JSON.parse(raw.toString("utf8"));
  } catch {
    json(res, 400, { ok: false, reason: "json" });
    return;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    json(res, 400, { ok: false, reason: "json" });
    return;
  }
  const id = payload.id;
  const result = answerPermission(id, {
    optionId: payload.optionId,
    decision: payload.decision,
    answers: payload.answers,
    reply: payload.reply
  });
  json(res, result.ok ? 200 : (result.reason === "missing" ? 404 : 400), result);
}

export async function handleElicitationRoute(req, res) {
  return handlePermissionRoute(req, res);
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

export function createModeRoute({ director, catalogs } = {}) {
  return async function handleModeRoute(req, res) {
    if (!isSameOrigin(req) || isCrossSite(req)) {
      json(res, 403, { ok: false, reason: "origin" });
      return;
    }
    if (req.method === "GET") {
      let url;
      try {
        url = new URL(req.url || MODE_PATH, "http://localhost");
      } catch {
        json(res, 400, { ok: false, reason: "url" });
        return;
      }
      const sessionId = (url.searchParams.get("sessionId") || "").trim();
      const agentId = (url.searchParams.get("agentId") || "").trim();
      if (agentId === "") {
        json(res, 400, { ok: false, reason: "agent-required" });
        return;
      }
      const catalog = catalogs && typeof catalogs.get === "function" ? catalogs.get(agentId) : undefined;
      if (catalog && typeof catalog.scheduleRefresh === "function") {
        try { catalog.scheduleRefresh(); } catch {}
      }
      const mode = director && typeof director.modeInfo === "function"
        ? director.modeInfo(sessionId, agentId, catalog)
        : null;
      json(res, 200, { ok: true, mode });
      return;
    }
    if (req.method !== "POST") {
      json(res, 405, { ok: false, reason: "method" });
      return;
    }
    const mediaType = String((req.headers && req.headers["content-type"]) || "").split(";", 1)[0].trim().toLowerCase();
    if (SIMPLE_MEDIA_TYPES.has(mediaType)) {
      json(res, 415, { ok: false, reason: "media-type" });
      return;
    }
    let raw;
    try {
      raw = await readBody(req);
    } catch (err) {
      json(res, err && err.code === "payload-too-large" ? 413 : 400, { ok: false, reason: "body" });
      return;
    }
    let payload;
    try {
      payload = raw.length === 0 ? {} : JSON.parse(raw.toString("utf8"));
    } catch {
      json(res, 400, { ok: false, reason: "json" });
      return;
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      json(res, 400, { ok: false, reason: "json" });
      return;
    }
    const sessionId = typeof payload.sessionId === "string" ? payload.sessionId.trim() : "";
    const agentId = typeof payload.agentId === "string" ? payload.agentId.trim() : "";
    const modeId = typeof payload.modeId === "string" ? payload.modeId.trim() : "";
    if (agentId === "" || modeId === "") {
      json(res, 400, { ok: false, reason: "invalid" });
      return;
    }
    try {
      if (director && typeof director.setModeFor === "function") {
        await director.setModeFor(sessionId, agentId, modeId);
      }
      const catalog = catalogs && typeof catalogs.get === "function" ? catalogs.get(agentId) : undefined;
      const mode = director && typeof director.modeInfo === "function"
        ? director.modeInfo(sessionId, agentId, catalog)
        : null;
      json(res, 200, { ok: true, mode });
    } catch (err) {
      json(res, 500, { ok: false, reason: err && err.message ? String(err.message) : "failed" });
    }
  };
}
