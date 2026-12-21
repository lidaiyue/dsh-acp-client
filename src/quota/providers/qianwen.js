import { createReadStream } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { readFile, stat } from "node:fs/promises";

import { expandHome, parseFiniteNumber } from "../shared.js";

const LEDGER_CACHE_MAX = 16;
const MAX_LEDGER_BYTES = 16 * 1024 * 1024;
const ledgerCache = new Map();

function qwenDataRoots(env = process.env, home = homedir()) {
  const roots = [];
  for (const key of ["QWEN_RUNTIME_DIR", "QWEN_HOME"]) {
    const expanded = expandHome(env[key], home);
    if (expanded !== "") roots.push(expanded);
  }
  roots.push(join(home, ".qwen"));
  return [...new Set(roots)];
}

function localDayKey(date) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function accumulateQwenEntry(line, today, state) {
  const trimmed = line.trim();
  if (trimmed === "") return;
  let entry;
  try {
    entry = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (entry === null || typeof entry !== "object") return;
  let total = parseFiniteNumber(entry.totalTokens);
  let hasTokenField = total !== undefined;
  if (total === undefined) {
    let sum = 0;
    for (const key of ["inputTokens", "outputTokens", "cachedTokens", "thoughtsTokens"]) {
      const value = parseFiniteNumber(entry[key]);
      if (value !== undefined) {
        hasTokenField = true;
        sum += value;
      }
    }
    total = sum;
  }
  if (!hasTokenField || !Number.isFinite(total) || total < 0) return;
  state.monthTokens += total;
  state.requests += 1;
  let day = typeof entry.localDate === "string" ? entry.localDate : "";
  if (day === "" && entry.timestamp !== undefined) {
    const timestamp = new Date(entry.timestamp);
    if (!Number.isNaN(timestamp.getTime())) day = localDayKey(timestamp);
  }
  if (day === today) state.todayTokens += total;
}

export function parseQwenUsageLedger(text, now = Date.now()) {
  const date = new Date(now);
  const today = localDayKey(date);
  const state = { monthTokens: 0, todayTokens: 0, requests: 0 };
  const lines = String(text ?? "").split(/\r?\n/);
  for (const line of lines) {
    accumulateQwenEntry(line, today, state);
  }
  return {
    monthTokens: Math.round(state.monthTokens),
    todayTokens: Math.round(state.todayTokens),
    requests: state.requests,
  };
}

async function streamQwenUsageLedger(path, today) {
  const state = { monthTokens: 0, todayTokens: 0, requests: 0 };
  const stream = createReadStream(path, { encoding: "utf8", highWaterMark: 64 * 1024 });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      accumulateQwenEntry(line, today, state);
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return {
    monthTokens: Math.round(state.monthTokens),
    todayTokens: Math.round(state.todayTokens),
    requests: state.requests,
  };
}

async function hasQwenCredential(roots, env) {
  for (const key of ["BAILIAN_CODING_PLAN_API_KEY", "DASHSCOPE_API_KEY", "QWEN_API_KEY"]) {
    if (typeof env[key] === "string" && env[key].trim() !== "") return true;
  }
  for (const root of roots) {
    try {
      await stat(join(root, "oauth_creds.json"));
      return true;
    } catch {}
    try {
      const text = await readFile(join(root, "settings.json"), "utf8");
      const settings = JSON.parse(text);
      const selected = settings && settings.security && settings.security.auth ? settings.security.auth.selectedType : undefined;
      if (typeof selected === "string" && selected.trim() !== "") return true;
      const settingsEnv = settings && typeof settings.env === "object" && settings.env !== null ? settings.env : {};
      for (const key of Object.keys(settingsEnv)) {
        const value = settingsEnv[key];
        if (typeof value !== "string" || value.trim() === "") continue;
        if (/(BAILIAN|DASHSCOPE|QWEN).*KEY/i.test(key) || value.trim().startsWith("sk-sp-")) return true;
      }
    } catch {}
  }
  return false;
}

async function readQwenLedgerUsage(roots, now) {
  const date = new Date(now);
  const today = localDayKey(date);
  const month = today.slice(0, 7);
  for (const root of roots) {
    const path = join(root, "usage", `token-usage-${month}.jsonl`);
    let info;
    try {
      info = await stat(path);
    } catch (error) {
      if (error && error.code === "ENOENT") continue;
      throw error;
    }
    const cacheKey = `${path}\0${info.mtimeMs}\0${info.size}\0${today}`;
    const cached = ledgerCache.get(cacheKey);
    if (cached !== undefined) return { path, month, usage: cached };
    if (info.size > MAX_LEDGER_BYTES) {
      throw new Error(`Qwen usage ledger exceeds ${Math.round(MAX_LEDGER_BYTES / (1024 * 1024))} MiB limit`);
    }
    let usage;
    try {
      usage = await streamQwenUsageLedger(path, today);
    } catch (error) {
      if (error && error.code === "ENOENT") continue;
      throw error;
    }
    if (ledgerCache.size >= LEDGER_CACHE_MAX) {
      const oldestKey = ledgerCache.keys().next().value;
      ledgerCache.delete(oldestKey);
    }
    ledgerCache.set(cacheKey, usage);
    return { path, month, usage };
  }
  return { path: undefined, month, usage: { monthTokens: 0, todayTokens: 0, requests: 0 } };
}

export async function loadQianwen(options = {}) {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const now = typeof options.now === "function" ? options.now() : Date.now();
  const roots = qwenDataRoots(env, home);
  const credential = await hasQwenCredential(roots, env);
  const ledger = await readQwenLedgerUsage(roots, now);
  if (!credential && ledger.path === undefined) return { status: "signed-out" };
  return {
    status: "ok",
    usage: {
      month: ledger.month,
      monthTokens: ledger.usage.monthTokens,
      todayTokens: ledger.usage.todayTokens,
      requests: ledger.usage.requests,
    },
    detail: `Qwen Code 本地用量（${ledger.month}）`,
    windows: [],
  };
}
