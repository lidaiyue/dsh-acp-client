import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  QUOTA_AGENT_IDS,
  QUOTA_STATUS_PATH,
  createQuotaRoute,
  createSnapshotStore,
  requestedQuotaAgents,
  wantsQuotaRefresh
} from "../src/quota/index.js";
import { glmWindow, readGlmApiKey } from "../src/quota/providers/glm.js";
import { parseGrokBilling } from "../src/quota/providers/grok.js";
import { parseChatgptUsage } from "../src/quota/providers/codex.js";
import { loadClaude, parseClaudeUsage, parseClaudeCredentialDocument } from "../src/quota/providers/claude.js";
import { kimiCredentialCandidates, loadKimi, parseKimiUsage } from "../src/quota/providers/kimi.js";
import { loadMiniMax, parseMiniMaxAuthDocument, parseMiniMaxRemains } from "../src/quota/providers/minimax.js";
import { loadQianwen, parseQwenUsageLedger } from "../src/quota/providers/qianwen.js";
import { destroyProxyAgents, proxiedFetch, resolveProxyUrl } from "../src/quota/proxy.js";
import { PRESETS_PATH, createPresetsRoute } from "../src/dsh/routes.js";

function tempDir() {
  return mkdtempSync(join(tmpdir(), "dsh-acp-quota-"));
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value), "utf8");
}

test("quota agent ids cover all nine ACP agents and route parses providers/refresh", () => {
  assert.deepEqual(QUOTA_AGENT_IDS, [
    "codebuddy", "claude", "codex", "grok", "agy", "kimi", "glm", "minimax", "qianwen"
  ]);
  assert.equal(QUOTA_STATUS_PATH, "/plugins/dsh-acp-client/quota/status");
  assert.deepEqual(
    requestedQuotaAgents({ url: "/plugins/dsh-acp-client/quota/status?providers=codex,grok,codex,bogus" }),
    ["codex", "grok"]
  );
  assert.deepEqual(requestedQuotaAgents({ url: "/plugins/dsh-acp-client/quota/status?providers=bogus" }), []);
  assert.deepEqual(requestedQuotaAgents({ url: "/plugins/dsh-acp-client/quota/status?providers=" }), QUOTA_AGENT_IDS);
  assert.equal(wantsQuotaRefresh({ headers: { "x-dsh-acp-quota-refresh": "1" } }), true);
  assert.equal(wantsQuotaRefresh({ headers: { "x-dsh-quota-refresh": "1" } }), true);
  assert.equal(wantsQuotaRefresh({ headers: {} }), false);
});

test("snapshot store fetches live, coalesces concurrent requests, and keeps last ok on failure", async () => {
  let clock = 1_000_000;
  let calls = 0;
  let release;
  let mode = "ok";
  let percent = 60;
  const store = createSnapshotStore(async () => {
    calls++;
    if (calls === 1) await new Promise((resolve) => { release = resolve; });
    if (mode === "fail") throw new Error("upstream down");
    return { status: "ok", windows: [{ kind: "week", remainingPercent: percent }] };
  }, () => clock);

  const inflight = store.snapshot("codex", undefined, false);
  const coalesced = store.snapshot("codex", undefined, false);
  const forced = store.snapshot("codex", undefined, true);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(calls, 1);
  release();
  const [first, second, third] = await Promise.all([inflight, coalesced, forced]);
  assert.equal(calls, 2);
  assert.equal(first.value.status, "ok");
  assert.equal(first.fetchedAt, clock);
  assert.equal(second.value.windows[0].remainingPercent, 60);
  assert.equal(third.value.windows[0].remainingPercent, 60);

  clock += 1000;
  mode = "fail";
  const preserved = await store.snapshot("codex", undefined, false);
  assert.equal(calls, 3);
  assert.equal(preserved.value.status, "ok");
  assert.equal(preserved.value.windows[0].remainingPercent, 60);
  assert.equal(preserved.fetchedAt, 1_000_000);
  assert.match(preserved.refreshError, /upstream down/);

  clock += 1000;
  mode = "ok";
  percent = 42;
  const fresh = await store.snapshot("codex", undefined, false);
  assert.equal(calls, 4);
  assert.equal(fresh.value.windows[0].remainingPercent, 42);
  assert.equal(fresh.fetchedAt, clock);
  assert.equal(fresh.refreshError, undefined);
});

test("quota route hides internal flags and omits pending meta", async () => {
  const store = createSnapshotStore(async () => ({
    status: "ok",
    windows: [{ kind: "week", remainingPercent: 50 }],
    retryAfterMs: 3000,
    statusCode: 200,
    authError: false,
  }), () => 7_000_000);
  const handler = createQuotaRoute({}, store);
  let body;
  await handler(
    {
      method: "GET",
      url: QUOTA_STATUS_PATH + "?providers=agy",
      socket: { remoteAddress: "127.0.0.1" },
      headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "sec-fetch-site": "same-origin" },
    },
    { writeHead() {}, end(payload) { body = JSON.parse(payload); } },
  );
  assert.equal(body.providers.agy.status, "ok");
  assert.equal(body.providers.agy.retryAfterMs, undefined);
  assert.equal(body.providers.agy.statusCode, undefined);
  assert.equal(body.providers.agy.authError, undefined);
  assert.equal(body.meta.agy.pending, undefined);
  assert.equal(body.meta.agy.fetchedAt, 7_000_000);
});

test("quota route enforces methods/trust and returns providers+meta", async () => {
  const store = createSnapshotStore(async (id) => ({
    status: "ok",
    windows: [{ kind: "week", remainingPercent: id === "codex" ? 70 : 50 }]
  }), () => 2_000_000);
  const handler = createQuotaRoute({}, store);
  const call = async (method, url, headers = {}) => {
    let statusCode;
    let body;
    const res = {
      writeHead(code) { statusCode = code; },
      end(payload) { body = payload ? JSON.parse(payload) : undefined; }
    };
    await handler({
      method,
      url,
      socket: { remoteAddress: "127.0.0.1" },
      headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "sec-fetch-site": "same-origin", ...headers }
    }, res);
    return { statusCode, body };
  };
  const ok = await call("GET", QUOTA_STATUS_PATH + "?providers=codex");
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body.providers.codex.status, "ok");
  assert.equal(ok.body.meta.codex.fetchedAt, 2_000_000);

  const untrusted = await call("GET", QUOTA_STATUS_PATH, { origin: "http://evil.example" });
  assert.equal(untrusted.statusCode, 403);
  const post = await call("POST", QUOTA_STATUS_PATH);
  assert.equal(post.statusCode, 405);
});

test("GLM reads legacy credential record and proxies nothing unexpected", async () => {
  const keys = ["ZAI_API_KEY", "GLM_API_KEY", "ZHIPU_API_KEY"];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  const records = {
    "dsh-quota/api-key": undefined,
    "dsh-glm-quota/api-key": { kind: "api-key", key: "legacy-key" }
  };
  const credentials = {
    readRecord: async (key) => records[key],
    modifyRecord: async () => {}
  };
  try {
    assert.equal(await readGlmApiKey(credentials), "legacy-key");
    records["dsh-quota/api-key"] = { kind: "api-key", key: "new-key" };
    assert.equal(await readGlmApiKey(credentials), "new-key");
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
  assert.deepEqual(glmWindow({ percentage: 27.4, nextResetTime: 1700000000000 }, "5h"), {
    kind: "5h",
    remainingPercent: 72.6,
    resetsAtMs: 1700000000000
  });
});

test("existing Grok and Codex payload parsers still map quotas", () => {
  const grok = parseGrokBilling({
    config: {
      creditUsagePercent: 25,
      currentPeriod: { type: "weekly", end: "2026-12-25T00:00:00Z" }
    }
  });
  assert.equal(grok.windows[0].kind, "week");
  assert.equal(grok.windows[0].remainingPercent, 75);

  const codex = parseChatgptUsage({
    plan_type: "plus",
    rate_limit: {
      primary_window: { used_percent: 40, reset_at: 1_700_000_000, limit_window_seconds: 18000 },
      secondary_window: { used_percent: 12.5, reset_at: 1_700_500_000, limit_window_seconds: 604800 }
    }
  });
  assert.deepEqual(codex.windows.map((w) => [w.kind, w.remainingPercent]), [["5h", 60], ["week", 87.5]]);
});

test("Claude usage parsing and credential loading/refresh work with a temp config", async () => {
  const parsed = parseClaudeUsage({
    five_hour: { utilization: 33, resets_at: "2026-12-19T10:00:00Z" },
    seven_day: { utilization: 80, resets_at: "2026-12-25T00:00:00Z" }
  }, "pro");
  assert.equal(parsed.status, "ok");
  assert.equal(parsed.plan, "pro");
  assert.deepEqual(parsed.windows.map((w) => [w.kind, w.remainingPercent]), [["5h", 67], ["week", 20]]);
  assert.equal(parseClaudeCredentialDocument({ claudeAiOauth: { accessToken: "a", refreshToken: "r", expiresAt: 1_800_000_000_000 } }).accessToken, "a");

  const home = tempDir();
  try {
    const path = join(home, ".claude", ".credentials.json");
    writeJson(path, {
      claudeAiOauth: { accessToken: "old-token", refreshToken: "ref-1", expiresAt: Date.now() + 3600_000, subscriptionType: "max" }
    });
    const seen = [];
    const fetcher = async (url, init) => {
      seen.push({ url, headers: init.headers });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          five_hour: { utilization: 10, resets_at: "2026-12-19T10:00:00Z" },
          seven_day: { utilization: 20, resets_at: "2026-12-25T00:00:00Z" }
        })
      };
    };
    const result = await loadClaude(undefined, { home, env: {}, platform: "linux", fetcher });
    assert.equal(result.status, "ok");
    assert.equal(seen[0].url, "https://api.anthropic.com/api/oauth/usage");
    assert.equal(seen[0].headers.Authorization, "Bearer old-token");
    assert.equal(seen[0].headers["anthropic-beta"], "oauth-2025-04-20");

    writeJson(path, {
      claudeAiOauth: { accessToken: "expired-token", refreshToken: "ref-2", expiresAt: 1000 }
    });
    const calls = [];
    const refreshFetcher = async (url, init) => {
      calls.push({ url, init });
      if (url.includes("/oauth/token")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ access_token: "new-token", refresh_token: "ref-2-rotated", expires_in: 3600 })
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ five_hour: { utilization: 5, resets_at: "2026-12-19T10:00:00Z" } })
      };
    };
    const refreshed = await loadClaude(undefined, { home, env: {}, platform: "linux", fetcher: refreshFetcher, now: () => Date.now() });
    assert.equal(refreshed.status, "ok");
    assert.equal(calls[0].url, "https://platform.claude.com/v1/oauth/token");
    assert.equal(calls[1].init.headers.Authorization, "Bearer new-token");
    const saved = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(saved.claudeAiOauth.accessToken, "new-token");
    assert.equal(saved.claudeAiOauth.refreshToken, "ref-2-rotated");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Kimi parses usages, finds credentials, and does not refresh rotated tokens", async () => {
  const parsed = parseKimiUsage({
    usage: { limit: "100", remaining: "74", resetTime: "2026-12-25T00:00:00Z" },
    limits: [
      { window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: "100", remaining: "85", resetTime: "2026-12-19T10:00:00Z" } }
    ],
    user: { membership: { level: "LEVEL_INTERMEDIATE" } }
  });
  assert.equal(parsed.status, "ok");
  assert.deepEqual(parsed.windows.map((w) => [w.kind, w.remainingPercent]), [["week", 74], ["5h", 85]]);

  const home = tempDir();
  try {
    const path = join(home, ".kimi-code", "credentials", "kimi-code.json");
    const now = Date.now();
    writeJson(path, { access_token: "k-token", refresh_token: "k-refresh", expires_at: (now + 3600_000) / 1000 });
    assert.ok(kimiCredentialCandidates({}, home).includes(path));
    const seen = [];
    const result = await loadKimi({
      home,
      env: {},
      now: () => now,
      fetcher: async (url, init) => {
        seen.push({ url, headers: init.headers });
        return {
          ok: true,
          status: 200,
          json: async () => ({
            usage: { limit: 100, remaining: 90, resetTime: "2026-12-25T00:00:00Z" },
            limits: [{ window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: 100, remaining: 80 } }]
          })
        };
      }
    });
    assert.equal(result.status, "ok");
    assert.equal(seen[0].url, "https://api.kimi.com/coding/v1/usages");
    assert.equal(seen[0].headers.Authorization, "Bearer k-token");
    assert.deepEqual(result.windows.map((w) => w.remainingPercent), [90, 80]);

    writeJson(path, { access_token: "k-token", refresh_token: "k-refresh", expires_at: 1 });
    let networkCalls = 0;
    const expired = await loadKimi({
      home,
      env: {},
      now: () => now,
      fetcher: async () => { networkCalls++; return { ok: true, status: 200, json: async () => ({}) }; }
    });
    assert.equal(expired.status, "signed-out");
    assert.equal(networkCalls, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("MiniMax uses OAuth auth.json generation and remains_percent windows", async () => {
  const parsed = parseMiniMaxRemains({
    model_remains: [{
      model_name: "general",
      current_interval_used_percent: "8%",
      current_interval_total_percent: "100%",
      current_interval_status: 1,
      end_time: 1_800_000_000_000,
      current_weekly_used_percent: "19%",
      current_weekly_total_percent: "100%",
      current_weekly_status: 1,
      weekly_end_time: 1_800_500_000_000
    }],
    base_resp: { status_code: 0 }
  });
  assert.equal(parsed.status, "ok");
  assert.deepEqual(parsed.windows.map((w) => [w.kind, w.remainingPercent]), [["5h", 92], ["week", 81]]);
  assert.equal(parseMiniMaxAuthDocument({
    records: {
      old: { accessToken: "old", generation: 1, expiresAtMs: 500 },
      fresh: { accessToken: "fresh", generation: 2, expiresAtMs: 900 }
    }
  }, { generation: 2 }).accessToken, "fresh");
  assert.equal(parseMiniMaxAuthDocument({ records: { old: { accessToken: "old", generation: 1, expiresAtMs: 500 } } }, { generation: 2 }), undefined);

  const home = tempDir();
  try {
    const now = Date.now();
    const dir = join(home, ".minimax", "auth", "prod", "cn", "mcode-public");
    writeJson(join(dir, "auth.json"), {
      schemaVersion: 1,
      records: { first: { accessToken: "mmoat-token", refreshToken: "mmort", generation: 3, expiresAtMs: now + 3600_000 } }
    });
    writeJson(join(dir, "auth-state.json"), { generation: 3, status: "authenticated" });
    const seen = [];
    const result = await loadMiniMax({
      home,
      env: {},
      now: () => now,
      fetcher: async (url, init) => {
        seen.push({ url, headers: init.headers });
        return {
          ok: true,
          status: 200,
          json: async () => ({
            model_remains: [{
              model_name: "general",
              current_interval_remaining_percent: 70,
              current_weekly_remaining_percent: 55
            }],
            base_resp: { status_code: 0 }
          })
        };
      }
    });
    assert.equal(result.status, "ok");
    assert.equal(seen[0].url, "https://api.minimax.cn/backend/account/token_plan/remains_percent");
    assert.equal(seen[0].headers.Authorization, "Bearer mmoat-token");
    assert.deepEqual(result.windows.map((w) => w.remainingPercent), [70, 55]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Qwen reports local monthly ledger usage instead of a non-existent server quota", async () => {
  const now = new Date(2026, 11, 19, 12, 0, 0).getTime();
  const month = "2026-12";
  const ledger = [
    JSON.stringify({ totalTokens: 1200, localDate: "2026-12-19" }),
    JSON.stringify({ inputTokens: 300, outputTokens: 200, timestamp: new Date(2026, 11, 18, 9).toISOString() }),
    "not json"
  ].join("\n");
  const parsed = parseQwenUsageLedger(ledger, now);
  assert.deepEqual(parsed, { monthTokens: 1700, todayTokens: 1200, requests: 2 });

  const home = tempDir();
  try {
    const root = join(home, ".qwen");
    mkdirSync(join(root, "usage"), { recursive: true });
    writeJson(join(root, "settings.json"), { security: { auth: { selectedType: "qwen-oauth" } } });
    writeFileSync(join(root, "usage", `token-usage-${month}.jsonl`), ledger, "utf8");
    const result = await loadQianwen({ home, env: {}, now: () => now });
    assert.equal(result.status, "ok");
    assert.deepEqual(result.usage, { month, monthTokens: 1700, todayTokens: 1200, requests: 2 });
    assert.deepEqual(result.windows, []);

    const empty = await loadQianwen({ home: join(home, "nobody"), env: {}, now: () => now });
    assert.equal(empty.status, "signed-out");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("quota proxy tolerates literal percent credentials and ignores socks schemes", async () => {
  assert.equal(resolveProxyUrl({ DSH_QUOTA_PROXY: "socks5://127.0.0.1:7890" }), undefined);
  assert.equal(resolveProxyUrl({ DSH_QUOTA_PROXY: "http://127.0.0.1:7890" }).port, "7890");

  let receivedAuth;
  const target = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  const proxy = http.createServer((req, res) => res.writeHead(405).end());
  proxy.on("connect", (req, clientSocket) => {
    receivedAuth = req.headers["proxy-authorization"];
    const [host, port] = req.url.split(":");
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });
  const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  const targetPort = await listen(target);
  const proxyPort = await listen(proxy);
  try {
    const response = await proxiedFetch(
      `http://127.0.0.1:${targetPort}/auth`,
      {},
      new URL(`http://alice:p%w@127.0.0.1:${proxyPort}`)
    );
    assert.equal(response.ok, true);
    assert.equal(receivedAuth, "Basic " + Buffer.from("alice:p%w").toString("base64"));
  } finally {
    destroyProxyAgents();
    await new Promise((resolve) => { target.close(resolve); target.closeAllConnections?.(); });
    await new Promise((resolve) => { proxy.close(resolve); proxy.closeAllConnections?.(); });
  }
});


test("presets route returns only healthy mounted presets from the host registry", async () => {
  const handler = createPresetsRoute({
    get(key) {
      if (key !== "agentPresets") return undefined;
      return {
        list: async () => [
          { id: "standard", name: "Standard" },
          { id: "codebuddy", name: "CodeBuddy" },
          { id: "claude", name: "Claude", broken: "missing" },
          { id: "agy", name: "Antigravity" }
        ]
      };
    }
  });
  let statusCode;
  let body;
  await handler(
    { method: "GET", url: PRESETS_PATH, socket: { remoteAddress: "127.0.0.1" }, headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "sec-fetch-site": "same-origin" } },
    { writeHead(code) { statusCode = code; }, end(payload) { body = JSON.parse(payload); } }
  );
  assert.equal(statusCode, 200);
  assert.equal(body.ok, true);
  assert.equal(body.available, true);
  assert.deepEqual(body.presets.map((row) => row.id), ["standard", "codebuddy", "agy"]);

  const fallback = createPresetsRoute({ get: () => undefined });
  await fallback(
    { method: "GET", url: PRESETS_PATH, socket: { remoteAddress: "127.0.0.1" }, headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "sec-fetch-site": "same-origin" } },
    { writeHead(code) { statusCode = code; }, end(payload) { body = JSON.parse(payload); } }
  );
  assert.equal(body.available, false);
  assert.deepEqual(body.presets, []);
});
