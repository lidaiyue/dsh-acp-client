/**
 * WorkBuddy 剩余积分（只读）。
 *
 * 凭据来自本机 WorkBuddy 桌面端：只读 auth 文件；加密字段向 App 要它自己的
 * 构建期密钥。积分接口是 `/v2/billing/meter/get-user-resource`，
 * 不消耗积分、不改账号状态；企业账号读另一张表
 * `/billing/meter/get-enterprise-user-usage`。
 *
 * 余额口径跟官方客户端一致：**本月周期剩余**（`CycleCapacityRemain*`），
 * 不是池子里的 `CapacityRemain`——后者是「未来若干周期还没发放」的总量，
 * 把它当余额会多算（参考实现 issue #48 / #58 的实测结论）。
 *
 * @module dsh-quota/workbuddy
 */

import { execFile } from "node:child_process";
import { createDecipheriv, createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve as resolvePath, sep, win32 } from "node:path";

import { resolveSpawnCommand, terminateProcessTree } from "../../protocol/launch-command.js";
import { expandHome, parseFiniteNumber, parseInstant as parseSharedInstant, parseRetryAfterMs } from "../shared.js";
import { directFetch, overseasFetch } from "../http.js";

const CN_BILLING_BASE = "https://www.codebuddy.cn";
const GLOBAL_BASE = "https://www.workbuddy.ai";
const GLOBAL_CODEBUDDY_BASE = "https://www.codebuddy.ai";

/** 与 WorkBuddy 客户端一致的 App 版本，billing 的 UA 用它。 */
const APP_VERSION = "5.8.3";

/** 桌面端登录文件名（升级期间新旧拼写可能并存）。 */
const AUTH_FILENAMES = ["workbuddy-desktop.info", "workbuddy-desktop-ai.info"];

/** 过期前多久刷新 token。 */
const REFRESH_SKEW_MS = 5 * 60 * 1000;

/** 单次上游请求上限。 */
const REQUEST_TIMEOUT_MS = 15_000;

/** 3 天内到期的积分单列。 */
const SOON_MS = 3 * 24 * 60 * 60 * 1000;

/** 环境变量：显式指定 auth 文件、桌面端可执行文件。 */
const AUTH_FILE_ENV = "CODEBUDDY_AUTH_FILE";
const LEGACY_AUTH_FILE_ENV = "WORKBUDDY_AUTH_FILE";
const APP_EXECUTABLE_ENV = "CODEBUDDY_APP_EXECUTABLE";
const LEGACY_APP_EXECUTABLE_ENV = "WORKBUDDY_APP_EXECUTABLE";

/* -------------------------------------------------------------------------
 * 凭据
 * ---------------------------------------------------------------------- */

function matchesDomain(domain, root) {
  const lowered = (domain ?? "").trim().toLowerCase().replace(/\.$/, "");
  return lowered === root || lowered.endsWith(`.${root}`);
}

/** 凭据域名所属区域。 */
export function regionOf(domain) {
  return matchesDomain(domain, "workbuddy.ai") || matchesDomain(domain, "codebuddy.ai") ? "global" : "cn";
}

/** 该凭据的 billing 网关。 */
export function billingBaseOf(domain) {
  if (matchesDomain(domain, "codebuddy.ai")) return GLOBAL_CODEBUDDY_BASE;
  if (matchesDomain(domain, "workbuddy.ai")) return GLOBAL_BASE;
  return CN_BILLING_BASE;
}

function fetcherFor(domain) {
  return regionOf(domain) === "global" ? overseasFetch : directFetch;
}

/** 平台默认的 auth 目录。 */
function authDirs(platform = process.platform, home = homedir(), env = process.env) {
  if (platform === "darwin") {
    return [join(home, "Library", "Application Support", "CodeBuddyExtension", "Data", "Public", "auth")];
  }
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || win32.join(home, "AppData", "Local");
    const roaming = env.APPDATA || win32.join(home, "AppData", "Roaming");
    return [
      win32.join(local, "CodeBuddyExtension", "Data", "Public", "auth"),
      win32.join(roaming, "CodeBuddyExtension", "Data", "Public", "auth"),
    ];
  }
  const config = env.XDG_CONFIG_HOME || join(home, ".config");
  const data = env.XDG_DATA_HOME || join(home, ".local", "share");
  return [
    join(config, "CodeBuddyExtension", "Data", "Public", "auth"),
    join(data, "CodeBuddyExtension", "Data", "Public", "auth"),
  ];
}

/** 候选 auth 文件，按探测顺序。 */
function authCandidates(platform = process.platform, home = homedir(), env = process.env) {
  const rawOverride = typeof env[AUTH_FILE_ENV] === "string" && env[AUTH_FILE_ENV].trim() !== ""
    ? env[AUTH_FILE_ENV]
    : (typeof env[LEGACY_AUTH_FILE_ENV] === "string" ? env[LEGACY_AUTH_FILE_ENV] : "");
  const override = expandHome(rawOverride, home);
  if (override !== "") return [override];
  return authDirs(platform, home, env).flatMap((dir) => AUTH_FILENAMES.map((name) => join(dir, name)));
}

/** 是否是桌面端的加密字段包装。 */
function isEncryptedField(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort();
  return keys.length === 2
    && keys[0] === "$wbEncrypted"
    && keys[1] === "envelope"
    && value.$wbEncrypted === 1
    && typeof value.envelope === "string";
}

const AAD_DOMAIN = Buffer.from("WB-AAD\0", "ascii");

function encodeUint32(value) {
  const bytes = Buffer.allocUnsafe(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

function encodeLengthPrefixed(value) {
  const bytes = Buffer.from(value, "utf8");
  return Buffer.concat([encodeUint32(bytes.length), bytes]);
}

/** 派生密钥的 id：密钥 SHA-256 的前 16 个十六进制字符。 */
function deriveKeyId(key) {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

/** 从 App 的 `loggerGet()` 载荷派生字段密钥（哈希的是 base64 字符串本身）。 */
function deriveKey(payloadJson) {
  const secret = JSON.parse(payloadJson).atRestSecretKey;
  if (typeof secret !== "string" || secret === "") throw new Error("at-rest payload carries no key");
  return createHash("sha256").update(secret, "utf8").digest();
}

function openField(field, key) {
  const envelope = JSON.parse(Buffer.from(field.envelope, "base64").toString("utf8"));
  const keyId = envelope.keyId;
  if (keyId !== deriveKeyId(key)) throw new Error("encrypted field belongs to another key");
  const aad = Buffer.concat([
    AAD_DOMAIN,
    Buffer.from([1]),
    encodeLengthPrefixed("WBEV1"),
    encodeLengthPrefixed("sym-v1"),
    encodeUint32(envelope.suite),
    encodeLengthPrefixed(keyId),
    Buffer.from([2]),
    Buffer.from([0]),
    Buffer.from([0]),
  ]);
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.nonce, "base64"), { authTagLength: 16 });
  decipher.setAAD(aad);
  decipher.setAuthTag(Buffer.from(envelope.authTag, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertext, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

/** bundle 自己的 `Info.plist` 说二进制叫什么、是不是 WorkBuddy。 */
function bundleExecutable(bundle) {
  let plist;
  try {
    plist = readFileSync(join(bundle, "Contents", "Info.plist"), "utf8");
  } catch {
    return undefined;
  }
  if (!/<key>CFBundleIdentifier<\/key>\s*<string>([^<]*)workbuddy[^<]*<\/string>/iu.test(plist)) return undefined;
  const rawName = /<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/u.exec(plist)?.[1];
  const name = rawName?.trim();
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\") || name.includes("..") || name.includes("\0")) {
    return undefined;
  }
  const macosDir = resolvePath(bundle, "Contents", "MacOS");
  const path = resolvePath(macosDir, name);
  if (!path.startsWith(macosDir + sep)) return undefined;
  return existsSync(path) ? path : undefined;
}

function windowsAppCandidates(home = homedir(), env = process.env) {
  const local = env.LOCALAPPDATA || win32.join(home, "AppData", "Local");
  const programFiles = env.ProgramFiles || env.PROGRAMFILES;
  const programFilesX86 = env["ProgramFiles(x86)"] || env["PROGRAMFILES(X86)"];
  const roots = [...new Set([
    win32.join(local, "Programs"),
    local,
    programFiles,
    programFilesX86,
  ].filter(Boolean))];
  const names = ["WorkBuddy", "WorkBuddy AI"];
  return roots.flatMap((root) => names.map((name) => win32.join(root, name, `${name}.exe`)));
}

export function findAppExecutable(
  env = process.env,
  platform = process.platform,
  home = homedir(),
  fileExists = existsSync,
) {
  const rawOverride = typeof env[APP_EXECUTABLE_ENV] === "string" && env[APP_EXECUTABLE_ENV].trim() !== ""
    ? env[APP_EXECUTABLE_ENV]
    : (typeof env[LEGACY_APP_EXECUTABLE_ENV] === "string" ? env[LEGACY_APP_EXECUTABLE_ENV] : "");
  const override = rawOverride.trim();
  if (override !== "") return fileExists(override) ? override : undefined;
  if (platform === "win32") {
    return windowsAppCandidates(home, env).find((candidate) => fileExists(candidate));
  }
  if (platform === "darwin") {
    for (const parent of ["/Applications", join(home, "Applications")]) {
      for (const name of ["WorkBuddy.app", "WorkBuddy AI.app"]) {
        const executable = bundleExecutable(join(parent, name));
        if (executable !== undefined) return executable;
      }
    }
  }
  return undefined;
}

const AT_REST_ENV_ALLOW = [
  /^PATH$/i,
  /^HOME$/i,
  /^USER$/i,
  /^LOGNAME$/i,
  /^TMPDIR$/i,
  /^TEMP$/i,
  /^TMP$/i,
  /^LANG$/i,
  /^LC_[A-Z0-9_]+$/i,
  /^TZ$/i,
  /^XDG_[A-Z_]+$/i,
  /^SystemRoot$/i,
  /^SystemDrive$/i,
  /^COMSPEC$/i,
  /^PATHEXT$/i,
  /^USERPROFILE$/i,
  /^APPDATA$/i,
  /^LOCALAPPDATA$/i,
  /^PROGRAMDATA$/i,
  /^PROGRAMFILES(?:\(X86\))?$/i,
  /^HOMEDRIVE$/i,
  /^HOMEPATH$/i,
];

export function atRestKeyEnv(source = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(source || {})) {
    if (value === undefined) continue;
    if (AT_REST_ENV_ALLOW.some((re) => re.test(key))) env[key] = value;
  }
  env.ELECTRON_RUN_AS_NODE = "1";
  return env;
}

/** 成功缓存到进程结束；失败记一分钟，避免机器上没有 App 时每次刷新都起子进程。 */
let cachedKey;
let keyFailedAt = 0;
let keyInflight;
async function atRestKey() {
  if (cachedKey !== undefined) return cachedKey;
  if (keyFailedAt !== 0 && Date.now() - keyFailedAt < 60_000) return undefined;
  if (keyInflight !== undefined) return keyInflight;
  const executable = findAppExecutable();
  if (executable === undefined) {
    keyFailedAt = Date.now();
    return undefined;
  }
  const work = (async () => {
    let key;
    try {
      const payload = await new Promise((resolve, reject) => {
        const source = "try{process.stdout.write(process._linkedBinding('electron_browser_workbuddy_storage').loggerGet())}"
          + "catch(e){process.exitCode=3;process.stderr.write(String(e&&e.message||e))}";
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
          const execEnv = atRestKeyEnv(process.env);
          const resolved = resolveSpawnCommand(executable, ["-e", source], execEnv);
          child = execFile(resolved.command, resolved.args, {
            env: execEnv,
            timeout: 0,
            windowsHide: true,
            maxBuffer: 1024 * 1024,
            ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
          }, (error, stdout, stderr) => {
            if (error !== null) {
              finish(reject, new Error(`WorkBuddy app did not provide its at-rest key (${stderr.trim() || error.message})`));
              return;
            }
            finish(resolve, stdout.trim());
          });
        } catch (error) {
          finish(reject, error);
          return;
        }
        timer = setTimeout(() => {
          if (settled) return;
          const error = new Error("WorkBuddy app timed out providing its at-rest key");
          error.code = "ETIMEDOUT";
          error.killed = true;
          terminateProcessTree(child, { force: true, sync: false });
          finish(reject, error);
        }, 10_000);
        timer.unref?.();
      });
      key = deriveKey(payload);
    } catch (error) {
      keyFailedAt = Date.now();
      throw error;
    }
    keyFailedAt = 0;
    cachedKey = key;
    return cachedKey;
  })().finally(() => {
    if (keyInflight === work) keyInflight = undefined;
  });
  keyInflight = work;
  return work;
}

/** 解析一份 auth 文档；加密字段需要字段密钥。 */
function parseAuthDocument(text, key) {
  let document;
  try {
    document = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (document === null || typeof document !== "object" || Array.isArray(document)) return undefined;
  const auth = typeof document.auth === "object" && document.auth !== null ? document.auth : document;
  const account = typeof document.account === "object" && document.account !== null ? document.account : document;
  const field = (value) => {
    if (typeof value === "string") return value;
    if (!isEncryptedField(value)) return undefined;
    if (key === undefined) return undefined;
    try {
      return openField(value, key);
    } catch {
      return undefined;
    }
  };
  const accessToken = field(auth.accessToken);
  if (typeof accessToken !== "string" || accessToken === "") return undefined;
  return {
    accessToken,
    refreshToken: field(auth.refreshToken) ?? "",
    expiresAtMs: parseSharedInstant(auth.expiresAt) ?? 0,
    domain: field(auth.domain) ?? "",
    uid: field(account.uid) ?? "",
    enterpriseId: field(account.enterpriseId),
    lastRefreshAtMs: typeof auth.lastRefreshTime === "number" ? (parseSharedInstant(auth.lastRefreshTime) ?? 0) : undefined,
  };
}

function needsKey(text) {
  try {
    const document = JSON.parse(text);
    if (document === null || typeof document !== "object" || Array.isArray(document)) return false;
    const auth = typeof document.auth === "object" && document.auth !== null ? document.auth : document;
    const account = typeof document.account === "object" && document.account !== null ? document.account : document;
    return [auth.accessToken, auth.refreshToken, auth.domain, account.uid, account.enterpriseId].some(isEncryptedField);
  } catch {
    return false;
  }
}

/** 读本机最新的登录态；没有登录时返回 `{ reason }`。 */
async function discoverCredential() {
  let key;
  let best;
  let reason;
  for (const path of authCandidates()) {
    let text;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if (error && error.code !== "ENOENT") reason ??= error.message;
      continue;
    }
    if (needsKey(text) && key === undefined) {
      key = await atRestKey().catch((error) => {
        reason ??= error.message;
        return undefined;
      });
      if (key === undefined) {
        reason ??= "credential fields are encrypted and the WorkBuddy app did not provide its key";
        continue;
      }
    }
    const credential = parseAuthDocument(text, key);
    if (credential === undefined) continue;
    const fresher = best === undefined
      || (credential.lastRefreshAtMs ?? 0) > (best.lastRefreshAtMs ?? 0)
      || ((credential.lastRefreshAtMs ?? 0) === (best.lastRefreshAtMs ?? 0) && credential.expiresAtMs > best.expiresAtMs);
    if (fresher) best = credential;
  }
  return best === undefined
    ? { reason: reason ?? "no WorkBuddy sign-in found", isError: reason !== undefined }
    : { credential: best };
}

/** 进程内缓存刷新后的凭据；桌面端文件永远不写。 */
let refreshedCredential;

/**
 * 合并本机 auth 文件凭据与进程内刷新缓存。
 * - 本机已登出（`stored === undefined`）时丢弃旧缓存；
 * - 只有同一账号（相同 uid / enterpriseId / domain，无 uid 时退回 refreshToken）
 *   且缓存更新/更晚到期时才沿用缓存。
 */
export function selectWorkBuddyCredential(stored, cached) {
  if (stored === undefined) return undefined;
  if (cached === undefined) return stored;
  const sameAccount = (stored.uid !== "" || cached.uid !== "")
    ? stored.uid === cached.uid && (stored.enterpriseId ?? "") === (cached.enterpriseId ?? "") && stored.domain === cached.domain
    : stored.refreshToken !== "" && stored.refreshToken === cached.refreshToken && stored.domain === cached.domain;
  if (!sameAccount) return stored;
  if ((stored.lastRefreshAtMs ?? 0) > (cached.lastRefreshAtMs ?? 0)) return stored;
  return cached.expiresAtMs > stored.expiresAtMs ? cached : stored;
}

async function refreshCredential(credential) {
  if (!credential || typeof credential.refreshToken !== "string" || credential.refreshToken.trim() === "") {
    throw new Error("WorkBuddy session expired — no refresh token");
  }
  const base = billingBaseOf(credential.domain);
  const headers = {
    Accept: "application/json, text/plain, */*",
    "X-Requested-With": "XMLHttpRequest",
    Origin: base,
    Referer: base + "/",
    "User-Agent": "CLI/2.63.2 CodeBuddy/2.63.2",
    "X-Refresh-Token": credential.refreshToken,
    "X-Auth-Refresh-Source": "workbuddy",
  };
  if (credential.enterpriseId) headers["X-Enterprise-Id"] = credential.enterpriseId;
  const response = await fetcherFor(credential.domain)(`${base}/v2/plugin/auth/token/refresh`, {
    method: "POST",
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = await response.json().catch(() => ({}));
  const accessToken = typeof body.data?.accessToken === "string" ? body.data.accessToken.trim() : "";
  const expiresIn = body.data?.expiresIn;
  if (!response.ok || body.code !== 0 || accessToken === "" || typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    const err = new Error(`WorkBuddy token refresh failed (HTTP ${response.status}, code ${body.code ?? "?"})`);
    err.status = response.status;
    if (body && body.code !== undefined) err.bodyCode = body.code;
    err.kind = response.status === 400 || response.status === 401 || response.status === 403 ? "auth" : "transient";
    const retryAfterMs = parseRetryAfterMs(response.headers);
    if (retryAfterMs !== undefined) err.retryAfterMs = retryAfterMs;
    throw err;
  }
  const refreshedToken = typeof body.data?.refreshToken === "string" ? body.data.refreshToken.trim() : "";
  const next = {
    ...credential,
    accessToken,
    refreshToken: refreshedToken !== "" ? refreshedToken : credential.refreshToken,
    expiresAtMs: Date.now() + expiresIn * 1000,
    lastRefreshAtMs: Date.now(),
  };
  if (typeof body.data.domain === "string" && body.data.domain !== "") next.domain = body.data.domain;
  refreshedCredential = next;
  return next;
}

/** 当前凭据；快到期时刷新，刷新失败但旧 token 未过期就继续用旧的。 */
async function currentCredential() {
  const found = await discoverCredential();
  const stored = found.credential;
  let credential = selectWorkBuddyCredential(stored, refreshedCredential);
  if (credential === undefined) {
    refreshedCredential = undefined;
    if (found.isError) return { status: "error", message: found.reason };
    return { status: "signed-out" };
  }
  if (credential === stored && refreshedCredential !== undefined && refreshedCredential !== stored) {
    refreshedCredential = undefined;
  }
  if (credential.expiresAtMs !== 0 && credential.expiresAtMs - Date.now() <= REFRESH_SKEW_MS) {
    if (credential.refreshToken === "") {
      if (Date.now() >= credential.expiresAtMs) {
        refreshedCredential = undefined;
        return { status: "signed-out" };
      }
      return { credential };
    }
    try {
      credential = await refreshCredential(credential);
    } catch (error) {
      if (credential.expiresAtMs !== 0 && Date.now() >= credential.expiresAtMs) {
        refreshedCredential = undefined;
        if (error && (error.kind === "auth" || error.status === 400 || error.status === 401 || error.status === 403)) {
          return { status: "signed-out" };
        }
        throw error;
      }
    }
  }
  return { credential };
}

/* -------------------------------------------------------------------------
 * Billing
 * ---------------------------------------------------------------------- */

function billingHeaders(credential) {
  const base = billingBaseOf(credential.domain);
  const headers = {
    Authorization: `Bearer ${credential.accessToken}`,
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": `WorkBuddy/${APP_VERSION}`,
    "X-Requested-With": "XMLHttpRequest",
    "X-CodeBuddy-Request": "1",
    "Accept-Language": regionOf(credential.domain) === "global" ? "en-US" : "zh-CN",
    Origin: base,
    Referer: base + "/",
    "X-Agent-Purpose": "conversation",
    "X-IDE-Name": "WorkBuddy",
    "X-IDE-Type": "WorkBuddy",
    "X-IDE-Version": APP_VERSION,
    "X-Product": "WorkBuddy",
  };
  if (credential.uid) headers["X-User-Id"] = credential.uid;
  if (credential.enterpriseId) {
    headers["X-Enterprise-Id"] = credential.enterpriseId;
    headers["X-Tenant-Id"] = credential.enterpriseId;
  }
  if (credential.domain) headers["X-Domain"] = credential.domain;
  return headers;
}

/** 上游要的包过期区间；用本地时间 `YYYY-MM-DD HH:mm:ss`。 */
function formatLocal(date) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + ` ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** 积分包时间来自上游的本地 `YYYY-MM-DD HH:mm:ss` 字符串，不按秒级时间戳解释。 */
export function parseInstant(value) {
  return parseSharedInstant(value, { allowSeconds: false });
}

function roundCredits(value) {
  return Math.round(value * 100) / 100;
}

async function readEnvelope(response, path) {
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.code !== 0) {
    const detail = typeof body.msg === "string" && body.msg !== "" ? `: ${body.msg}` : "";
    const error = new Error(`${path} HTTP ${response.status}, code ${body.code ?? "?"}${detail}`);
    error.status = response.status;
    const retryAfterMs = parseRetryAfterMs(response.headers);
    if (retryAfterMs !== undefined) error.retryAfterMs = retryAfterMs;
    throw error;
  }
  return body.data;
}

/** 个人账号的积分表。 */
async function fetchPersonalCredits(credential) {
  const now = new Date();
  const response = await fetcherFor(credential.domain)(`${billingBaseOf(credential.domain)}/v2/billing/meter/get-user-resource`, {
    method: "POST",
    headers: billingHeaders(credential),
    body: JSON.stringify({
      PageNumber: 1,
      PageSize: 100,
      ProductCode: "p_tcaca",
      Status: [0, 3],
      PackageEndTimeRangeBegin: formatLocal(now),
      PackageEndTimeRangeEnd: formatLocal(new Date(now.getTime() + 365 * 101 * 24 * 3600 * 1000)),
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const data = await readEnvelope(response, "get-user-resource");
  const accounts = data?.Response?.Data?.Accounts;
  return parseCreditPackages(Array.isArray(accounts) ? accounts : []);
}

/** 企业 / 教育席位的积分表：`credit` 是已用，余额是 `limitNum - credit`。 */
async function fetchEnterpriseCredits(credential) {
  const response = await fetcherFor(credential.domain)(`${billingBaseOf(credential.domain)}/billing/meter/get-enterprise-user-usage`, {
    method: "POST",
    headers: billingHeaders(credential),
    body: JSON.stringify({}),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const data = await readEnvelope(response, "get-enterprise-user-usage");
  return parseEnterpriseCredits(data);
}

/** 一个数字字段的 `*Precise` 字符串优先，整数兜底（小数只在字符串里）。 */
function preciseField(account, key) {
  const precise = account[`${key}Precise`];
  if (typeof precise === "string" && precise !== "") {
    const parsed = Number.parseFloat(precise);
    if (Number.isFinite(parsed)) return parsed;
  }
  const raw = account[key];
  return typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
}

/**
 * 把 `Accounts` 汇总成一颗芯片要的数字。
 *
 * - 余额只取周期族 `CycleCapacityRemain`：池子 `CapacityRemain` 含未来未发放的
 *   周期，把它当余额会多算。
 * - 剩余为 0 或已过期的包直接丢掉，它们不构成可用积分。
 * - `CapacityType` 2 / 4 视为按月周期资源（`CycleEndTime` 是下轮刷新点）；
 *   其余按一次性包，`ExpiredTime` 才是真的到期时间。
 */
export function parseCreditPackages(accounts, now = Date.now()) {
  let total = 0;
  let expiringSoon = 0;
  let nearestExpiryMs;
  let monthlyRemain = 0;
  let monthlySize = 0;
  let monthlyRefreshAtMs;
  const packages = [];
  for (const raw of Array.isArray(accounts) ? accounts : []) {
    if (raw === null || typeof raw !== "object") continue;
    const remain = preciseField(raw, "CycleCapacityRemain");
    if (!(remain > 0)) continue;
    const size = preciseField(raw, "CycleCapacitySize") || preciseField(raw, "CapacitySize");
    const monthly = raw.CapacityType === 2 || raw.CapacityType === 4;
    const cycleEndMs = parseInstant(raw.CycleEndTime);
    const expiresAtMs = monthly ? undefined : parseInstant(raw.ExpiredTime) ?? cycleEndMs;
    if (expiresAtMs !== undefined && expiresAtMs <= now) continue;
    total += remain;
    if (monthly) {
      monthlyRemain += remain;
      monthlySize += size;
      if (cycleEndMs !== undefined && (monthlyRefreshAtMs === undefined || cycleEndMs < monthlyRefreshAtMs)) {
        monthlyRefreshAtMs = cycleEndMs;
      }
    } else if (expiresAtMs !== undefined) {
      if (nearestExpiryMs === undefined || expiresAtMs < nearestExpiryMs) nearestExpiryMs = expiresAtMs;
      if (expiresAtMs - now <= SOON_MS) expiringSoon += remain;
    }
    packages.push({
      name: typeof raw.PackageName === "string" ? raw.PackageName : "",
      remain: roundCredits(remain),
      size: roundCredits(size),
      monthly,
      ...expiresAtMs === undefined ? {} : { expiresAtMs },
      ...monthly && cycleEndMs !== undefined ? { refreshAtMs: cycleEndMs + 1000 } : {},
    });
  }
  const windows = monthlySize > 0
    ? [{
      kind: "month",
      remainingPercent: Math.max(0, Math.min(100, Math.round((monthlyRemain / monthlySize) * 1000) / 10)),
      ...monthlyRefreshAtMs === undefined ? {} : { resetsAtMs: monthlyRefreshAtMs + 1000 },
    }]
    : [];
  return {
    total: roundCredits(total),
    expiringSoon: roundCredits(expiringSoon),
    ...nearestExpiryMs === undefined ? {} : { nearestExpiryMs },
    packages,
    windows,
  };
}

/** 企业积分表：`{credit, limitNum, cycleResetTime}`，余额是 `limitNum - credit`。 */
export function parseEnterpriseCredits(data) {
  const wrapper = data !== null && typeof data === "object" ? data : {};
  const inner = wrapper.Data !== null && typeof wrapper.Data === "object" ? wrapper.Data : wrapper;
  const limit = parseFiniteNumber(inner.limitNum);
  const used = parseFiniteNumber(inner.credit);
  if (limit === undefined || used === undefined) return undefined;
  const remain = roundCredits(Math.max(0, limit - used));
  const refreshAtMs = parseInstant(inner.cycleResetTime);
  return {
    total: remain,
    expiringSoon: 0,
    packages: [{
      name: "企业积分",
      remain,
      size: roundCredits(limit),
      monthly: true,
      ...refreshAtMs === undefined ? {} : { refreshAtMs: refreshAtMs + 1000 },
    }],
    windows: [{
      kind: "month",
      remainingPercent: limit > 0 ? Math.max(0, Math.min(100, Math.round((remain / limit) * 1000) / 10)) : 0,
      ...refreshAtMs === undefined ? {} : { resetsAtMs: refreshAtMs + 1000 },
    }],
  };
}

/**
 * 读一次 WorkBuddy 剩余积分。
 *
 * @returns {{status: "ok", credits: object} | {status: "signed-out"} | {status: "error", message: string}}
 */
export async function loadCodebuddy() {
  const current = await currentCredential();
  if (current.credential === undefined) return current;
  let credential = current.credential;
  const fetchCredits = (cred) => (cred.enterpriseId
    ? fetchEnterpriseCredits(cred).then((res) => res ?? fetchPersonalCredits(cred))
    : fetchPersonalCredits(cred));
  let credits;
  try {
    credits = await fetchCredits(credential);
  } catch (error) {
    // 401/403 可能是 token 被提前吊销；刷新一次再试，其余错误直接上报。
    if (error.status !== 401 && error.status !== 403) throw error;
    if (credential.refreshToken === "") {
      refreshedCredential = undefined;
      return { status: "signed-out" };
    }
    try {
      credential = await refreshCredential(credential);
    } catch (refreshError) {
      const status = refreshError && typeof refreshError.status === "number" ? refreshError.status : undefined;
      const isAuthFailure = (refreshError && refreshError.kind === "auth")
        || status === 400 || status === 401 || status === 403;
      if (!isAuthFailure) {
        throw refreshError;
      }
      refreshedCredential = undefined;
      return { status: "signed-out" };
    }
    try {
      credits = await fetchCredits(credential);
    } catch (retryError) {
      if (retryError && (retryError.status === 401 || retryError.status === 403)) {
        refreshedCredential = undefined;
        return { status: "signed-out" };
      }
      throw retryError;
    }
  }
  return { status: "ok", credits, windows: credits.windows };
}
