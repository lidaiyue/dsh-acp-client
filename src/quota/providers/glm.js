import { homedir } from "node:os";
import { join } from "node:path";
import { access, readFile, rename } from "node:fs/promises";

import { clampPercent, parseRetryAfterMs, windowEntry } from "../shared.js";

const GLM_QUOTA_URL = "https://open.bigmodel.cn/api/monitor/usage/quota/limit";
const GLM_RECORD_KEY = "dsh-quota/api-key";
const GLM_LEGACY_RECORD_KEY = "dsh-glm-quota/api-key";

async function readGlmRecord(credentials, key) {
  if (credentials === undefined) return undefined;
  const record = await credentials.readRecord(key);
  if (record === undefined || record.kind !== "api-key") return undefined;
  if (typeof record.key !== "string" || record.key.trim() === "") return undefined;
  return record.key.trim();
}

export async function readGlmApiKey(credentials) {
  for (const envName of ["ZAI_API_KEY", "GLM_API_KEY", "ZHIPU_API_KEY"]) {
    const value = process.env[envName];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  const current = await readGlmRecord(credentials, GLM_RECORD_KEY);
  if (current !== undefined) return current;
  const legacy = await readGlmRecord(credentials, GLM_LEGACY_RECORD_KEY);
  if (legacy !== undefined) return legacy;
  try {
    const text = await readFile(join(homedir(), ".glm-quota", "api-key"), "utf8");
    const trimmed = text.trim();
    return trimmed === "" ? undefined : trimmed;
  } catch (error) {
    if (error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

export async function migrateGlmApiKey(credentials) {
  if (credentials === undefined) return;
  const current = await readGlmRecord(credentials, GLM_RECORD_KEY);
  const legacy = current === undefined ? await readGlmRecord(credentials, GLM_LEGACY_RECORD_KEY) : undefined;
  if (legacy !== undefined) {
    await credentials.modifyRecord(GLM_RECORD_KEY, (existing) => {
      if (existing !== undefined && existing.kind === "api-key" && typeof existing.key === "string" && existing.key.trim() !== "") return existing;
      return { kind: "api-key", key: legacy };
    });
  }
  const path = join(homedir(), ".glm-quota", "api-key");
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return;
    throw error;
  }
  const trimmed = text.trim();
  if (trimmed !== "") {
    await credentials.modifyRecord(GLM_RECORD_KEY, (existing) => {
      if (existing !== undefined && existing.kind === "api-key" && typeof existing.key === "string" && existing.key.trim() !== "") return existing;
      return { kind: "api-key", key: trimmed };
    });
  }
  // 旧文件移走而不删除：保留用户原 Key 的最后一份实体，且不覆盖已有备份。
  const backup = path + ".migrated";
  let backupExists = false;
  try {
    await access(backup);
    backupExists = true;
  } catch (error) {
    if (!error || error.code !== "ENOENT") throw error;
  }
  if (!backupExists) {
    try {
      await rename(path, backup);
    } catch (error) {
      if (!error || (error.code !== "ENOENT" && error.code !== "EEXIST")) throw error;
    }
  }
}

function pickGlmWindow(limits, unit) {
  return limits.find((item) => item && typeof item === "object" && (item.type === "CREDIT_LIMIT" || item.type === "TOKENS_LIMIT") && item.unit === unit);
}

export function glmWindow(raw, kind) {
  if (raw === undefined) return undefined;
  const used = typeof raw.percentage === "number" && Number.isFinite(raw.percentage)
    ? Math.max(0, Math.min(100, raw.percentage))
    : undefined;
  if (used === undefined) return undefined;
  const resetsAtMs = typeof raw.nextResetTime === "number" && Number.isFinite(raw.nextResetTime) && raw.nextResetTime > 0
    ? raw.nextResetTime
    : undefined;
  return windowEntry(kind, clampPercent(100 - used), resetsAtMs);
}

export async function loadGlm(credentials) {
  const apiKey = await readGlmApiKey(credentials);
  if (apiKey === undefined) return { status: "no-key" };
  const response = await fetch(GLM_QUOTA_URL, {
    headers: { Authorization: apiKey, Accept: "application/json" },
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.json().catch(() => ({}));
  if (response.status === 401 || response.status === 403) {
    return {
      status: "error",
      authError: true,
      statusCode: response.status,
      message: response.status === 401
        ? "GLM API key invalid or expired (HTTP 401)"
        : "GLM quota access forbidden (HTTP 403)",
    };
  }
  if (!response.ok) {
    const retryAfterMs = parseRetryAfterMs(response.headers);
    return {
      status: "error",
      message: `quota HTTP ${response.status}`,
      statusCode: response.status,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }
  if (!body || body.code !== 200) {
    const detail = body && typeof body.msg === "string" && body.msg !== "" ? `: ${body.msg}` : "";
    return { status: "error", message: `quota code ${body ? body.code : "?"}${detail}` };
  }
  const limits = body && body.data && Array.isArray(body.data.limits) ? body.data.limits : [];
  const windows = [glmWindow(pickGlmWindow(limits, 3), "5h"), glmWindow(pickGlmWindow(limits, 6), "week")].filter(Boolean);
  if (windows.length === 0) return { status: "error", message: "no quota windows returned" };
  const plan = body && body.data && typeof body.data.level === "string" ? body.data.level : undefined;
  return plan === undefined ? { status: "ok", windows } : { status: "ok", plan, windows };
}
