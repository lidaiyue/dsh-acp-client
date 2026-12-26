import assert from "node:assert/strict";
import { test } from "node:test";

import {
  agyCandidates,
  decodeKeychainValue,
  loadAgy,
  loadFromCli,
  parseCliQuota,
  parseCredentialDocument,
  parseGeminiQuota,
  parseQuotaSummary,
  refreshAccess,
  run,
  selectCredential,
} from "../src/quota/providers/agy.js";

const CLI_OUTPUT = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t96%\t2026-12-04T01:20:00Z\n",
  usage: { total_tokens: 0 },
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.9534, reset_time: "2026-12-04T01:20:00Z" },
            { id: "gemini-5h", window: "5h", remaining_fraction: 0.8299, reset_time: "2026-11-27T06:20:00Z" },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            { id: "3p-weekly", window: "weekly", remaining_fraction: 1, reset_time: "2026-12-02T06:10:30Z" },
            { id: "3p-5h", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
          ],
        },
      ],
    },
  },
});

test("parseCliQuota keeps the panel order and all four windows", () => {
  const parsed = parseCliQuota(CLI_OUTPUT);
  assert.equal(parsed.status, "ok");
  assert.deepEqual(parsed.windows.map((item) => item.kind), ["week", "5h", "week", "5h"]);
  assert.deepEqual(parsed.windows.map((item) => item.remainingPercent), [95.3, 83, 100, 100]);
  assert.deepEqual(parsed.windows.map((item) => item.group), ["Gemini", "Gemini", "Claude and GPT", "Claude and GPT"]);
  assert.equal(parsed.windows[0].resetsAtMs, Date.parse("2026-12-04T01:20:00Z"));
  // 1970 表示这个窗口当前没有重置时间。
  assert.equal(parsed.windows[3].resetsAtMs, undefined);
});

test("parseCliQuota rejects failed or empty results", () => {
  assert.throws(() => parseCliQuota(JSON.stringify({ status: "ERROR" })), /status ERROR/);
  assert.throws(() => parseCliQuota(JSON.stringify({ status: "SUCCESS", command: { data: { groups: [] } } })), /no windows/);
  assert.throws(() => parseCliQuota("not json"), /did not return JSON/);
});

test("loadFromCli only continues to next candidate on missing binary errors", async () => {
  const tried = [];
  const res = await loadFromCli(async (cmd) => {
    tried.push(cmd);
    if (cmd === "agy") {
      const err = new Error("not found");
      err.code = "ENOENT";
      throw err;
    }
    return CLI_OUTPUT;
  }, ["agy", "/usr/local/bin/agy", "/opt/agy"]);
  assert.equal(res.status, "ok");
  assert.deepEqual(tried, ["agy", "/usr/local/bin/agy"]);

  const timedOut = [];
  await assert.rejects(
    loadFromCli(async (cmd) => {
      timedOut.push(cmd);
      const err = new Error("timed out");
      err.code = "ETIMEDOUT";
      throw err;
    }, ["agy", "/usr/local/bin/agy", "/opt/agy"]),
    /timed out/,
  );
  // 已找到二进制但运行超时，不应再重复执行后续候选路径。
  assert.deepEqual(timedOut, ["agy"]);
});

test("parseQuotaSummary maps the third-party group without reordering", () => {
  const windows = parseQuotaSummary({
    groups: [{
      displayName: "Claude and GPT models",
      buckets: [
        { bucketId: "3p-weekly", window: "weekly", remainingFraction: 0.08, resetTime: "2026-12-03T06:10:30Z" },
        { bucketId: "3p-5h", window: "5h", remainingFraction: 0.5 },
        { bucketId: "3p-5h", window: "5h", remainingFraction: null },
        { bucketId: "3p-weekly", window: "weekly", remainingFraction: 1, disabled: true },
      ],
    }],
  });
  assert.deepEqual(windows.map((item) => item.remainingPercent), [8, 50]);
  assert.equal(windows[0].group, "Claude and GPT");
});

test("parseGeminiQuota takes the tightest Gemini bucket with a reset time", () => {
  const nowMs = Date.parse("2026-11-27T04:00:00Z");
  const window = parseGeminiQuota({
    buckets: [
      { modelId: "claude-opus-5-5-high", remainingFraction: 0.2, resetTime: "2026-11-27T07:40:00Z" },
      { modelId: "gemini-3-flash", remainingFraction: 0.83, resetTime: "2026-11-27T06:20:00Z" },
      { modelId: "gemini-3.1-flash-lite", remainingFraction: 0.61, resetTime: "2026-11-27T06:20:00Z" },
      { modelId: "tab_flash_lite_preview", remainingFraction: 0.1 },
    ],
  }, nowMs);
  assert.equal(window.kind, "5h");
  assert.equal(window.remainingPercent, 61);
  assert.equal(window.group, "Gemini");
  assert.equal(parseGeminiQuota({ buckets: [] }, nowMs), undefined);

  // 当周限额比 5h 更紧时，上游 retrieveUserQuota 直接返回周限额（重置时间 > 6h），应判为 week 而非 5h。
  const weeklyTight = parseGeminiQuota({
    buckets: [
      { modelId: "gemini-3-flash", remainingFraction: 0.189, resetTime: "2026-12-01T02:30:00Z" },
    ],
  }, nowMs);
  assert.equal(weeklyTight.kind, "week");
  assert.equal(weeklyTight.remainingPercent, 18.9);
  assert.equal(weeklyTight.group, "Gemini");
});

test("agyCandidates prefers the override, then PATH, then the default install", () => {
  assert.deepEqual(agyCandidates({ AGY_BIN: "/opt/agy" }, "/home/me"), [
    "/opt/agy",
    "agy",
    "/home/me/.local/bin/agy",
    "/home/me/.local/bin/agy.real",
  ]);
});

test("decodeKeychainValue accepts both the go-keyring wrapper and raw JSON", () => {
  const document = { token: { access_token: "abc", refresh_token: "def", expiry: "2026-11-27T10:00:00Z" } };
  const wrapped = "go-keyring-base64:" + Buffer.from(JSON.stringify(document)).toString("base64");
  assert.deepEqual(decodeKeychainValue(wrapped), document);
  assert.deepEqual(decodeKeychainValue(JSON.stringify(document)), document);
  assert.equal(decodeKeychainValue(""), undefined);
  assert.equal(decodeKeychainValue("not json"), undefined);
});

test("parseCredentialDocument reads the oauth token block", () => {
  const credential = parseCredentialDocument({
    token: { access_token: "abc", refresh_token: "def", expiry: "2026-11-27T10:00:00Z", token_type: "Bearer" },
    auth_method: "consumer",
  });
  assert.equal(credential.accessToken, "abc");
  assert.equal(credential.refreshToken, "def");
  assert.equal(credential.expiresAtMs, Date.parse("2026-11-27T10:00:00Z"));
  assert.equal(parseCredentialDocument({ token: {} }), undefined);
});

test("selectCredential clears cache on sign-out and account switch", () => {
  const cached = { accessToken: "new-a", refreshToken: "ref-a", expiresAtMs: 2000 };
  const storedOlder = { accessToken: "old-a", refreshToken: "ref-a", expiresAtMs: 1000 };
  const storedNewer = { accessToken: "cli-a", refreshToken: "ref-a", expiresAtMs: 3000 };
  const otherAccount = { accessToken: "old-b", refreshToken: "ref-b", expiresAtMs: 1000 };

  assert.equal(selectCredential(undefined, cached), undefined);
  assert.equal(selectCredential(storedOlder, cached), cached);
  assert.equal(selectCredential(storedNewer, cached), storedNewer);
  assert.equal(selectCredential(otherAccount, cached), otherAccount);
});

test("refreshAccess requires ANTIGRAVITY_OAUTH_CLIENT_SECRET instead of hardcoding a secret", async () => {
  await assert.rejects(
    refreshAccess({ accessToken: "a", refreshToken: "r" }, async () => {
      throw new Error("should not fetch");
    }, {}),
    (error) => /ANTIGRAVITY_OAUTH_CLIENT_SECRET/.test(error.message) && error.kind === "config",
  );
});

test("refreshAccess keeps the rotated refresh token bound to its original keychain session", async () => {
  const stored = { accessToken: "old-access", refreshToken: "ref-old", expiresAtMs: 1000 };
  const env = { ANTIGRAVITY_OAUTH_CLIENT_SECRET: "secret" };
  const fetcher = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ access_token: "new-access", refresh_token: "ref-new", expires_in: 3600 }),
  });
  const rotated = await refreshAccess(stored, fetcher, env);
  assert.equal(rotated.accessToken, "new-access");
  assert.equal(rotated.refreshToken, "ref-new");
  assert.equal(rotated.originRefreshToken, "ref-old");
  assert.equal(selectCredential(stored, rotated), rotated);

  const rotatedAgain = await refreshAccess(rotated, async () => ({
    ok: true,
    status: 200,
    json: async () => ({ access_token: "newer-access", refresh_token: "ref-newer", expires_in: 3600 }),
  }), env);
  assert.equal(rotatedAgain.originRefreshToken, "ref-old");
  assert.equal(selectCredential(stored, rotatedAgain), rotatedAgain);
});

test("loadAgy returns the fast HTTP partial result while the CLI refresh continues", async () => {
  const previous = process.env.ANTIGRAVITY_ACCESS_TOKEN;
  process.env.ANTIGRAVITY_ACCESS_TOKEN = "env-token";
  const now = 10_000_000;
  let releaseCli;
  let cliCalls = 0;
  const cliLoader = () => {
    cliCalls++;
    return new Promise((resolve) => { releaseCli = resolve; });
  };
  const summary = {
    groups: [{
      displayName: "Claude and GPT models",
      buckets: [{ window: "weekly", remainingFraction: 0.5, resetTime: "2026-12-24T03:29:59Z" }],
    }],
  };
  const userQuota = {
    buckets: [{ modelId: "gemini-3-flash", remainingFraction: 0.8, resetTime: "2026-12-21T02:31:03Z" }],
  };
  const fetcher = async (url) => ({
    ok: true,
    status: 200,
    json: async () => (url.includes("retrieveUserQuotaSummary") ? summary : userQuota),
  });
  try {
    const partial = await loadAgy(fetcher, () => now, cliLoader, false);
    assert.equal(partial.status, "ok");
    assert.equal(partial.partial, true);
    assert.equal(cliCalls, 1);
    assert.deepEqual(partial.windows.map((w) => [w.kind, w.group]), [
      ["5h", "Gemini"],
      ["week", "Claude and GPT"],
    ]);

    releaseCli(parseCliQuota(CLI_OUTPUT));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const full = await loadAgy(fetcher, () => now, cliLoader, false);
    assert.equal(full.partial, undefined);
    assert.equal(full.windows.length, 4);
    assert.equal(cliCalls, 1);

    let secondRelease;
    let secondCalls = 0;
    const forcedCli = () => {
      secondCalls++;
      return new Promise((resolve) => { secondRelease = resolve; });
    };
    const forced = await loadAgy(fetcher, () => now, forcedCli, true);
    assert.equal(forced.partial, true);
    assert.equal(secondCalls, 1);
    secondRelease(parseCliQuota(CLI_OUTPUT));
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    if (previous === undefined) delete process.env.ANTIGRAVITY_ACCESS_TOKEN;
    else process.env.ANTIGRAVITY_ACCESS_TOKEN = previous;
  }
});

test("loadAgy applies a CLI failure cooldown and surfaces the CLI reason on HTTP errors", async () => {
  const previous = process.env.ANTIGRAVITY_ACCESS_TOKEN;
  process.env.ANTIGRAVITY_ACCESS_TOKEN = "env-token";
  let now = 10_000;
  let cliCalls = 0;
  const cliLoader = async () => {
    cliCalls++;
    throw new Error("CLI timed out");
  };
  const fetcher = async () => ({ ok: false, status: 502, json: async () => ({}) });
  try {
    const first = await loadAgy(fetcher, () => now, cliLoader);
    assert.equal(first.status, "error");
    assert.match(first.message, /quota HTTP 502/);
    assert.match(first.message, /CLI: CLI timed out/);
    assert.equal(cliCalls, 1);

    now += 1000;
    await loadAgy(fetcher, () => now, cliLoader);
    assert.equal(cliCalls, 1);

    now += 5 * 60 * 1000;
    await loadAgy(fetcher, () => now, cliLoader);
    assert.equal(cliCalls, 2);
  } finally {
    if (previous === undefined) delete process.env.ANTIGRAVITY_ACCESS_TOKEN;
    else process.env.ANTIGRAVITY_ACCESS_TOKEN = previous;
  }
});

test("run enforces a hard timeout even when the child ignores SIGTERM", async () => {
  const started = Date.now();
  await assert.rejects(
    run(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { timeout: 200 }),
    (error) => error && error.code === "ETIMEDOUT" && error.killed === true,
  );
  assert.equal(Date.now() - started < 3000, true);
});

test("loadAgy clears pending after a background CLI failure while HTTP is still healthy", async () => {
  const previous = process.env.ANTIGRAVITY_ACCESS_TOKEN;
  process.env.ANTIGRAVITY_ACCESS_TOKEN = "env-token";
  let now = 50_000_000;
  let rejectCli;
  const cliLoader = () => new Promise((_, reject) => { rejectCli = reject; });
  const summary = {
    groups: [{
      displayName: "Claude and GPT models",
      buckets: [{ window: "weekly", remainingFraction: 0.5, resetTime: "2026-12-24T03:29:59Z" }],
    }],
  };
  const userQuota = {
    buckets: [{ modelId: "gemini-3-flash", remainingFraction: 0.8, resetTime: "2026-12-21T02:31:03Z" }],
  };
  const fetcher = async (url) => ({
    ok: true,
    status: 200,
    json: async () => (url.includes("retrieveUserQuotaSummary") ? summary : userQuota),
  });
  try {
    const partial = await loadAgy(fetcher, () => now, cliLoader, false);
    assert.equal(partial.status, "ok");
    assert.equal(partial.partial, true);

    rejectCli(new Error("CLI timed out"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    now += 1000;
    const settled = await loadAgy(fetcher, () => now, cliLoader, false);
    assert.equal(settled.status, "ok");
    assert.equal(settled.partial, undefined);
  } finally {
    if (previous === undefined) delete process.env.ANTIGRAVITY_ACCESS_TOKEN;
    else process.env.ANTIGRAVITY_ACCESS_TOKEN = previous;
  }
});

test("loadAgy keeps fresh HTTP weekly Gemini quota and fills only missing 5h from CLI cache during pending", async () => {
  const previous = process.env.ANTIGRAVITY_ACCESS_TOKEN;
  process.env.ANTIGRAVITY_ACCESS_TOKEN = "env-token";
  let now = Date.parse("2026-12-24T16:30:00Z");
  const initialCli = parseCliQuota(JSON.stringify({
    status: "SUCCESS",
    command: {
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.2, reset_time: "2026-12-28T02:31:03Z" },
              { id: "gemini-5h", window: "5h", remaining_fraction: 0.764, reset_time: "2026-12-24T20:10:13Z" },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 1 },
              { id: "3p-5h", window: "5h", remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  }));
  const summary = {
    groups: [{
      displayName: "Claude and GPT models",
      buckets: [
        { window: "weekly", remainingFraction: 1 },
        { window: "5h", remainingFraction: 1 },
      ],
    }],
  };
  const userQuota = {
    buckets: [{ modelId: "gemini-3-flash", remainingFraction: 0.189, resetTime: "2026-12-28T02:31:03Z" }],
  };
  const fetcher = async (url) => ({
    ok: true,
    status: 200,
    json: async () => (url.includes("retrieveUserQuotaSummary") ? summary : userQuota),
  });
  let releaseSecondCli;
  let cliCount = 0;
  const cliLoader = () => {
    cliCount += 1;
    if (cliCount === 1) return Promise.resolve(initialCli);
    return new Promise((resolve) => { releaseSecondCli = resolve; });
  };
  try {
    // 首次拉取完成，写入 CLI 缓存（周剩 20%，5h 剩 76.4%）。
    const seeded = await loadAgy(fetcher, () => now, cliLoader, true);
    assert.equal(seeded.status, "ok");

    // 强制刷新：CLI 后台重跑期间，HTTP 返回了新鲜的周剩 18.9%（3天10小时后重置）。
    // 应保留新鲜的周剩 18.9%，只从缓存补齐 5h（76.4%），绝不把 18.9% 错标为 5h 或被旧 20% 覆盖。
    now += 1000;
    const partial = await loadAgy(fetcher, () => now, cliLoader, true);
    assert.equal(partial.status, "ok");
    assert.equal(partial.partial, true);
    const geminiWindows = partial.windows.filter((w) => w.group === "Gemini");
    assert.deepEqual(geminiWindows.map((w) => [w.kind, w.remainingPercent]), [
      ["week", 18.9],
      ["5h", 76.4],
    ]);
    assert.equal(geminiWindows[0].resetsAtMs, Date.parse("2026-12-28T02:31:03Z"));
    assert.equal(geminiWindows[1].resetsAtMs, Date.parse("2026-12-24T20:10:13Z"));

    releaseSecondCli(initialCli);
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    if (previous === undefined) delete process.env.ANTIGRAVITY_ACCESS_TOKEN;
    else process.env.ANTIGRAVITY_ACCESS_TOKEN = previous;
  }
});
