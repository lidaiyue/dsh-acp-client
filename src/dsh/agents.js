/**
 * Built-in ACP agent registry + per-agent config overlay & binary resolution.
 */

import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { delimiter, dirname, extname, isAbsolute, join } from "node:path";
import { isObject, trimmed } from "../util.js";
import { agentEnv } from "../protocol/runtime.js";

export const CODEBUDDY_ID = "codebuddy";
export const CLAUDE_ID = "claude";
export const CODEX_ID = "codex";
export const GROK_ID = "grok";
export const AGY_ID = "agy";
export const KIMI_ID = "kimi";
export const GLM_ID = "glm";
export const MINIMAX_ID = "minimax";
export const QIANWEN_ID = "qianwen";

export const OFFICIAL_CODEX_PACKAGE = "@agentclientprotocol/codex-acp";

export const BUILTIN_AGENTS = Object.freeze([
  Object.freeze({
    id: CODEBUDDY_ID,
    provider: CODEBUDDY_ID,
    name: "CodeBuddy",
    pathBinaries: Object.freeze(["codebuddy"]),
    pathArgs: Object.freeze(["--acp"]),
    npxSpec: null,
    requireOfficialPackage: false,
    companionBinary: null,
    executableEnv: null
  }),
  Object.freeze({
    id: CLAUDE_ID,
    provider: CLAUDE_ID,
    name: "Claude",
    pathBinaries: Object.freeze(["claude-agent-acp"]),
    pathArgs: Object.freeze([]),
    npxSpec: "@agentclientprotocol/claude-agent-acp@0.111.0",
    requireOfficialPackage: false,
    companionBinary: "claude",
    executableEnv: "CLAUDE_CODE_EXECUTABLE"
  }),
  Object.freeze({
    id: CODEX_ID,
    provider: CODEX_ID,
    name: "Codex",
    pathBinaries: Object.freeze(["codex-acp"]),
    pathArgs: Object.freeze([]),
    npxSpec: "@agentclientprotocol/codex-acp@2.10.0",
    requireOfficialPackage: true,
    officialPackage: OFFICIAL_CODEX_PACKAGE,
    companionBinary: "codex",
    executableEnv: "CODEX_PATH"
  }),
  Object.freeze({
    id: GROK_ID,
    provider: GROK_ID,
    name: "Grok",
    pathBinaries: Object.freeze(["grok"]),
    pathArgs: Object.freeze(["agent", "stdio"]),
    npxSpec: "@xai-official/grok@1.0.90",
    requireOfficialPackage: false,
    companionBinary: null,
    executableEnv: null
  }),
  Object.freeze({
    id: AGY_ID,
    provider: AGY_ID,
    name: "Antigravity",
    pathBinaries: Object.freeze(["agy"]),
    pathArgs: Object.freeze(["acp"]),
    npxSpec: null,
    requireOfficialPackage: false,
    companionBinary: null,
    executableEnv: null
  }),
  ...[
    { id: KIMI_ID, name: "Kimi Code", bin: "kimi", args: ["acp"], npx: "@moonshot-ai/kimi-code", npxBin: null },
    { id: GLM_ID, name: "GLM", bin: "glm-acp-agent", args: [], npx: "glm-acp-agent", npxBin: null },
    { id: MINIMAX_ID, name: "MiniMax Code", bin: "mcode", args: ["acp"], npx: "@minimax-ai/code", npxBin: "mcode" },
    { id: QIANWEN_ID, name: "Qwen Code", bin: "qwen", args: ["--acp"], npx: "@qwen-code/qwen-code", npxBin: null }
  ].map((a) => Object.freeze({
    id: a.id, provider: a.id, name: a.name,
    pathBinaries: Object.freeze([a.bin]), pathArgs: Object.freeze(a.args),
    npxSpec: a.npx, npxBin: a.npxBin, requireOfficialPackage: false, companionBinary: null, executableEnv: null
  }))
]);

const BUILTIN_BY_ID = new Map(BUILTIN_AGENTS.map((a) => [a.id, a]));

/**
 * List built-in agents merged with any custom agents declared in `config.agents`.
 */
export function listAgents(config = {}) {
  const result = BUILTIN_AGENTS.map((a) => ({ ...a }));
  const customMap = isObject(config && config.agents) ? config.agents : {};
  for (const [rawId, spec] of Object.entries(customMap)) {
    const id = trimmed(rawId);
    if (id === "" || !isObject(spec) || BUILTIN_BY_ID.has(id)) continue;
    if (trimmed(spec.command) === "") continue;
    result.push({
      id,
      provider: id,
      name: trimmed(spec.name) || id,
      ...(trimmed(spec.description) ? { description: trimmed(spec.description) } : {}),
      pathBinaries: [trimmed(spec.command)],
      pathArgs: Array.isArray(spec.args) ? spec.args.filter((x) => typeof x === "string") : [],
      npxSpec: null,
      requireOfficialPackage: false,
      companionBinary: null,
      executableEnv: null
    });
  }
  return result;
}

export function agentById(id, config = {}) {
  const key = trimmed(id);
  if (key === "") return undefined;
  return listAgents(config).find((a) => a.id === key);
}

export function agentByPreset(presetId, config = {}) {
  return agentById(presetId, config);
}

export function agentByProvider(provider, config = {}) {
  const key = trimmed(provider);
  if (key === "") return undefined;
  return listAgents(config).find((a) => a.provider === key);
}

export function processKey(sessionId, agentId) {
  const s = sessionId === undefined || sessionId === null || String(sessionId) === "" ? "default" : String(sessionId);
  return `${s}::${trimmed(agentId) || CODEBUDDY_ID}`;
}

export function sessionPrefix(sessionId) {
  const s = sessionId === undefined || sessionId === null || String(sessionId) === "" ? "default" : String(sessionId);
  return `${s}::`;
}

const CACHE_TTL_MS = 60_000;
const whichCache = new Map();
const officialCodexCache = new Map();

export function clearResolutionCache() {
  whichCache.clear();
  officialCodexCache.clear();
}

export function isExecutable(filePath) {
  if (trimmed(filePath) === "") return false;
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function windowsCandidates(dir, name, env) {
  if (process.platform !== "win32" || extname(name) !== "") return [join(dir, name)];
  const raw = env && (env.PATHEXT || env.PathExt);
  const exts = typeof raw === "string" && raw.trim() !== ""
    ? raw.split(";").map((e) => e.trim()).filter(Boolean)
    : [".COM", ".EXE", ".BAT", ".CMD"];
  return [join(dir, name), ...exts.map((e) => join(dir, name + e))];
}

export function whichSync(command, env = process.env) {
  const name = trimmed(command);
  if (name === "") return undefined;
  if (isAbsolute(name) || name.includes("/") || name.includes("\\")) {
    return isExecutable(name) ? name : undefined;
  }
  const pathEnv = env && (env.PATH || env.Path);
  if (typeof pathEnv !== "string" || pathEnv === "") return undefined;
  const pathext = process.platform === "win32" ? String((env && (env.PATHEXT || env.PathExt)) || "") : "";
  const key = `${name}\0${pathEnv}\0${pathext}`;
  const now = Date.now();
  const cached = whichCache.get(key);
  if (cached && now - cached.at < CACHE_TTL_MS) return cached.value;

  let found;
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const candidate of windowsCandidates(dir, name, env)) {
      if (isExecutable(candidate)) { found = candidate; break; }
    }
    if (found !== undefined) break;
  }
  whichCache.set(key, { value: found, at: now });
  return found;
}

export function readPackageJsonNear(binPath) {
  let dir = dirname(binPath);
  for (let i = 0; i < 8; i++) {
    const pkg = join(dir, "package.json");
    if (existsSync(pkg)) {
      try {
        const json = JSON.parse(readFileSync(pkg, "utf8"));
        if (json && typeof json === "object") return { dir, json };
      } catch {
        return undefined;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function readPackageNameNear(binPath) {
  const found = readPackageJsonNear(binPath);
  return found && typeof found.json.name === "string" ? found.json.name : undefined;
}

export function binaryReportsVersion(bin) {
  const res = spawnSync(bin, ["--version"], {
    encoding: "utf8",
    timeout: 5000,
    env: agentEnv(process.env),
    windowsHide: true
  });
  if (res.error || res.status !== 0) return false;
  const text = String(res.stdout || "") + String(res.stderr || "");
  return !/unexpected argument/i.test(text) && text.trim() !== "";
}

export function isOfficialCodexAcp(bin, hooks = {}) {
  if (trimmed(bin) === "") return false;
  const custom = typeof hooks.realpath === "function" || typeof hooks.readPackageName === "function" || typeof hooks.tryVersion === "function";
  const now = Date.now();
  if (!custom) {
    const cached = officialCodexCache.get(bin);
    if (cached && now - cached.at < CACHE_TTL_MS) return cached.value;
  }
  const realpath = typeof hooks.realpath === "function" ? hooks.realpath : realpathSync;
  const readName = typeof hooks.readPackageName === "function" ? hooks.readPackageName : readPackageNameNear;
  const tryVersion = typeof hooks.tryVersion === "function" ? hooks.tryVersion : binaryReportsVersion;
  let result = false;
  let decided = false;
  try {
    const name = readName(realpath(bin) || bin);
    if (name === OFFICIAL_CODEX_PACKAGE) { result = true; decided = true; }
    else if (typeof name === "string" && name !== "") { result = false; decided = true; }
  } catch {}
  if (!decided) {
    try { result = tryVersion(bin) === true; } catch { result = false; }
  }
  if (!custom) officialCodexCache.set(bin, { value: result, at: now });
  return result;
}

function mergeEnv(...parts) {
  const env = {};
  for (const part of parts) {
    if (!isObject(part)) continue;
    for (const [k, v] of Object.entries(part)) {
      if (typeof k === "string" && typeof v === "string") env[k] = v;
    }
  }
  return Object.keys(env).length > 0 ? env : undefined;
}

function stringArgs(value, fallback) {
  return Array.isArray(value) && value.every((x) => typeof x === "string") ? value.slice() : fallback.slice();
}

export function overlayFor(config, agentId) {
  const root = isObject(config) ? config : {};
  const specific = isObject(root.agents) && isObject(root.agents[agentId]) ? root.agents[agentId] : {};
  const fromRoot = agentId === CODEBUDDY_ID ? { command: root.command, args: root.args, env: root.env } : {};
  return {
    command: specific.command !== undefined ? specific.command : fromRoot.command,
    args: specific.args !== undefined ? specific.args : fromRoot.args,
    env: mergeEnv(fromRoot.env, specific.env)
  };
}

export function resolveLaunch(agentIdOrDef, config = {}, hooks = {}) {
  let agent;
  if (isObject(agentIdOrDef)) {
    agent = agentIdOrDef;
  } else {
    const key = trimmed(agentIdOrDef);
    agent = key === "" ? agentById(CODEBUDDY_ID, config) : agentById(key, config);
    if (!agent) {
      throw Object.assign(new Error(`Unknown ACP agent: ${key}`), { code: "UNKNOWN_ACP_AGENT" });
    }
  }
  const overlay = overlayFor(config, agent.id);
  const which = typeof hooks.which === "function" ? hooks.which : whichSync;
  const envParts = [];
  if (agent.companionBinary && agent.executableEnv) {
    const companion = which(agent.companionBinary);
    if (trimmed(companion) !== "") envParts.push({ [agent.executableEnv]: companion });
  }
  if (overlay.env) envParts.push(overlay.env);
  const env = mergeEnv(...envParts);
  const defaultArgs = Array.isArray(agent.pathArgs) ? agent.pathArgs.slice() : [];

  if (trimmed(overlay.command) !== "") {
    return {
      command: trimmed(overlay.command),
      args: stringArgs(overlay.args, defaultArgs),
      env,
      agentId: agent.id,
      loginName: agent.name,
      source: "config"
    };
  }

  for (const bin of agent.pathBinaries || []) {
    const found = which(bin);
    if (trimmed(found) === "") continue;
    if (agent.requireOfficialPackage) {
      const check = typeof hooks.isOfficialCodexAcp === "function" ? hooks.isOfficialCodexAcp : (b) => isOfficialCodexAcp(b, hooks);
      if (check(found) !== true) continue;
    }
    return {
      command: found,
      args: stringArgs(overlay.args, defaultArgs),
      env,
      agentId: agent.id,
      loginName: agent.name,
      source: "path"
    };
  }

  if (trimmed(agent.npxSpec) !== "") {
    const npxBin = trimmed(agent.npxBin);
    const npxPrefix = npxBin !== ""
      ? ["-y", "-p", trimmed(agent.npxSpec), npxBin]
      : ["-y", trimmed(agent.npxSpec)];
    return {
      command: "npx",
      args: [...npxPrefix, ...stringArgs(overlay.args, defaultArgs)],
      env,
      agentId: agent.id,
      loginName: agent.name,
      source: "npx"
    };
  }

  const command = (agent.pathBinaries && agent.pathBinaries[0]) || "codebuddy";
  return {
    command,
    args: stringArgs(overlay.args, defaultArgs.length > 0 ? defaultArgs : ["--acp"]),
    env,
    agentId: agent.id,
    loginName: agent.name,
    source: "default"
  };
}

export function loginNameOf(agentIdOrDef, config = {}) {
  const agent = isObject(agentIdOrDef) ? agentIdOrDef : agentById(agentIdOrDef, config);
  return (agent && agent.name) || "ACP";
}
