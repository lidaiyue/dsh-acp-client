/**
 * Loopback-fenced HTTP route exposing configured ACP agent metadata to the web client.
 */

import { isAbsolute, resolve } from "node:path";

import { isObject, redact, serviceOf, trimmed } from "../util.js";
import { agentById, listAgents } from "./agents.js";
import { presetOf, workspaceOf } from "./preset.js";

export const AGENTS_PATH = "/plugins/dsh-acp-client/agents";
export const PRESETS_PATH = "/plugins/dsh-acp-client/presets";
export const COMMANDS_PATH = "/plugins/dsh-acp-client/commands";
export const PREWARM_PATH = "/plugins/dsh-acp-client/prewarm";
export const MODELS_REFRESH_PATH = "/plugins/dsh-acp-client/models/refresh";
export const LIVE_STATS_PATH = "/plugins/dsh-acp-client/live-stats";
export const UPDATES_PATH = "/plugins/dsh-acp-client/updates";
export const UPDATES_CHECK_PATH = "/plugins/dsh-acp-client/updates/check";
export const UPDATES_APPLY_PATH = "/plugins/dsh-acp-client/updates/apply";

const MAX_JSON_BODY_BYTES = 16 * 1024;
const JSON_BODY_TIMEOUT_MS = 10_000;
const MAX_CWD_LENGTH = 1024;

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
  if (parts.length === 0) return false;
  if (parts.some((p) => p === "cross-site" || p === "same-site")) return false;
  return parts.every((p) => TRUSTED_FETCH_SITES.has(p));
}

export function loopbackRequest(req) {
  const headers = (req && req.headers) || {};
  const host = headers.host || headers.Host;
  const origin = headers.origin || headers.Origin;
  const fetchSite = headers["sec-fetch-site"] || headers["Sec-Fetch-Site"];
  const parsedHost = splitHostHeader(host);
  if (!LOOPBACK_HOSTNAMES.has(parsedHost.name)) return false;

  const remote = req && req.socket && req.socket.remoteAddress;
  if (typeof remote !== "string" || remote.trim() === "" || !LOOPBACK_ADDRESSES.has(remote.trim().toLowerCase())) {
    return false;
  }
  if (!fetchSiteAllowed(fetchSite)) return false;

  if (typeof origin === "string" && origin.trim() !== "") {
    let url;
    try { url = new URL(origin.trim()); } catch { return false; }
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const isHttps = Boolean(req && req.socket && req.socket.encrypted);
    const expectedProto = isHttps ? "https:" : "http:";
    if (url.protocol !== expectedProto) return false;
    const oHost = canonicalHost(url.hostname);
    if (!LOOPBACK_HOSTNAMES.has(oHost) || oHost !== parsedHost.name) return false;
    const originPort = url.port || (url.protocol === "https:" ? "443" : "80");
    const expectedPort = parsedHost.port !== "" ? parsedHost.port : (isHttps ? "443" : "80");
    return originPort === expectedPort;
  }

  const method = typeof (req && req.method) === "string" ? req.method.toUpperCase() : "";
  return SAFE_METHODS.has(method) && fetchSite !== undefined && String(fetchSite).trim() !== "" && fetchSiteAllowed(fetchSite);
}

export function json(res, status, body, extraHeaders) {
  if (!res || res.headersSent || res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Length": Buffer.byteLength(payload),
    ...(extraHeaders || {})
  });
  res.end(payload);
}

export function checkTrust(req, res, ctx, peer) {
  // DSH 0.3+ webServer enforces auth/source policy before invoking handlers and passes a live PeerScope.
  if (peer !== null && peer !== undefined && typeof peer === "object"
    && typeof peer.id === "string" && peer.id !== ""
    && peer.signal && peer.signal.aborted === false) {
    return true;
  }
  const deny = (status, reason) => {
    const hdrs = (req && req.headers) || {};
    try {
      console.warn(`[dsh-acp-client] checkTrust ${status} (${reason}) method=${req && req.method} host=${hdrs.host || hdrs.Host || ""} origin=${hdrs.origin || hdrs.Origin || ""} sfs=${hdrs["sec-fetch-site"] || ""} remote=${req && req.socket && req.socket.remoteAddress || ""}`);
    } catch {}
    if (status === 401 || status === 403 || status === 503) {
      json(res, status, { error: reason });
    } else {
      json(res, 403, { error: reason });
    }
    return false;
  };
  if (ctx && typeof ctx.get === "function") {
    let conn;
    try {
      conn = ctx.get("connection");
    } catch {
      return deny(403, "connection-service-error");
    }
    // 0.2 answers through requestRejection(), 0.3 through admit(); ask whichever
    // this runtime has before falling back to the loopback rule below.
    if (conn && typeof conn.requestRejection === "function") {
      try {
        const rej = conn.requestRejection(req);
        if (rej === undefined || rej === null || rej === false) return true;
        if (Number.isInteger(rej) && rej >= 400 && rej <= 599) {
          if (!res || res.headersSent || res.writableEnded || res.destroyed) return false;
          res.writeHead(rej);
          res.end(rej === 401 ? "unauthorized" : "forbidden");
          return false;
        }
        return deny(403, "request-rejected");
      } catch {
        return deny(403, "request-rejection-error");
      }
    }
    if (conn && typeof conn.admit === "function") {
      let admission;
      try {
        admission = conn.admit(req);
      } catch (err) {
        if (err instanceof Error && /^cannot get property "connection[.:]authentication" without inject$/.test(err.message)) {
          if (loopbackRequest(req)) return true;
          return deny(403, "request-not-trusted");
        }
        return deny(403, "admit-error");
      }
      if (admission !== null && typeof admission === "object") {
        if (admission.rejection === undefined || admission.rejection === null) return true;
        if (Number.isInteger(admission.rejection) && admission.rejection >= 400 && admission.rejection <= 599) {
          const rej = admission.rejection;
          if (!res || res.headersSent || res.writableEnded || res.destroyed) return false;
          res.writeHead(rej);
          res.end(rej === 401 ? "unauthorized" : "forbidden");
          return false;
        }
        return deny(403, "admit-invalid");
      }
    }
  }
  if (loopbackRequest(req)) return true;
  return deny(403, "request-not-trusted");
}

function assertJsonContentType(req) {
  const rawCt = req && req.headers && (req.headers["content-type"] || req.headers["Content-Type"]);
  if (typeof rawCt === "string" && rawCt.trim() !== "") {
    const mime = rawCt.split(";")[0].trim().toLowerCase();
    if (mime !== "application/json") {
      throw Object.assign(new Error("Content-Type must be application/json"), { status: 415, code: "UNSUPPORTED_MEDIA_TYPE" });
    }
  }
}

async function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES, timeoutMs = JSON_BODY_TIMEOUT_MS) {
  if (!req || typeof req !== "object") return {};
  if (typeof req[Symbol.asyncIterator] !== "function") {
    const body = isObject(req.body) ? req.body : {};
    if (Object.keys(body).length > 0) assertJsonContentType(req);
    return body;
  }
  assertJsonContentType(req);
  const chunks = [];
  let total = 0;
  let timedOut = false;
  let timer;

  const readPromise = (async () => {
    for await (const chunk of req) {
      if (timedOut) break;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      total += buf.length;
      if (total > maxBytes) {
        if (typeof req.pause === "function") {
          try { req.pause(); } catch {}
        }
        throw Object.assign(new Error("request body too large"), { status: 413, code: "PAYLOAD_TOO_LARGE" });
      }
      chunks.push(buf);
    }
  })();

  const timeoutPromise = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const err = Object.assign(new Error("request body timeout"), { status: 408, code: "REQUEST_TIMEOUT" });
      if (typeof req.destroy === "function") {
        try { req.destroy(err); } catch {}
      }
      reject(err);
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
  });

  try {
    await Promise.race([readPromise, timeoutPromise]);
  } catch (err) {
    readPromise.catch(() => {});
    throw err;
  } finally {
    clearTimeout(timer);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw === "") return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("invalid JSON body"), { status: 400, code: "INVALID_JSON" });
  }
  if (!isObject(parsed)) {
    throw Object.assign(new Error("JSON body must be an object"), { status: 400, code: "INVALID_JSON" });
  }
  return parsed;
}

function sendRouteError(res, err) {
  const status = err && Number.isInteger(err.status)
    ? err.status
    : (err && err.code === "INVALID_TARGET" ? 400 : (err && err.code === "BUSY" ? 409 : 500));
  const isServerError = status >= 500;
  const reason = isServerError
    ? "internal-error"
    : (err && typeof err.code === "string" ? err.code : "error").toLowerCase();
  const error = isServerError
    ? "internal-error"
    : redact(err && err.message ? err.message : String(err));
  if (isServerError) {
    console.error("[dsh-acp-client] route error:", redact(err && err.stack ? err.stack : String(err)));
  }
  if (!res || res.headersSent || res.writableEnded || res.destroyed) return;
  const closeConn = status === 413 || status === 408;
  json(res, status, { ok: false, reason, error }, closeConn ? { Connection: "close" } : undefined);
  if (closeConn && res && res.req) {
    const kill = () => {
      try { if (typeof res.req.destroy === "function") res.req.destroy(); } catch {}
    };
    if (typeof res.once === "function") res.once("finish", kill);
    else kill();
  }
}

export function createPresetsRoute(ctx) {
  return async function handlePresetsRoute(req, res, peer) {
    if (req.method !== "GET") {
      json(res, 405, { ok: false, reason: "method" });
      return;
    }
    if (!checkTrust(req, res, ctx, peer)) return;
    const service = serviceOf(ctx, "agentPresets");
    if (!service || typeof service.list !== "function") {
      json(res, 200, { ok: true, available: false, presets: [] });
      return;
    }
    try {
      const rows = await service.list();
      const presets = (Array.isArray(rows) ? rows : [])
        .filter((row) => row && typeof row === "object" && row.broken === undefined && typeof row.id === "string")
        .map((row) => ({
          id: row.id,
          ...(typeof row.name === "string" && row.name !== "" ? { name: row.name } : {}),
          ...(typeof row.order === "number" ? { order: row.order } : {})
        }));
      json(res, 200, { ok: true, available: true, presets });
    } catch {
      json(res, 200, { ok: true, available: false, presets: [] });
    }
  };
}

export function createAgentsRoute(ctx, config = {}) {
  return async function handleAgentsRoute(req, res, peer) {
    if (req.method !== "GET") {
      json(res, 405, { ok: false, reason: "method" });
      return;
    }
    if (!checkTrust(req, res, ctx, peer)) return;
    json(res, 200, {
      ok: true,
      agents: listAgents(config).map((a) => ({ id: a.id, provider: a.provider, name: a.name }))
    });
  };
}

export function createLiveStatsRoute(ctx, turnRegistry) {
  return async function handleLiveStatsRoute(req, res, peer) {
    if (req.method !== "GET") {
      json(res, 405, { ok: false, reason: "method" });
      return;
    }
    if (!checkTrust(req, res, ctx, peer)) return;
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const sessionId = trimmed(url.searchParams.get("sessionId"));
      const stats = sessionId !== "" && turnRegistry && typeof turnRegistry.liveStats === "function"
        ? turnRegistry.liveStats(sessionId)
        : null;
      json(res, 200, { ok: true, stats });
    } catch (err) {
      sendRouteError(res, err);
    }
  };
}

function normalizeSafeCwd(raw) {
  const s = trimmed(raw);
  if (s === "" || s.length > MAX_CWD_LENGTH) return "";
  if (/[\u0000-\u001f\u007f]/.test(s)) return "";
  if (!isAbsolute(s)) return "";
  return resolve(s);
}

function knownWorkspaces(agentsSvc) {
  if (!agentsSvc) return null;
  const listFn = typeof agentsSvc.list === "function"
    ? () => agentsSvc.list()
    : (typeof agentsSvc.values === "function" ? () => [...agentsSvc.values()] : null);
  if (!listFn) return null;
  try {
    const rows = listFn();
    if (!Array.isArray(rows)) return null;
    const dirs = new Set();
    for (const row of rows) {
      const dir = normalizeSafeCwd(workspaceOf(row));
      if (dir !== "") dirs.add(dir);
    }
    return dirs;
  } catch {
    return null;
  }
}

function collectKnownWorkspaces(agentsSvc, director) {
  const fromAgents = knownWorkspaces(agentsSvc);
  const dirs = fromAgents ? new Set(fromAgents) : new Set();
  if (director && director.hosts && typeof director.hosts.values === "function") {
    try {
      for (const host of director.hosts.values()) {
        const dir = normalizeSafeCwd(host && host.cwd);
        if (dir !== "") dirs.add(dir);
      }
    } catch {}
  }
  return dirs;
}

function hasLiveDirectorSession(director, sessionId, agentId) {
  if (sessionId === "" || !director || !director.hosts) return false;
  if (typeof director.hosts.has === "function" && agentId !== "" && director.hosts.has(`${sessionId}::${agentId}`)) {
    return true;
  }
  if (typeof director.hosts.values === "function") {
    try {
      for (const host of director.hosts.values()) {
        if (host && (String(host.dshSessionId || "") === sessionId || String(host.sessionId || "") === sessionId)) {
          return true;
        }
      }
    } catch {}
  }
  if (typeof director.hosts.keys === "function") {
    try {
      const prefix = `${sessionId}::`;
      for (const key of director.hosts.keys()) {
        if (String(key).startsWith(prefix)) return true;
      }
    } catch {}
  }
  return false;
}

export function createCommandsRoute(ctx, { director, commandStore, config = {}, getAgents } = {}) {
  return async function handleCommandsRoute(req, res, peer) {
    if (req.method !== "GET") {
      json(res, 405, { ok: false, reason: "method" });
      return;
    }
    if (!checkTrust(req, res, ctx, peer)) return;
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const sessionId = trimmed(url.searchParams.get("sessionId"));
      const queryAgentId = trimmed(url.searchParams.get("agentId"));
      const queryCwd = trimmed(url.searchParams.get("cwd"));
      const refreshParam = trimmed(url.searchParams.get("refresh"));
      const forceParam = trimmed(url.searchParams.get("force"));
      const noWaitParam = trimmed(url.searchParams.get("noWait"));
      const waitRefresh = refreshParam === "1" || refreshParam === "true" || forceParam === "1" || forceParam === "true";
      const forceRefresh = forceParam === "1" || forceParam === "true";
      const noWait = noWaitParam === "1" || noWaitParam === "true";

      const agentsSvc = (typeof getAgents === "function" ? getAgents() : undefined) || serviceOf(ctx, "agents");
      let liveAgent;
      if (sessionId !== "") {
        if (agentsSvc && typeof agentsSvc.get === "function") {
          try { liveAgent = agentsSvc.get(sessionId); } catch {}
        }
      }
      const livePreset = liveAgent ? trimmed(presetOf(liveAgent, serviceOf(ctx, "agentPresets"))) : "";
      const liveCwd = liveAgent ? workspaceOf(liveAgent) : "";

      const resolvedId = (queryAgentId !== "" && agentById(queryAgentId, config))
        ? queryAgentId
        : livePreset;
      const agentDef = agentById(resolvedId, config);
      if (!agentDef) {
        json(res, 200, { ok: true, agentId: "", agentName: "", commands: [], source: "none", updatedAt: 0 });
        return;
      }

      let cwd = liveCwd;
      if (!cwd && queryCwd !== "") {
        const normalized = normalizeSafeCwd(queryCwd);
        if (normalized !== "") {
          const known = collectKnownWorkspaces(agentsSvc, director);
          if (known.has(normalized)) cwd = normalized;
        }
      }

      const verifiedSessionId = (liveAgent || hasLiveDirectorSession(director, sessionId, agentDef.id)) ? sessionId : "";

      if (!forceRefresh && director && typeof director.liveCommands === "function") {
        const live = director.liveCommands(sessionId, agentDef.id, cwd);
        if (Array.isArray(live)) {
          if (commandStore && typeof commandStore.record === "function") {
            commandStore.record({ sessionId: verifiedSessionId, agentId: agentDef.id, cwd, commands: live });
          }
          json(res, 200, {
            ok: true,
            agentId: agentDef.id,
            agentName: agentDef.name,
            commands: live,
            source: "live",
            updatedAt: Date.now()
          });
          return;
        }
      }

      if (!commandStore || typeof commandStore.get !== "function") {
        json(res, 200, { ok: true, agentId: agentDef.id, agentName: agentDef.name, commands: [], source: "none", updatedAt: 0 });
        return;
      }

      const cached = commandStore.get({ sessionId, agentId: agentDef.id, cwd });
      if (!forceRefresh && cached.commands !== null && !cached.stale) {
        json(res, 200, {
          ok: true,
          agentId: agentDef.id,
          agentName: agentDef.name,
          commands: cached.commands,
          source: cached.source,
          updatedAt: cached.updatedAt
        });
        return;
      }

      if (!waitRefresh && cached.commands !== null) {
        if (typeof commandStore.scheduleRefresh === "function") {
          commandStore.scheduleRefresh({ agentId: agentDef.id, cwd, sessionId: verifiedSessionId });
        }
        json(res, 200, {
          ok: true,
          agentId: agentDef.id,
          agentName: agentDef.name,
          commands: cached.commands,
          source: cached.source,
          updatedAt: cached.updatedAt
        });
        return;
      }

      if (noWait && !waitRefresh && cached.commands === null) {
        if (typeof commandStore.scheduleRefresh === "function") {
          commandStore.scheduleRefresh({ agentId: agentDef.id, cwd, sessionId: verifiedSessionId });
        }
        json(res, 200, {
          ok: true,
          agentId: agentDef.id,
          agentName: agentDef.name,
          commands: [],
          source: "none",
          updatedAt: 0
        });
        return;
      }

      if (typeof commandStore.refresh === "function") {
        const refreshed = await commandStore.refresh({ agentId: agentDef.id, cwd, force: forceRefresh, sessionId: verifiedSessionId });
        json(res, 200, {
          ok: true,
          agentId: agentDef.id,
          agentName: agentDef.name,
          commands: Array.isArray(refreshed && refreshed.commands) ? refreshed.commands : [],
          source: (refreshed && refreshed.source) || "none",
          updatedAt: (refreshed && refreshed.updatedAt) || 0
        });
        return;
      }

      json(res, 200, {
        ok: true,
        agentId: agentDef.id,
        agentName: agentDef.name,
        commands: cached.commands || [],
        source: cached.source,
        updatedAt: cached.updatedAt
      });
    } catch (err) {
      sendRouteError(res, err);
    }
  };
}

export function createPrewarmRoute(ctx, { director, config = {}, getAgents } = {}) {
  return async function handlePrewarmRoute(req, res, peer) {
    if (req.method !== "POST") {
      json(res, 405, { ok: false, reason: "method" });
      return;
    }
    if (!checkTrust(req, res, ctx, peer)) return;
    try {
      const body = await readJsonBody(req);
      const sessionId = trimmed(body.sessionId);
      const bodyAgentId = trimmed(body.agentId);
      const bodyCwd = trimmed(body.cwd);
      if (sessionId === "") {
        json(res, 400, { ok: false, reason: "missing-session", error: "sessionId is required" });
        return;
      }
      const agentsSvc = (typeof getAgents === "function" ? getAgents() : undefined) || serviceOf(ctx, "agents");
      let liveAgent;
      if (agentsSvc && typeof agentsSvc.get === "function") {
        try { liveAgent = agentsSvc.get(sessionId); } catch {}
      }
      if (!liveAgent && !hasLiveDirectorSession(director, sessionId, bodyAgentId)) {
        json(res, 404, { ok: false, started: false, reason: "unknown-session", error: "session not found" });
        return;
      }
      if (liveAgent) {
        const header = liveAgent.session && liveAgent.session.header;
        if (header && (header.origin === "subagent" || Number(header.delegationDepth) > 0)) {
          json(res, 200, { ok: true, started: false, reason: "subagent" });
          return;
        }
      }
      const livePreset = liveAgent ? trimmed(presetOf(liveAgent, serviceOf(ctx, "agentPresets"))) : "";
      const resolvedId = (bodyAgentId !== "" && agentById(bodyAgentId, config)) ? bodyAgentId : livePreset;
      const agentDef = agentById(resolvedId, config);
      if (!agentDef) {
        json(res, 200, { ok: true, started: false, reason: "not-acp" });
        return;
      }
      let cwd = liveAgent ? workspaceOf(liveAgent) : "";
      if (!cwd && bodyCwd !== "") {
        const normalized = normalizeSafeCwd(bodyCwd);
        if (normalized !== "") {
          const known = collectKnownWorkspaces(agentsSvc, director);
          if (known.has(normalized)) cwd = normalized;
        }
      }
      if (trimmed(cwd) === "") {
        json(res, 200, { ok: true, started: false, reason: "no-workspace" });
        return;
      }
      if (director && typeof director.prewarm === "function") {
        try { void director.prewarm(sessionId, agentDef.id, cwd).catch(() => {}); } catch {}
        json(res, 200, { ok: true, started: true, agentId: agentDef.id });
        return;
      }
      json(res, 200, { ok: true, started: false, reason: "unavailable" });
    } catch (err) {
      sendRouteError(res, err);
    }
  };
}

export function createUpdatesRoute(ctx, updater) {
  return async function handleUpdatesRoute(req, res, peer) {
    if (req.method !== "GET") {
      json(res, 405, { ok: false, reason: "method" });
      return;
    }
    if (!checkTrust(req, res, ctx, peer)) return;
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const forceParam = url.searchParams.get("force");
      const force = forceParam === "1" || forceParam === "true";
      const targetId = trimmed(url.searchParams.get("targetId")) || undefined;
      const report = await updater.getReport({ force, targetId });
      json(res, 200, { ok: true, ...report });
    } catch (err) {
      sendRouteError(res, err);
    }
  };
}

export function createUpdatesCheckRoute(ctx, updater) {
  return async function handleUpdatesCheckRoute(req, res, peer) {
    if (req.method !== "POST") {
      json(res, 405, { ok: false, reason: "method" });
      return;
    }
    if (!checkTrust(req, res, ctx, peer)) return;
    try {
      const body = await readJsonBody(req);
      const targetId = trimmed(body.targetId) || undefined;
      const report = await updater.getReport({ force: true, targetId });
      json(res, 200, { ok: true, ...report });
    } catch (err) {
      sendRouteError(res, err);
    }
  };
}

export function createUpdatesApplyRoute(ctx, updater) {
  return async function handleUpdatesApplyRoute(req, res, peer) {
    if (req.method !== "POST") {
      json(res, 405, { ok: false, reason: "method" });
      return;
    }
    if (!checkTrust(req, res, ctx, peer)) return;
    try {
      const body = await readJsonBody(req);
      if (body.all === true) {
        const current = await updater.getReport({ force: true });
        const ids = (current.items || [])
          .filter((item) => item && item.updateAvailable === true && item.updateSupported === true)
          .map((item) => item.id);
        if (ids.length === 0) {
          json(res, 200, { ok: true, results: [], report: current });
          return;
        }
        const batch = await updater.applyUpdates(ids);
        json(res, 200, batch);
        return;
      }
      if (Array.isArray(body.targetIds)) {
        const cleaned = body.targetIds.map((id) => trimmed(id)).filter(Boolean);
        if (cleaned.length === 0) {
          json(res, 400, { ok: false, reason: "missing-target", error: "targetIds must not be empty" });
          return;
        }
        const batch = await updater.applyUpdates(cleaned);
        json(res, 200, batch);
        return;
      }
      const targetId = trimmed(body.targetId);
      if (targetId === "") {
        json(res, 400, { ok: false, reason: "missing-target", error: "targetId, targetIds, or all:true is required" });
        return;
      }
      const result = await updater.applyUpdate(targetId);
      json(res, 200, { ok: result.ok, results: [result], report: result.report });
    } catch (err) {
      sendRouteError(res, err);
    }
  };
}

export function createModelsRefreshRoute(ctx, { director, catalogs, config = {} } = {}) {
  const catalogFor = (agentId) => {
    if (!catalogs) return undefined;
    return typeof catalogs.get === "function" ? catalogs.get(agentId) : catalogs[agentId];
  };

  const inflight = new Map();

  const refreshOne = (agent) => {
    const existing = inflight.get(agent.id);
    if (existing) return existing;
    const job = (async () => {
      const catalog = catalogFor(agent.id);
      if (!catalog || typeof catalog.refresh !== "function") {
        return {
          agentId: agent.id,
          name: agent.name,
          ok: false,
          modelCount: 0,
          error: `${agent.name} 模型目录未初始化`,
          message: `${agent.name} 模型目录未初始化`
        };
      }
      try {
        if (director && typeof director.disposeIdleForAgent === "function") {
          director.disposeIdleForAgent(agent.id);
        }
      } catch {}
      try {
        const snap = await catalog.refresh({ force: true });
        const models = Array.isArray(snap && snap.models) ? snap.models : [];
        try {
          if (ctx && typeof ctx.emit === "function") ctx.emit("llm/models-updated", agent.provider);
        } catch {}
        return {
          agentId: agent.id,
          name: agent.name,
          ok: true,
          modelCount: models.length,
          currentModelId: trimmed(snap && snap.currentId) || "",
          updatedAt: Number.isFinite(snap && snap.updatedAt) ? snap.updatedAt : Date.now(),
          message: `${agent.name} 模型已刷新（${models.length} 个模型）`
        };
      } catch (err) {
        const detail = (typeof catalog.failure === "function" && trimmed(catalog.failure()))
          || redact(err && err.message ? err.message : String(err));
        return {
          agentId: agent.id,
          name: agent.name,
          ok: false,
          modelCount: 0,
          error: detail,
          message: detail
        };
      }
    })().finally(() => {
      if (inflight.get(agent.id) === job) inflight.delete(agent.id);
    });
    inflight.set(agent.id, job);
    return job;
  };

  return async function handleModelsRefreshRoute(req, res, peer) {
    if (req.method !== "POST") {
      json(res, 405, { ok: false, reason: "method" });
      return;
    }
    if (!checkTrust(req, res, ctx, peer)) return;
    try {
      const body = await readJsonBody(req);
      let targets = [];
      if (body.all === true) {
        targets = listAgents(config);
      } else if (Array.isArray(body.agentIds)) {
        if (body.agentIds.length === 0) {
          json(res, 400, { ok: false, reason: "missing-target", error: "agentIds must not be empty" });
          return;
        }
        const seen = new Set();
        for (const raw of body.agentIds) {
          const id = trimmed(raw);
          if (id === "" || seen.has(id)) continue;
          const def = agentById(id, config);
          if (!def) {
            json(res, 400, { ok: false, reason: "invalid_target", error: `Unknown ACP agent: ${id}` });
            return;
          }
          seen.add(id);
          targets.push(def);
        }
        if (targets.length === 0) {
          json(res, 400, { ok: false, reason: "missing-target", error: "agentIds must not be empty" });
          return;
        }
      } else {
        const agentId = trimmed(body.agentId);
        if (agentId === "") {
          json(res, 400, { ok: false, reason: "missing-target", error: "agentId, agentIds, or all:true is required" });
          return;
        }
        const def = agentById(agentId, config);
        if (!def) {
          json(res, 400, { ok: false, reason: "invalid_target", error: `Unknown ACP agent: ${agentId}` });
          return;
        }
        targets = [def];
      }

      const results = await Promise.all(targets.map(refreshOne));
      const anyOk = results.some((r) => r.ok === true);
      json(res, 200, {
        ok: targets.length === 1 ? Boolean(results[0] && results[0].ok) : anyOk,
        results
      });
    } catch (err) {
      sendRouteError(res, err);
    }
  };
}
