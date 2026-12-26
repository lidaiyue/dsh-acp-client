import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { readFile, stat, writeFile, rename, rm } from "node:fs/promises";

import { QUOTA_REQUEST_TIMEOUT_MS, REFRESH_SKEW_MS, clampPercent, expandHome, parseFiniteNumber, parseInstant, parseMs, parseRetryAfterMs, refreshError, safeMessage, windowEntry, withPathLock } from "../shared.js";
import { overseasFetch } from "../http.js";

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const KEYCHAIN_SERVICE = "Claude Code-credentials";

let cachedClaude;

function runSecurity(args, timeout = 5000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    let child;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    try {
      child = execFile("security", args, { timeout: 0, maxBuffer: 1024 * 1024 }, (error, stdout) => {
        if (error !== null) {
          finish(reject, error);
          return;
        }
        finish(resolve, stdout);
      });
    } catch (error) {
      finish(reject, error);
      return;
    }
    timer = setTimeout(() => {
      if (settled) return;
      const error = new Error(`security timed out after ${timeout}ms`);
      error.code = "ETIMEDOUT";
      error.killed = true;
      try { child.kill("SIGKILL"); } catch {}
      finish(reject, error);
    }, timeout);
    timer.unref?.();
  });
}

function claudeCredentialPath(env = process.env, home = homedir()) {
  const dir = expandHome(env.CLAUDE_CONFIG_DIR, home) || join(home, ".claude");
  return join(dir, ".credentials.json");
}

export function parseClaudeCredentialDocument(document) {
  if (document === null || typeof document !== "object" || Array.isArray(document)) return undefined;
  const source = document.claudeAiOauth && typeof document.claudeAiOauth === "object"
    ? document.claudeAiOauth
    : document;
  const accessToken = typeof source.accessToken === "string" && source.accessToken !== ""
    ? source.accessToken
    : typeof source.access_token === "string" && source.access_token !== "" ? source.access_token : undefined;
  if (accessToken === undefined) return undefined;
  const refreshToken = typeof source.refreshToken === "string" && source.refreshToken !== ""
    ? source.refreshToken
    : typeof source.refresh_token === "string" && source.refresh_token !== "" ? source.refresh_token : undefined;
  const expiresAtMs = parseInstant(source.expiresAt ?? source.expires_at) ?? 0;
  return {
    accessToken,
    ...(refreshToken === undefined ? {} : { refreshToken }),
    expiresAtMs,
    ...(typeof source.subscriptionType === "string" && source.subscriptionType !== ""
      ? { subscriptionType: source.subscriptionType }
      : {}),
  };
}

async function readClaudeCredential(options = {}) {
  const env = options.env ?? process.env;
  const envToken = typeof env.CLAUDE_CODE_OAUTH_TOKEN === "string" ? env.CLAUDE_CODE_OAUTH_TOKEN.trim() : "";
  if (envToken !== "") {
    return { credential: { accessToken: envToken, expiresAtMs: 0 }, source: "env" };
  }
  const path = claudeCredentialPath(env, options.home ?? homedir());
  try {
    const raw = await readFile(path, "utf8");
    const info = await stat(path);
    let document;
    try {
      document = JSON.parse(raw);
    } catch {
      throw new Error("Claude credentials file is not valid JSON");
    }
    const credential = parseClaudeCredentialDocument(document);
    if (credential !== undefined) {
      return { credential, source: "file", path, mtimeMs: info.mtimeMs, document };
    }
  } catch (error) {
    if (!error || error.code !== "ENOENT") {
      if (error && error.message === "Claude credentials file is not valid JSON") throw error;
    }
  }
  if ((options.platform ?? process.platform) === "darwin") {
    try {
      const stdout = await (options.runSecurity ?? runSecurity)(["find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"]);
      const document = JSON.parse(String(stdout).trim());
      const credential = parseClaudeCredentialDocument(document);
      if (credential !== undefined) return { credential, source: "keychain", document };
    } catch {
      // 没有钥匙串条目或其他读取失败都按未登录处理。
    }
  }
  return undefined;
}

function selectClaudeCredential(stored, cached) {
  if (stored === undefined) return undefined;
  if (cached === undefined) return stored;
  const origin = cached.originRefreshToken ?? cached.refreshToken;
  const sameSession = stored.refreshToken !== undefined && origin !== undefined
    ? stored.refreshToken === origin
    : stored.accessToken === cached.accessToken;
  if (!sameSession) return stored;
  return (cached.expiresAtMs ?? 0) > (stored.expiresAtMs ?? 0) ? cached : stored;
}

function updateClaudeTokenBlock(base, credential) {
  const updated = { ...base };
  const useSnake = !("accessToken" in base) && "access_token" in base;
  if (useSnake) {
    updated.access_token = credential.accessToken;
    if (credential.refreshToken !== undefined) updated.refresh_token = credential.refreshToken;
    updated.expires_at = credential.expiresAtMs;
  } else {
    updated.accessToken = credential.accessToken;
    if (credential.refreshToken !== undefined) updated.refreshToken = credential.refreshToken;
    updated.expiresAt = credential.expiresAtMs;
    if ("access_token" in updated) delete updated.access_token;
    if ("refresh_token" in updated) delete updated.refresh_token;
    if ("expires_at" in updated) delete updated.expires_at;
  }
  return updated;
}

async function persistClaudeFile(record, credential, burnedRefreshToken) {
  if (record.source !== "file" || typeof record.path !== "string") return;
  const path = record.path;
  await withPathLock(path, async () => {
    let diskDoc;
    try {
      const raw = await readFile(path, "utf8");
      diskDoc = JSON.parse(raw);
    } catch (error) {
      if (error && error.code === "ENOENT") return;
      try {
        console.warn(`[dsh-acp-client] failed to re-read Claude credentials before persist: ${safeMessage(error)}`);
      } catch {}
      return;
    }
    const diskCred = parseClaudeCredentialDocument(diskDoc);
    if (diskCred === undefined) return;
    const burned = new Set([burnedRefreshToken, credential.originRefreshToken].filter((t) => typeof t === "string" && t !== ""));
    if (diskCred.refreshToken !== undefined && diskCred.refreshToken !== "" && !burned.has(diskCred.refreshToken)) {
      // Disk already holds a different (newer or other-account) refresh token; preserve it.
      return;
    }
    if ((diskCred.refreshToken === undefined || diskCred.refreshToken === "") && diskCred.accessToken !== record.credential.accessToken) {
      return;
    }
    const baseDoc = diskDoc && typeof diskDoc === "object" && !Array.isArray(diskDoc) ? diskDoc : {};
    const isNested = Boolean(
      baseDoc.claudeAiOauth && typeof baseDoc.claudeAiOauth === "object" && !Array.isArray(baseDoc.claudeAiOauth),
    );
    const next = isNested
      ? { ...baseDoc, claudeAiOauth: updateClaudeTokenBlock(baseDoc.claudeAiOauth, credential) }
      : updateClaudeTokenBlock(baseDoc, credential);
    const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      await rename(tmp, path);
    } catch (error) {
      try { await rm(tmp, { force: true }); } catch {}
      try {
        console.warn(`[dsh-acp-client] failed to persist refreshed Claude credentials: ${safeMessage(error)}`);
      } catch {}
    }
  });
}

async function refreshClaude(record, credential, options = {}) {
  // Never consume Anthropic's single-use rotating refresh token unless we can persist it back to a file.
  if (record.source !== "file") {
    throw refreshError("Claude session expired — run claude login", "auth");
  }
  if (credential.refreshToken === undefined || credential.refreshToken === "") {
    throw refreshError("Claude session expired — run claude login", "auth");
  }
  const fetcher = options.fetcher ?? overseasFetch;
  let response;
  try {
    response = await fetcher(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: credential.refreshToken,
        client_id: CLIENT_ID,
      }),
      signal: AbortSignal.timeout(QUOTA_REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw refreshError(`Claude token refresh failed: ${error && error.message ? error.message : error}`, "transient");
  }
  const body = await response.json().catch(() => ({}));
  const accessToken = typeof body.access_token === "string" ? body.access_token.trim() : "";
  const expiresIn = body.expires_in;
  if (!response.ok || accessToken === "" || typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    const kind = response.status === 400 || response.status === 401 ? "auth" : "transient";
    throw refreshError(`Claude token refresh failed (HTTP ${response.status})`, kind);
  }
  const burnedRefreshToken = credential.refreshToken;
  const next = {
    ...credential,
    accessToken,
    expiresAtMs: Date.now() + expiresIn * 1000,
    originRefreshToken: credential.originRefreshToken ?? credential.refreshToken,
  };
  const refreshedToken = typeof body.refresh_token === "string" ? body.refresh_token.trim() : "";
  if (refreshedToken !== "") next.refreshToken = refreshedToken;
  cachedClaude = next;
  await persistClaudeFile(record, next, burnedRefreshToken);
  return next;
}

async function fetchClaudeUsage(token, fetcher) {
  const response = await fetcher(USAGE_URL, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "anthropic-beta": "oauth-2025-04-20",
    },
    signal: AbortSignal.timeout(QUOTA_REQUEST_TIMEOUT_MS),
  });
  const body = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, body, retryAfterMs: parseRetryAfterMs(response.headers) };
}

export function parseClaudeUsage(body, plan) {
  const windows = [];
  const add = (key, kind) => {
    const item = body && typeof body === "object" ? body[key] : undefined;
    if (item === null || typeof item !== "object") return;
    const used = parseFiniteNumber(item.utilization);
    if (used === undefined) return;
    windows.push(windowEntry(kind, clampPercent(100 - used), parseMs(item.resets_at)));
  };
  add("five_hour", "5h");
  add("seven_day", "week");
  if (windows.length === 0) throw new Error("Claude usage payload has no quota windows");
  return plan === undefined ? { status: "ok", windows } : { status: "ok", plan, windows };
}

export async function loadClaude(credentials, options = {}) {
  const fetcher = options.fetcher ?? overseasFetch;
  const stored = await readClaudeCredential(options);
  if (stored === undefined) {
    cachedClaude = undefined;
    return { status: "signed-out" };
  }
  if (cachedClaude !== undefined) {
    const origin = cachedClaude.originRefreshToken ?? cachedClaude.refreshToken;
    const sameSession = stored.credential.refreshToken !== undefined && origin !== undefined
      ? stored.credential.refreshToken === origin
      : stored.credential.accessToken === cachedClaude.accessToken;
    if (!sameSession) cachedClaude = undefined;
  }
  let credential = selectClaudeCredential(stored.credential, cachedClaude);
  if (credential === undefined) return { status: "signed-out" };
  const record = { ...stored, credential };
  const now = typeof options.now === "function" ? options.now() : Date.now();
  const canRefresh = record.source === "file" && credential.refreshToken !== undefined && credential.refreshToken !== "";
  if (!canRefresh && credential.expiresAtMs > 0 && now >= credential.expiresAtMs) {
    cachedClaude = undefined;
    return { status: "signed-out" };
  }
  let lastRefreshError;
  let refreshAttempted = false;
  const tryRefresh = async () => {
    if (refreshAttempted || !canRefresh) return false;
    refreshAttempted = true;
    try {
      credential = await refreshClaude(record, credential, { ...options, fetcher });
      return true;
    } catch (error) {
      lastRefreshError = error;
      return false;
    }
  };
  if (canRefresh && credential.expiresAtMs > 0 && credential.expiresAtMs - now <= REFRESH_SKEW_MS) {
    await tryRefresh();
  }
  let result = await fetchClaudeUsage(credential.accessToken, fetcher);
  if (!result.ok && (result.status === 401 || result.status === 403) && canRefresh) {
    if (await tryRefresh()) result = await fetchClaudeUsage(credential.accessToken, fetcher);
  }
  if (result.ok) return parseClaudeUsage(result.body, credential.subscriptionType);
  if (result.status === 401 || result.status === 403) {
    if (lastRefreshError && (lastRefreshError.kind === "transient" || lastRefreshError.kind === "config")) {
      return { status: "error", message: lastRefreshError.message };
    }
    cachedClaude = undefined;
    return { status: "signed-out" };
  }
  return {
    status: "error",
    message: `Claude usage HTTP ${result.status}`,
    statusCode: result.status,
    ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}),
  };
}
