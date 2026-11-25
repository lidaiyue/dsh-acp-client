/**
 * Same-origin HTTP route that forwards a tool-card permission choice
 * to the in-process permission bridge.
 */

import { answerPermission } from "./permission-bridge.js";

export const PERMISSION_PATH = "/plugins/dsh-acp-client/permission";
export const ELICITATION_PATH = "/plugins/dsh-acp-client/elicitation";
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

export async function handlePermissionRoute(req, res) {
  if (req.method !== "POST") {
    json(res, 405, { ok: false, reason: "method" });
    return;
  }
  if (!isSameOrigin(req)) {
    json(res, 403, { ok: false, reason: "origin" });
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
