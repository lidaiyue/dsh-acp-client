import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { PassThrough } from "node:stream";
import { test } from "node:test";

import {
  agyCandidates,
  createAgyResidentClient,
  decodeKeychainValue,
  loadAgy,
  loadFromCli,
  parseAcpUsage,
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

test("loadAgy awaits the full CLI result without partial or HTTP calls and coalesces concurrent calls", async () => {
  const previous = process.env.ANTIGRAVITY_ACCESS_TOKEN;
  process.env.ANTIGRAVITY_ACCESS_TOKEN = "env-token";
  const now = 10_000_000;
  let releaseCli;
  let cliCalls = 0;
  let httpCalls = 0;
  const cliLoader = () => {
    cliCalls++;
    return new Promise((resolve) => { releaseCli = resolve; });
  };
  const fetcher = async () => {
    httpCalls++;
    throw new Error("HTTP should not be called when CLI succeeds");
  };
  try {
    const firstPromise = loadAgy(fetcher, () => now, cliLoader, false);
    const secondPromise = loadAgy(fetcher, () => now, cliLoader, false);
    await Promise.resolve();
    assert.equal(cliCalls, 1);

    releaseCli(parseCliQuota(CLI_OUTPUT));
    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    assert.equal(first.status, "ok");
    assert.equal(first.partial, undefined);
    assert.equal(first.windows.length, 4);
    assert.deepEqual(second, first);
    assert.equal(httpCalls, 0);

    let forcedCalls = 0;
    const forced = await loadAgy(fetcher, () => now, async () => {
      forcedCalls++;
      return parseCliQuota(CLI_OUTPUT);
    }, true);
    assert.equal(forced.status, "ok");
    assert.equal(forced.partial, undefined);
    assert.equal(forcedCalls, 1);
    assert.equal(httpCalls, 0);
  } finally {
    releaseCli?.(parseCliQuota(CLI_OUTPUT));
    if (previous === undefined) delete process.env.ANTIGRAVITY_ACCESS_TOKEN;
    else process.env.ANTIGRAVITY_ACCESS_TOKEN = previous;
  }
});

test("loadAgy applies a CLI failure cooldown, allows force override, and surfaces the CLI reason on HTTP errors", async () => {
  const previous = process.env.ANTIGRAVITY_ACCESS_TOKEN;
  process.env.ANTIGRAVITY_ACCESS_TOKEN = "env-token";
  let now = 20_000_000;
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

    // 强制刷新应绕过冷却期立即重试 CLI。
    await loadAgy(fetcher, () => now, cliLoader, true);
    assert.equal(cliCalls, 2);

    now += 5 * 60 * 1000;
    await loadAgy(fetcher, () => now, cliLoader);
    assert.equal(cliCalls, 3);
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

test("loadAgy falls back to HTTP without partial when CLI fails and recovers to CLI on force", async () => {
  const previous = process.env.ANTIGRAVITY_ACCESS_TOKEN;
  process.env.ANTIGRAVITY_ACCESS_TOKEN = "env-token";
  let now = 50_000_000;
  let shouldFail = true;
  let cliCalls = 0;
  let httpCalls = 0;
  const cliLoader = async () => {
    cliCalls++;
    if (shouldFail) throw new Error("CLI timed out");
    return parseCliQuota(CLI_OUTPUT);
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
  const fetcher = async (url) => {
    httpCalls++;
    return {
      ok: true,
      status: 200,
      json: async () => (url.includes("retrieveUserQuotaSummary") ? summary : userQuota),
    };
  };
  try {
    const fallback = await loadAgy(fetcher, () => now, cliLoader, false);
    assert.equal(fallback.status, "ok");
    assert.equal(fallback.partial, undefined);
    assert.equal(cliCalls, 1);
    assert.equal(httpCalls, 2);

    shouldFail = false;
    now += 1000;
    const recovered = await loadAgy(fetcher, () => now, cliLoader, true);
    assert.equal(recovered.status, "ok");
    assert.equal(recovered.partial, undefined);
    assert.equal(recovered.windows.length, 4);
    assert.equal(cliCalls, 2);
    assert.equal(httpCalls, 2);

    // 成功后冷却已清除，后续非强制刷新直接走 CLI，不走 HTTP。
    now += 1000;
    const next = await loadAgy(fetcher, () => now, cliLoader, false);
    assert.equal(next.status, "ok");
    assert.equal(next.partial, undefined);
    assert.equal(cliCalls, 3);
    assert.equal(httpCalls, 2);
  } finally {
    if (previous === undefined) delete process.env.ANTIGRAVITY_ACCESS_TOKEN;
    else process.env.ANTIGRAVITY_ACCESS_TOKEN = previous;
  }
});

test("loadAgy returns signed-out via HTTP fallback when CLI fails and HTTP returns 401", async () => {
  const previous = process.env.ANTIGRAVITY_ACCESS_TOKEN;
  process.env.ANTIGRAVITY_ACCESS_TOKEN = "env-token";
  const now = 80_000_000;
  const cliLoader = async () => {
    throw new Error("CLI unavailable");
  };
  const fetcher = async () => ({ ok: false, status: 401, json: async () => ({}) });
  try {
    const result = await loadAgy(fetcher, () => now, cliLoader, true);
    assert.deepEqual(result, { status: "signed-out" });
  } finally {
    if (previous === undefined) delete process.env.ANTIGRAVITY_ACCESS_TOKEN;
    else process.env.ANTIGRAVITY_ACCESS_TOKEN = previous;
  }
});

test("loadAgy preserves transient CLI error instead of returning signed-out when no HTTP credential exists", async () => {
  const now = 90_000_000;
  const noCred = async () => undefined;
  const neverFetch = async () => {
    throw new Error("HTTP should not be called without credential");
  };

  // 临时故障（如超时）不能被无凭据回退伪装成 signed-out。
  const timeoutErr = Object.assign(new Error("agy timed out after 15000ms"), { code: "ETIMEDOUT" });
  const transient = await loadAgy(neverFetch, () => now, async () => { throw timeoutErr; }, true, noCred);
  assert.deepEqual(transient, { status: "error", message: "agy timed out after 15000ms" });
  assert.equal("noCredential" in transient, false);

  // CLI 不存在且无 HTTP 凭据时仍返回干净的 signed-out。
  const missingErr = Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" });
  const missing = await loadAgy(neverFetch, () => now, async () => { throw missingErr; }, true, noCred);
  assert.deepEqual(missing, { status: "signed-out" });

  // CLI 明确提示未登录且无 HTTP 凭据时返回干净的 signed-out。
  const authOut = await loadAgy(neverFetch, () => now, async () => { throw new Error("Not logged in"); }, true, noCred);
  assert.deepEqual(authOut, { status: "signed-out" });
});

test("loadAgy bounds HTTP fallback duration with budget timeout", async () => {
  const now = 95_000_000;
  const credReader = async () => ({ accessToken: "tok" });
  const hangingFetch = (_url, init) => new Promise((_resolve, reject) => {
    const onAbort = () => reject(init.signal.reason || new Error("aborted"));
    if (init.signal.aborted) onAbort();
    else init.signal.addEventListener("abort", onAbort, { once: true });
  });
  const started = Date.now();
  const res = await loadAgy(
    hangingFetch,
    () => now,
    async () => { throw new Error("CLI timed out"); },
    true,
    credReader,
    60,
  );
  assert.equal(res.status, "error");
  assert.match(res.message, /CLI: CLI timed out/);
  assert.equal(Date.now() - started < 1500, true);
});

const ACP_USAGE_TEXT = [
  "### Session",
  "- Context: 0 / 1048576 tokens (0%)",
  "- Total tokens: 0",
  "",
  "### Quota",
  "- **Gemini Models**",
  "  - Weekly Limit Remaining: 32.5% (resets 2027-01-04 02:31 UTC)",
  "  - Five Hour Limit Remaining: 86% (resets 2027-01-01 09:27 UTC)",
  "- **Claude and GPT models**",
  "  - Weekly Limit Remaining: 50% (resets 2027-01-02 06:14 UTC)",
  "  - Five Hour Limit Remaining: 100%",
  "  - Disabled Window: currently unavailable",
].join("\n");

function makeMockAcpSpawner({ onPrompt, onSpawn } = {}) {
  let spawnCount = 0;
  let promptCount = 0;
  const children = [];
  const spawnArgs = [];
  const spawner = (command, args, opts) => {
    spawnCount++;
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killedWith = [];
    child.closed = false;
    child.kill = (signal = "SIGTERM") => {
      child.killedWith.push(signal);
      if (!child.closed) {
        child.closed = true;
        setImmediate(() => child.emit("close", null, signal));
      }
      return true;
    };
    const send = (msg) => {
      if (!child.closed) child.stdout.write(JSON.stringify(msg) + "\n");
    };
    let inBuf = "";
    child.stdin.on("data", (chunk) => {
      inBuf += chunk.toString("utf8");
      let idx;
      while ((idx = inBuf.indexOf("\n")) >= 0) {
        const line = inBuf.slice(0, idx).trim();
        inBuf = inBuf.slice(idx + 1);
        if (line === "") continue;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === "session/new") {
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: `sess-${spawnCount}` } });
        } else if (msg.method === "session/prompt") {
          promptCount++;
          const ctx = { child, send, msg, spawnIndex: spawnCount, promptIndex: promptCount };
          if (typeof onPrompt === "function") {
            onPrompt(ctx);
          } else {
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ACP_USAGE_TEXT } } },
            });
            send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }
        }
      }
    });
    const entry = { command, args, opts, child };
    children.push(entry);
    spawnArgs.push(entry);
    onSpawn?.(entry, spawnCount);
    return child;
  };
  return {
    spawner,
    get spawnCount() { return spawnCount; },
    get promptCount() { return promptCount; },
    children,
    spawnArgs,
  };
}

test("parseAcpUsage parses quota markdown, handles UTC/offsets, and rejects ambiguous CST", () => {
  const parsed = parseAcpUsage(ACP_USAGE_TEXT);
  assert.equal(parsed.status, "ok");
  assert.deepEqual(parsed.windows.map((w) => [w.group, w.kind, w.remainingPercent]), [
    ["Gemini", "week", 32.5],
    ["Gemini", "5h", 86],
    ["Claude and GPT", "week", 50],
    ["Claude and GPT", "5h", 100],
  ]);
  assert.equal(parsed.windows[0].resetsAtMs, Date.parse("2027-01-04T02:31:00Z"));
  assert.equal(parsed.windows[1].resetsAtMs, Date.parse("2027-01-01T09:27:00Z"));
  assert.equal(parsed.windows[3].resetsAtMs, undefined);

  const tzTest = parseAcpUsage([
    "### Quota",
    "- **Gemini Models**",
    "  - Weekly Limit Remaining: 40% (resets 2027-01-04 10:31 CST)",
    "  - Five Hour Limit Remaining: 80% (resets 2027-01-01 17:27 +08:00)",
  ].join("\n"));
  assert.equal(tzTest.windows[0].resetsAtMs, undefined);
  assert.equal(tzTest.windows[1].resetsAtMs, Date.parse("2027-01-01T09:27:00Z"));

  assert.throws(() => parseAcpUsage(""), /empty/);
  assert.throws(() => parseAcpUsage("### Session\n- Total tokens: 0"), /no quota windows/);
});

test("createAgyResidentClient reuses process, coalesces calls, respawns on crash, and strips secrets", async () => {
  const prevSecret = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "sk-should-not-leak";
  const mock = makeMockAcpSpawner({
    onPrompt({ send, msg, spawnIndex, promptIndex }) {
      if (spawnIndex === 1 && promptIndex === 3) {
        // 模拟外部进程意外崩溃，应自动重拉并重试一次。
        mock.children[0].child.closed = true;
        mock.children[0].child.emit("close", 1, null);
        return;
      }
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ACP_USAGE_TEXT } } },
        });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }, 15);
    },
  });
  const client = createAgyResidentClient({
    spawner: mock.spawner,
    candidatesOf: () => ["agy"],
    platform: "darwin",
    idleTtlMs: 0,
  });
  try {
    const [r1, r2] = await Promise.all([client.query(), client.query()]);
    assert.equal(r1.status, "ok");
    assert.deepEqual(r2, r1);
    assert.equal(mock.spawnCount, 1);
    assert.equal(mock.promptCount, 1);

    // 验证传递 TZ=UTC 且剥离了无关环境变量，同时在 darwin 下隔离 --gemini-dir。
    const spawned = mock.spawnArgs[0];
    assert.equal(spawned.opts.env.TZ, "UTC");
    assert.equal(spawned.opts.env.OPENAI_API_KEY, undefined);
    assert.equal(spawned.args.includes("--gemini-dir"), true);

    const r3 = await client.query();
    assert.equal(r3.status, "ok");
    assert.equal(mock.spawnCount, 1);
    assert.equal(mock.promptCount, 2);

    // 第 3 次请求触发崩溃，客户端应重拉第 2 个进程并成功返回。
    const r4 = await client.query();
    assert.equal(r4.status, "ok");
    assert.equal(mock.spawnCount, 2);
    assert.equal(mock.promptCount, 4);
  } finally {
    client.dispose({ immediate: true });
    if (prevSecret === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevSecret;
  }
});

test("createAgyResidentClient auto-disposes on idle TTL and aborts on unexpected tool_call", async () => {
  const idleMock = makeMockAcpSpawner();
  const idleClient = createAgyResidentClient({
    spawner: idleMock.spawner,
    candidatesOf: () => ["agy"],
    idleTtlMs: 40,
    killGraceMs: 50,
  });
  try {
    const res = await idleClient.query();
    assert.equal(res.status, "ok");
    const stateDir = idleMock.spawnArgs[0].opts.cwd;
    assert.equal(existsSync(stateDir), true);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(idleMock.children[0].child.killedWith.length > 0, true);
    assert.equal(existsSync(stateDir), false);
  } finally {
    idleClient.dispose({ immediate: true });
  }

  const badMock = makeMockAcpSpawner({
    onPrompt({ send }) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "tool_call", toolCallId: "t1" } },
      });
    },
  });
  const badClient = createAgyResidentClient({
    spawner: badMock.spawner,
    candidatesOf: () => ["agy"],
    idleTtlMs: 0,
  });
  try {
    await assert.rejects(() => badClient.query(), /unexpected ACP update during \/usage: tool_call/);
    assert.equal(badMock.children[0].child.killedWith.includes("SIGKILL"), true);
    assert.equal(existsSync(badMock.spawnArgs[0].opts.cwd), false);
  } finally {
    badClient.dispose({ immediate: true });
  }
});
