/**
 * Windows `.cmd`/`.bat` shim resolver to avoid `spawn EINVAL` under Node 18.20+/20.12+/22+/24+
 * (CVE-2024-27980 hardening) without spawning through `shell: true`.
 */

import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const MAX_SHIM_BYTES = 64 * 1024;
const UNSAFE_WIN_CMD_CHARS = /["\0%!\r\n]/;
const DEFAULT_PATHEXT = [".COM", ".EXE", ".BAT", ".CMD"];
const BATCH_VAR_SKIP = new Set(["PATHEXT", "ERROR_CODE", "ERRORLEVEL"]);
const UNRESOLVED_BATCH_VAR_RE = /%[^%\s]+%|%%[A-Za-z0-9_]/;
const NODE_PROG_RE = /^(?:node(?:\.exe)?|.*[/\\]node(?:\.exe)?)$/i;
const DRIVE_PREFIX_RE = /^[A-Za-z]:/;

function getEnvValue(env, name) {
  if (!env || typeof env !== "object") return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === target && typeof value === "string") return value;
  }
  return undefined;
}

function defaultFs() {
  return { existsSync, statSync, readFileSync };
}

function isFile(fsApi, filePath) {
  if (!filePath || typeof filePath !== "string") return false;
  try {
    return fsApi.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function parsePathExt(env) {
  const raw = getEnvValue(env, "PATHEXT");
  if (!raw || raw.trim() === "") return DEFAULT_PATHEXT;
  const list = raw
    .split(";")
    .map((ext) => ext.trim())
    .filter(Boolean)
    .map((ext) => (ext.startsWith(".") ? ext : `.${ext}`));
  return list.length > 0 ? list : DEFAULT_PATHEXT;
}

function hasPathSeparatorOrDrive(value) {
  return value.includes("/") || value.includes("\\") || DRIVE_PREFIX_RE.test(value);
}

export function resolveWindowsExecutable(rawCmd, env = process.env, options = {}) {
  const pathApi = options.pathApi ?? path.win32;
  const fsApi = options.fs ?? defaultFs();
  const exts = parsePathExt(env);
  const ext = pathApi.extname(rawCmd);
  const lowerExt = ext.toLowerCase();
  const hasKnownExt = lowerExt !== "" && exts.some((e) => e.toLowerCase() === lowerExt);
  if (hasPathSeparatorOrDrive(rawCmd)) {
    if (hasKnownExt) return isFile(fsApi, rawCmd) ? rawCmd : undefined;
    for (const candidateExt of exts) {
      const candidate = rawCmd + candidateExt;
      if (isFile(fsApi, candidate)) return candidate;
    }
    return isFile(fsApi, rawCmd) ? rawCmd : undefined;
  }

  const pathEnv = getEnvValue(env, "PATH");
  if (!pathEnv) return undefined;
  const dirs = pathEnv
    .split(";")
    .map((rawDir) => rawDir.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);

  if (hasKnownExt) {
    for (const dir of dirs) {
      const exact = pathApi.join(dir, rawCmd);
      if (isFile(fsApi, exact)) return exact;
    }
    return undefined;
  }

  for (const dir of dirs) {
    if (ext !== "") {
      const exact = pathApi.join(dir, rawCmd);
      if (isFile(fsApi, exact)) return exact;
    }
    for (const candidateExt of exts) {
      const candidate = pathApi.join(dir, rawCmd + candidateExt);
      if (isFile(fsApi, candidate)) return candidate;
    }
    if (ext === "") {
      const bare = pathApi.join(dir, rawCmd);
      if (isFile(fsApi, bare)) return bare;
    }
  }
  return undefined;
}

/**
 * Terminate a subprocess and its descendant tree.
 * - On win32, graceful (`force: false`) is a no-op because Node maps `SIGTERM` to
 *   `TerminateProcess` on only the wrapper PID, stranding descendants. Force kills
 *   invoke `taskkill /PID <pid> /T /F` (via `execFileSync` when `sync: true` or
 *   `spawn(..., { stdio: "ignore" })` so `unref()` works when async).
 * - On POSIX, kills `-pid` when `detached: true` is set.
 */
export function terminateProcessTree(child, { force = true, sync = false, platform = process.platform, detached = false, treeKiller } = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const pid = typeof child.pid === "number" && child.pid > 0 ? child.pid : undefined;
  if (platform === "win32") {
    if (!force) return;
    if (pid !== undefined) {
      if (typeof treeKiller === "function") {
        try { treeKiller(pid, { force, sync, platform }); } catch {}
        return;
      }
      if (sync) {
        try {
          execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
            timeout: 3_000,
          });
        } catch {}
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill("SIGKILL"); } catch {}
        }
        return;
      }
      try {
        const tk = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        let settled = false;
        const fallback = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill("SIGKILL"); } catch {}
          }
        };
        const timer = setTimeout(() => {
          try { tk.kill("SIGKILL"); } catch {}
          fallback();
        }, 5_000);
        timer.unref?.();
        tk.once("error", fallback);
        tk.once("exit", fallback);
        tk.unref?.();
        return;
      } catch {}
    }
    try { child.kill("SIGKILL"); } catch {}
    return;
  }
  const sig = force ? "SIGKILL" : "SIGTERM";
  if (pid !== undefined) {
    if (typeof treeKiller === "function") {
      try { treeKiller(pid, { force, sync, platform }); } catch {}
      return;
    }
    if (detached) {
      try { process.kill(-pid, sig); return; } catch {}
    }
  }
  try { child.kill(sig); } catch {}
}

function expandBatchVars(text, vars) {
  let out = String(text).replace(/%~dp0/gi, vars.get("dp0") || "");
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    out = out.replace(/%([^%\s]+)%/g, (match, name) => {
      const key = name.toLowerCase();
      if (vars.has(key)) {
        changed = true;
        return vars.get(key);
      }
      return match;
    });
    if (!changed) break;
  }
  return out;
}

function isPathLikeToken(token) {
  return typeof token === "string" && token !== "" && !token.startsWith("-") && hasPathSeparatorOrDrive(token);
}

function normalizeTokenPath(token, shimDir, pathApi) {
  if (!isPathLikeToken(token)) return token;
  if (pathApi.isAbsolute(token) || DRIVE_PREFIX_RE.test(token)) {
    return pathApi.normalize(token);
  }
  return pathApi.normalize(pathApi.resolve(shimDir, token));
}

function splitUnquotedSegments(line) {
  const segments = [];
  let current = "";
  let inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuote = !inQuote;
      current += ch;
      continue;
    }
    if (!inQuote && (ch === "&" || ch === "|")) {
      segments.push(current);
      current = "";
      if (line[i + 1] === ch) i++;
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments;
}

function tokenizeBatchArgs(text) {
  const tokens = [];
  let current = "";
  let inQuote = false;
  let hasToken = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      inQuote = !inQuote;
      hasToken = true;
      continue;
    }
    if (!inQuote && /\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (inQuote) return null;
  if (hasToken) tokens.push(current);
  return tokens;
}

export function quoteWinArg(arg) {
  const s = String(arg);
  if (UNSAFE_WIN_CMD_CHARS.test(s)) {
    throw Object.assign(new Error("unsafe character in Windows command argument"), { code: "UNSAFE_ARG" });
  }
  if (s === "") return '""';
  if (!/[\s&|<>^(),;=]/.test(s)) return s;
  return `"${s.replace(/(\\+)$/, "$1$1")}"`;
}

function quoteWinCommand(cmd) {
  const s = String(cmd);
  if (UNSAFE_WIN_CMD_CHARS.test(s)) {
    throw Object.assign(new Error("unsafe character in Windows command argument"), { code: "UNSAFE_ARG" });
  }
  return `"${s.replace(/(\\+)$/, "$1$1")}"`;
}

function resolveBatchInvocation(rawSegment, vars, shimDir, pathApi, fsApi) {
  let segment = rawSegment.trim();
  segment = segment.replace(/(?:^|\s)%\*$/, "").trim();
  segment = segment.replace(/^@+/, "").trim();
  segment = segment.replace(/^call\s+/i, "").trim();
  if (segment === "") return null;

  const tokens = tokenizeBatchArgs(segment);
  if (!tokens || tokens.length === 0) return null;

  const expanded = tokens.map((token) => expandBatchVars(token, vars));
  if (expanded.some((token) => UNRESOLVED_BATCH_VAR_RE.test(token))) return null;

  const [prog, ...fixedArgs] = expanded;
  if (!prog) return null;

  if (NODE_PROG_RE.test(prog)) {
    const normalizedFixedArgs = fixedArgs.map((tok) => normalizeTokenPath(tok, shimDir, pathApi));
    const hasExistingScript = normalizedFixedArgs.some((tok) => !tok.startsWith("-") && isFile(fsApi, tok));
    if (!hasExistingScript) return null;

    let nodeCmd = "node";
    if (hasPathSeparatorOrDrive(prog)) {
      const candidateNode = pathApi.normalize(prog);
      if (isFile(fsApi, candidateNode)) {
        nodeCmd = candidateNode;
      } else {
        const siblingNode = pathApi.join(shimDir, "node.exe");
        if (isFile(fsApi, siblingNode)) nodeCmd = siblingNode;
      }
    } else {
      const siblingNode = pathApi.join(shimDir, "node.exe");
      if (isFile(fsApi, siblingNode)) nodeCmd = siblingNode;
    }
    return { command: nodeCmd, args: normalizedFixedArgs };
  }

  if (/\.exe$/i.test(prog) && pathApi.basename(prog).toLowerCase() !== "cmd.exe") {
    const candidateExe = hasPathSeparatorOrDrive(prog)
      ? (pathApi.isAbsolute(prog) || DRIVE_PREFIX_RE.test(prog)
          ? pathApi.normalize(prog)
          : pathApi.normalize(pathApi.resolve(shimDir, prog)))
      : pathApi.normalize(pathApi.join(shimDir, prog));
    if (!isFile(fsApi, candidateExe)) return null;
    const normalizedFixedArgs = fixedArgs.map((tok) => normalizeTokenPath(tok, shimDir, pathApi));
    return { command: candidateExe, args: normalizedFixedArgs };
  }

  return null;
}

/**
 * Parse a Windows npm/pnpm `.cmd`/`.bat` shim into a direct `{ command, args }` invocation.
 * Returns `null` when the shim cannot be safely parsed.
 */
export function parseWindowsBatchShim(shimPath, env = process.env, options = {}) {
  const pathApi = options.pathApi ?? path.win32;
  const fsApi = options.fs ?? defaultFs();
  const normShim = pathApi.normalize(String(shimPath ?? ""));
  if (normShim === "") return null;

  let stat;
  let content;
  try {
    stat = fsApi.statSync(normShim);
    if (!stat.isFile() || stat.size > MAX_SHIM_BYTES) return null;
    content = fsApi.readFileSync(normShim, "utf8");
  } catch {
    return null;
  }

  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
  const shimDir = pathApi.dirname(normShim);
  const dp0 = /[\\/]$/.test(shimDir) ? shimDir : `${shimDir}${pathApi.sep}`;
  const vars = new Map([["dp0", dp0]]);

  // Pass 1: collect static SET assignments (skipping dynamic/unresolved expressions and invalid overrides).
  for (const rawLine of lines) {
    const line = rawLine.trim().replace(/^@+/, "").trim();
    if (line === "" || line.startsWith("::") || /^rem(?:\s|$)/i.test(line)) continue;
    if (/^for\s+/i.test(line)) continue;
    const setMatch = /^set\s+(?:"([^"=]+)=([^"]*)"|([A-Za-z_][A-Za-z0-9_.-]*)=(.*))$/i.exec(line);
    if (setMatch === null) continue;
    const rawKey = setMatch[1] ?? setMatch[3];
    const rawVal = setMatch[2] ?? setMatch[4];
    const key = rawKey.trim().toLowerCase();
    if (key === "" || key.startsWith("/") || BATCH_VAR_SKIP.has(rawKey.trim().toUpperCase())) continue;
    if (rawVal === undefined) continue;
    const expanded = expandBatchVars(rawVal.trim(), vars);
    if (UNRESOLVED_BATCH_VAR_RE.test(expanded)) continue;
    const value = isPathLikeToken(expanded) ? normalizeTokenPath(expanded, shimDir, pathApi) : expanded;
    if (vars.has(key) && isFile(fsApi, vars.get(key)) && !isFile(fsApi, value)) continue;
    vars.set(key, value);
  }

  // Pass 2: find invocation segments forwarding `%*`.
  for (const rawLine of lines) {
    const line = rawLine.trim().replace(/^@+/, "").trim();
    if (line === "" || line.startsWith("::") || /^(?:rem|set|for|echo)(?:\s|$)/i.test(line)) continue;
    const segments = splitUnquotedSegments(line);
    for (let i = segments.length - 1; i >= 0; i--) {
      const seg = segments[i].trim();
      if (!/(?:^|\s)%\*$/.test(seg)) continue;
      const parsed = resolveBatchInvocation(seg, vars, shimDir, pathApi, fsApi);
      if (parsed !== null) return parsed;
    }
  }

  return null;
}

/**
 * Resolve a spawn command on Windows so `.cmd`/`.bat` shims run directly via `node.exe`
 * or the target `.exe`, falling back to `cmd.exe /d /s /c` only when unparseable.
 */
export function resolveSpawnCommand(command, args = [], env = process.env, options = {}) {
  const platform = options.platform ?? process.platform;
  const rawCmd = String(command ?? "");
  const argv = Array.isArray(args) ? args.slice() : [];
  if (platform !== "win32" || rawCmd.trim() === "") {
    return { command: rawCmd, args: argv };
  }

  const pathApi = options.pathApi ?? path.win32;
  const fsApi = options.fs ?? defaultFs();
  const resolvedPath = resolveWindowsExecutable(rawCmd, env, { pathApi, fs: fsApi });
  if (!resolvedPath || !/\.(?:cmd|bat)$/i.test(resolvedPath)) {
    return { command: rawCmd, args: argv };
  }

  const normShim = pathApi.normalize(resolvedPath);
  const parsed = parseWindowsBatchShim(normShim, env, { pathApi, fs: fsApi });
  if (parsed !== null) {
    return { command: parsed.command, args: [...parsed.args, ...argv] };
  }

  const comspec = getEnvValue(env, "ComSpec") || "cmd.exe";
  const line = [quoteWinCommand(normShim), ...argv.map(quoteWinArg)].join(" ");
  return {
    command: comspec,
    args: ["/d", "/s", "/c", `"${line}"`],
    windowsVerbatimArguments: true,
  };
}
