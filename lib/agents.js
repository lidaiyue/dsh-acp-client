import { accessSync, constants, existsSync, readFileSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { delimiter, dirname, isAbsolute, join } from "node:path";

export const CODEBUDDY_ID = "codebuddy";
export const CLAUDE_ID = "claude";
export const CODEX_ID = "codex";
export const GROK_ID = "grok";
export const AGY_ID = "agy";

export const CLAUDE_NPX_SPEC = "@agentclientprotocol/claude-agent-acp@0.111.0";
export const CODEX_NPX_SPEC = "@agentclientprotocol/codex-acp@2.10.0";
export const OFFICIAL_CODEX_PACKAGE = "@agentclientprotocol/codex-acp";
/**
 * npm `latest` for @xai-official/grok is still the old TUI-only 0.1.4 (its
 * `grok acp` runs an external agent, not Grok itself); pin the first 1.x line
 * that ships the native `grok agent stdio` ACP server.
 */
export const GROK_NPX_SPEC = "@xai-official/grok@1.0.90";
export const GROK_ACP_ARGS = Object.freeze(["agent", "stdio"]);
export const AGY_ACP_ARGS = Object.freeze(["acp"]);

/** Built-in ACP agents exposed as DSH Agent presets. */
export const AGENTS = Object.freeze([
  Object.freeze({
    id: CODEBUDDY_ID,
    provider: CODEBUDDY_ID,
    name: "CodeBuddy",
    description: "通过官方 ACP 协议调用本机已登录的 CodeBuddy 编程智能体（codebuddy --acp）。使用它自己的工具与权限确认，而不是 DSH 的工具。",
    order: 5,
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
    description: "通过官方 ACP 协议调用本机已登录的 Claude 编程智能体。使用它自己的工具与权限确认，而不是 DSH 的工具。",
    order: 6,
    pathBinaries: Object.freeze(["claude-agent-acp"]),
    pathArgs: Object.freeze([]),
    npxSpec: CLAUDE_NPX_SPEC,
    requireOfficialPackage: false,
    companionBinary: "claude",
    executableEnv: "CLAUDE_CODE_EXECUTABLE"
  }),
  Object.freeze({
    id: CODEX_ID,
    provider: CODEX_ID,
    name: "Codex",
    description: "通过官方 ACP 协议调用本机已登录的 Codex 编程智能体。使用它自己的工具与权限确认，而不是 DSH 的工具。",
    order: 7,
    pathBinaries: Object.freeze(["codex-acp"]),
    pathArgs: Object.freeze([]),
    npxSpec: CODEX_NPX_SPEC,
    requireOfficialPackage: true,
    officialPackage: OFFICIAL_CODEX_PACKAGE,
    companionBinary: "codex",
    executableEnv: "CODEX_PATH"
  }),
  Object.freeze({
    id: GROK_ID,
    provider: GROK_ID,
    name: "Grok",
    description: "通过官方 ACP 协议调用本机已登录的 Grok Build 编程智能体（grok agent stdio）。使用它自己的工具与权限确认，而不是 DSH 的工具。",
    order: 8,
    pathBinaries: Object.freeze(["grok"]),
    pathArgs: GROK_ACP_ARGS,
    npxSpec: GROK_NPX_SPEC,
    requireOfficialPackage: false,
    companionBinary: null,
    executableEnv: null
  }),
  Object.freeze({
    id: AGY_ID,
    provider: AGY_ID,
    name: "Antigravity",
    description: "通过官方 ACP 协议调用本机已登录的 Google Antigravity CLI（agy acp）。使用它自己的工具与权限确认，而不是 DSH 的工具。",
    order: 9,
    pathBinaries: Object.freeze(["agy"]),
    pathArgs: AGY_ACP_ARGS,
    npxSpec: null,
    requireOfficialPackage: false,
    companionBinary: null,
    executableEnv: null
  })
]);

const AGENTS_BY_ID = new Map(AGENTS.map((agent) => [agent.id, agent]));
const AGENTS_BY_PROVIDER = new Map(AGENTS.map((agent) => [agent.provider, agent]));

export function listAgents() {
  return AGENTS.slice();
}

export function agentById(id) {
  if (typeof id !== "string" || id.trim() === "") return undefined;
  return AGENTS_BY_ID.get(id.trim());
}

export function agentByPreset(presetId) {
  return agentById(presetId);
}

export function agentByProvider(provider) {
  if (typeof provider !== "string" || provider.trim() === "") return undefined;
  return AGENTS_BY_PROVIDER.get(provider.trim());
}

/**
 * Process key for one ACP host: DSH session id plus agent id.
 * Never key a host by session id alone.
 */
export function processKey(sessionId, agentId) {
  const session = sessionId === undefined || sessionId === null || String(sessionId) === ""
    ? "default"
    : String(sessionId);
  const id = typeof agentId === "string" && agentId.trim() !== "" ? agentId.trim() : CODEBUDDY_ID;
  return session + "::" + id;
}

export function sessionPrefix(sessionId) {
  const session = sessionId === undefined || sessionId === null || String(sessionId) === ""
    ? "default"
    : String(sessionId);
  return session + "::";
}

const LAUNCH_CACHE_TTL_MS = 60_000;
const whichCache = new Map();
const officialCodexCache = new Map();

export function clearLaunchCache() {
  whichCache.clear();
  officialCodexCache.clear();
}

export function isExecutable(path) {
  if (typeof path !== "string" || path.trim() === "") return false;
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve `command` on PATH (or return an absolute executable as-is). */
export function whichSync(command, env = process.env) {
  if (typeof command !== "string" || command.trim() === "") return undefined;
  const name = command.trim();
  if (isAbsolute(name) || name.includes("/") || name.includes("\\")) {
    return isExecutable(name) ? name : undefined;
  }
  const pathEnv = env && (env.PATH || env.Path);
  if (typeof pathEnv !== "string" || pathEnv === "") return undefined;
  const cacheKey = name + "\0" + pathEnv;
  const now = Date.now();
  const cached = whichCache.get(cacheKey);
  if (cached !== undefined && now - cached.at < LAUNCH_CACHE_TTL_MS) {
    return cached.value;
  }
  let found;
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (isExecutable(candidate)) {
      found = candidate;
      break;
    }
  }
  whichCache.set(cacheKey, { value: found, at: now });
  return found;
}

function defaultRealpath(path) {
  return realpathSync(path);
}

export function readPackageNameNear(binPath) {
  if (typeof binPath !== "string" || binPath === "") return undefined;
  let dir = dirname(binPath);
  for (let i = 0; i < 8; i++) {
    const pkg = join(dir, "package.json");
    if (existsSync(pkg)) {
      try {
        const json = JSON.parse(readFileSync(pkg, "utf8"));
        if (json && typeof json.name === "string") return json.name;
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

export function binaryReportsVersion(bin) {
  const result = spawnSync(bin, ["--version"], {
    encoding: "utf8",
    timeout: 5000,
    env: process.env,
    windowsHide: true
  });
  if (result.error) return false;
  if (result.status !== 0) return false;
  const text = String(result.stdout || "") + String(result.stderr || "");
  if (/unexpected argument/i.test(text)) return false;
  return text.trim() !== "";
}

/**
 * True only for the official `@agentclientprotocol/codex-acp` binary.
 * The older `@zed-industries/codex-acp` on PATH must not be used.
 */
export function isOfficialCodexAcp(bin, hooks = {}) {
  if (typeof bin !== "string" || bin.trim() === "") return false;
  const customHooks = typeof hooks.realpath === "function"
    || typeof hooks.readPackageName === "function"
    || typeof hooks.tryVersion === "function";
  const now = Date.now();
  if (!customHooks) {
    const cached = officialCodexCache.get(bin);
    if (cached !== undefined && now - cached.at < LAUNCH_CACHE_TTL_MS) {
      return cached.value;
    }
  }
  const realpath = typeof hooks.realpath === "function" ? hooks.realpath : defaultRealpath;
  const readName = typeof hooks.readPackageName === "function" ? hooks.readPackageName : readPackageNameNear;
  const tryVersion = typeof hooks.tryVersion === "function" ? hooks.tryVersion : binaryReportsVersion;
  let result = false;
  let decided = false;
  try {
    const resolved = realpath(bin) || bin;
    const name = readName(resolved);
    if (name === OFFICIAL_CODEX_PACKAGE) {
      result = true;
      decided = true;
    } else if (typeof name === "string" && name !== "") {
      result = false;
      decided = true;
    }
  } catch {}
  if (!decided) {
    try {
      result = tryVersion(bin) === true;
    } catch {
      result = false;
    }
  }
  if (!customHooks) {
    officialCodexCache.set(bin, { value: result, at: now });
  }
  return result;
}

function asEnv(value) {
  if (value === undefined || value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const env = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof key === "string" && typeof entry === "string") env[key] = entry;
  }
  return Object.keys(env).length > 0 ? env : undefined;
}

function mergeEnv(...parts) {
  const env = {};
  for (const part of parts) {
    const next = asEnv(part);
    if (next) Object.assign(env, next);
  }
  return Object.keys(env).length > 0 ? env : undefined;
}

function stringArgs(value, fallback) {
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value.slice();
  return fallback.slice();
}

/**
 * Root `command` / `args` / `env` only overlay CodeBuddy.
 * Per-agent overlays live under `config.agents.<id>` and win over the root.
 */
export function overlayFor(config, agentId) {
  const root = config && typeof config === "object" ? config : {};
  const fromAgents = root.agents && typeof root.agents === "object" && !Array.isArray(root.agents)
    ? root.agents[agentId]
    : undefined;
  const specific = fromAgents && typeof fromAgents === "object" ? fromAgents : {};
  const fromRoot = agentId === CODEBUDDY_ID
    ? { command: root.command, args: root.args, env: root.env }
    : {};
  return {
    command: specific.command !== undefined ? specific.command : fromRoot.command,
    args: specific.args !== undefined ? specific.args : fromRoot.args,
    env: mergeEnv(fromRoot.env, specific.env)
  };
}

function whichOf(hooks) {
  return typeof hooks.which === "function" ? hooks.which : whichSync;
}

function officialOf(hooks) {
  return (bin) => {
    if (typeof hooks.isOfficialCodexAcp === "function") return hooks.isOfficialCodexAcp(bin);
    return isOfficialCodexAcp(bin, hooks);
  };
}

/**
 * Resolve how to spawn one built-in agent.
 * CodeBuddy stays `codebuddy --acp` (PATH or the bare name); it never falls back to npx.
 * Claude uses `claude-agent-acp` only when that binary is on PATH; otherwise a pinned npx spec.
 * Codex uses PATH only after an official-package identity check; otherwise a pinned npx spec.
 * Grok (xAI Grok Build) speaks ACP natively as `grok agent stdio`; PATH first, else a pinned npx spec.
 * Antigravity stays `agy acp` (PATH or the bare name); it never falls back to a third-party bridge or npx.
 */
export function resolveLaunch(agentIdOrDef, config = {}, hooks = {}) {
  const agent = typeof agentIdOrDef === "object" && agentIdOrDef !== null
    ? agentIdOrDef
    : (agentById(agentIdOrDef) || agentById(CODEBUDDY_ID));
  const overlay = overlayFor(config, agent.id);
  const which = whichOf(hooks);
  const envParts = [];
  if (agent.companionBinary && agent.executableEnv) {
    const companion = which(agent.companionBinary);
    if (typeof companion === "string" && companion.trim() !== "") {
      envParts.push({ [agent.executableEnv]: companion });
    }
  }
  if (overlay.env) envParts.push(overlay.env);
  const env = mergeEnv(...envParts);
  const defaultArgs = Array.isArray(agent.pathArgs) ? agent.pathArgs.slice() : [];

  if (typeof overlay.command === "string" && overlay.command.trim() !== "") {
    return {
      command: overlay.command.trim(),
      args: stringArgs(overlay.args, defaultArgs),
      env,
      agentId: agent.id,
      loginName: agent.name,
      source: "config"
    };
  }

  const binaries = Array.isArray(agent.pathBinaries) ? agent.pathBinaries : [];
  for (const bin of binaries) {
    const found = which(bin);
    if (typeof found !== "string" || found.trim() === "") continue;
    if (agent.requireOfficialPackage && officialOf(hooks)(found) !== true) continue;
    return {
      command: found,
      args: stringArgs(overlay.args, defaultArgs),
      env,
      agentId: agent.id,
      loginName: agent.name,
      source: "path"
    };
  }

  if (typeof agent.npxSpec === "string" && agent.npxSpec.trim() !== "") {
    return {
      command: "npx",
      args: ["-y", agent.npxSpec.trim(), ...stringArgs(overlay.args, defaultArgs)],
      env,
      agentId: agent.id,
      loginName: agent.name,
      source: "npx"
    };
  }

  const command = binaries[0] || "codebuddy";
  return {
    command,
    args: stringArgs(overlay.args, defaultArgs.length > 0 ? defaultArgs : ["--acp"]),
    env,
    agentId: agent.id,
    loginName: agent.name,
    source: "default"
  };
}

export function loginNameOf(agentIdOrDef) {
  const agent = typeof agentIdOrDef === "object" && agentIdOrDef !== null
    ? agentIdOrDef
    : agentById(agentIdOrDef);
  return agent && agent.name ? agent.name : "CodeBuddy";
}
