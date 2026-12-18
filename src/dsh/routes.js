/**
 * Loopback-fenced HTTP route exposing configured ACP agent metadata to the web client.
 */

import { isObject, redact, serviceOf, trimmed } from "../util.js";
import { agentById, listAgents } from "./agents.js";
import { presetOf, workspaceOf } from "./preset.js";

export const AGENTS_PATH = "/plugins/dsh-acp-client/agents";
export const COMMANDS_PATH = "/plugins/dsh-acp-client/commands";
export const MODELS_REFRESH_PATH = "/plugins/dsh-acp-client/models/refresh";
export const LIVE_STATS_PATH = "/plugins/dsh-acp-client/live-stats";
export const UPDATES_PATH = "/plugins/dsh-acp-client/updates";
export const UPDATES_CHECK_PATH = "/plugins/dsh-acp-client/updates/check";
export const UPDATES_APPLY_PATH = "/plugins/dsh-acp-client/updates/apply";

const MAX_JSON_BODY_BYTES = 16 * 1024;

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
      // 0.2 answers through requestRejection(), 0.3 through admit(); ask whichever
      // this runtime has before falling back to the loopback rule below.
      if (conn && typeof conn.requestRejection === "function") {
        const rej = conn.requestRejection(req);
        if (rej === undefined) return true;
        res.writeHead(rej);
        res.end(rej === 401 ? "unauthorized" : "forbidden");
        return false;
      }
      if (conn && typeof conn.admit === "function") {
        const admission = conn.admit(req);
        if (admission === null || typeof admission !== "object" || admission.rejection === undefined) return true;
        const rej = admission.rejection;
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

async function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  if (!req || typeof req !== "object") return {};
  if (typeof req[Symbol.asyncIterator] !== "function") {
    return isObject(req.body) ? req.body : {};
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    total += buf.length;
    if (total > maxBytes) {
      throw Object.assign(new Error("request body too large"), { status: 413, code: "PAYLOAD_TOO_LARGE" });
    }
    chunks.push(buf);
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
  const reason = (err && typeof err.code === "string" ? err.code : "error").toLowerCase();
  json(res, status, {
    ok: false,
    reason,
    error: redact(err && err.message ? err.message : String(err))
  });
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

export function createLiveStatsRoute(ctx, turnRegistry) {
  return async function handleLiveStatsRoute(req, res) {
    if (req.method !== "GET") {
      json(res, 405, { ok: false, reason: "method" });
      return;
    }
    if (!checkTrust(req, res, ctx)) return;
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const sessionId = trimmed(url.searchParams.get("sessionId"));
    const stats = sessionId !== "" && turnRegistry && typeof turnRegistry.liveStats === "function"
      ? turnRegistry.liveStats(sessionId)
      : null;
    json(res, 200, { ok: true, stats });
  };
}

export function createCommandsRoute(ctx, { director, commandStore, config = {} } = {}) {
  return async function handleCommandsRoute(req, res) {
    if (req.method !== "GET") {
      json(res, 405, { ok: false, reason: "method" });
      return;
    }
    if (!checkTrust(req, res, ctx)) return;
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const sessionId = trimmed(url.searchParams.get("sessionId"));
      const queryAgentId = trimmed(url.searchParams.get("agentId"));
      const queryCwd = trimmed(url.searchParams.get("cwd"));
      const refreshParam = trimmed(url.searchParams.get("refresh"));
      const forceParam = trimmed(url.searchParams.get("force"));
      const waitRefresh = refreshParam === "1" || refreshParam === "true" || forceParam === "1" || forceParam === "true";
      const forceRefresh = forceParam === "1" || forceParam === "true";

      let liveAgent;
      if (sessionId !== "") {
        const agentsSvc = serviceOf(ctx, "agents");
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

      const cwd = liveCwd || queryCwd;

      if (!forceRefresh && director && typeof director.liveCommands === "function") {
        const live = director.liveCommands(sessionId, agentDef.id, cwd);
        if (Array.isArray(live)) {
          if (commandStore && typeof commandStore.record === "function") {
            commandStore.record({ sessionId, agentId: agentDef.id, cwd, commands: live });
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
          commandStore.scheduleRefresh({ agentId: agentDef.id, cwd });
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

      if (typeof commandStore.refresh === "function") {
        const refreshed = await commandStore.refresh({ agentId: agentDef.id, cwd, force: forceRefresh });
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

export function createUpdatesRoute(ctx, updater) {
  return async function handleUpdatesRoute(req, res) {
    if (req.method !== "GET") {
      json(res, 405, { ok: false, reason: "method" });
      return;
    }
    if (!checkTrust(req, res, ctx)) return;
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
  return async function handleUpdatesCheckRoute(req, res) {
    if (req.method !== "POST") {
      json(res, 405, { ok: false, reason: "method" });
      return;
    }
    if (!checkTrust(req, res, ctx)) return;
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
  return async function handleUpdatesApplyRoute(req, res) {
    if (req.method !== "POST") {
      json(res, 405, { ok: false, reason: "method" });
      return;
    }
    if (!checkTrust(req, res, ctx)) return;
    try {
      const body = await readJsonBody(req);
      if (body.all === true) {
        const current = await updater.getReport({ force: false });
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
        if (body.targetIds.length === 0) {
          json(res, 400, { ok: false, reason: "missing-target", error: "targetIds must not be empty" });
          return;
        }
        const batch = await updater.applyUpdates(body.targetIds);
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

  const refreshOne = async (agent) => {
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
  };

  return async function handleModelsRefreshRoute(req, res) {
    if (req.method !== "POST") {
      json(res, 405, { ok: false, reason: "method" });
      return;
    }
    if (!checkTrust(req, res, ctx)) return;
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
