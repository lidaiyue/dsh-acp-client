import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  AcpUpdater,
  PLUGIN_TARGET_ID,
  buildUpdateTargets,
  compareSemver,
  detectPackageManager,
  extractSemver,
  readNpmRegistry
} from "../src/dsh/updater.js";
import {
  MODELS_REFRESH_PATH,
  createLiveStatsRoute,
  createModelsRefreshRoute,
  createUpdatesApplyRoute,
  createUpdatesCheckRoute,
  createUpdatesRoute
} from "../src/dsh/routes.js";
import { readFileSync } from "node:fs";
import vm from "node:vm";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeMockRes() {
  return {
    statusCode: 0,
    headers: {},
    body: "",
    writeHead(code, headers = {}) {
      this.statusCode = code;
      this.headers = headers;
    },
    end(chunk = "") {
      this.body += String(chunk);
    },
    json() {
      return JSON.parse(this.body || "{}");
    }
  };
}

function makeMockReq({ method = "GET", url = "/", headers = {}, remoteAddress = "127.0.0.1", chunks = [] } = {}) {
  return {
    method,
    url,
    headers: { host: "127.0.0.1:3080", ...headers },
    socket: { remoteAddress },
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield Buffer.isBuffer(c) ? c : Buffer.from(String(c));
    }
  };
}

test("extractSemver, compareSemver and detectPackageManager cover all built-in ACP formats", () => {
  assert.equal(extractSemver("2.190.0"), "2.190.0");
  assert.equal(extractSemver("2.1.337 (Claude Code)"), "2.1.337");
  assert.equal(extractSemver("0.115.1"), "0.115.1");
  assert.equal(extractSemver("codex-cli 0.174.0"), "0.174.0");
  assert.equal(extractSemver("@agentclientprotocol/codex-acp 2.13.0"), "2.13.0");
  assert.equal(extractSemver("grok 1.0.90 (4f3ee008287d)"), "1.0.90");
  assert.equal(extractSemver("1.5.26\n"), "1.5.26");
  assert.equal(extractSemver("v1.2.3-beta.1"), "1.2.3-beta.1");
  assert.equal(extractSemver("no version here"), null);

  assert.equal(compareSemver("1.0.0", "1.0.0"), 0);
  assert.equal(compareSemver("2.0.0", "1.99.99"), 1);
  assert.equal(compareSemver("0.4.0", "0.4.1"), -1);
  assert.equal(compareSemver("1.0.0", "1.0.0-beta.1"), 1);
  assert.equal(compareSemver("1.0.0-alpha.2", "1.0.0-beta.1"), -1);
  assert.equal(compareSemver("bad", "1.0.0"), null);

  assert.equal(detectPackageManager("/Users/u/.local/share/pnpm/global/5/node_modules/pkg/cli.js"), "pnpm");
  assert.equal(detectPackageManager("/Users/u/.npm-global/lib/node_modules/@tencent-ai/codebuddy-code/cli.js"), "npm");
  assert.equal(detectPackageManager("/Users/u/.local/bin/grok"), "native");
});

test("readNpmRegistry prefers env override and falls back to default", () => {
  const missingRc = join(tmpdir(), "nonexistent-npmrc-for-test-" + Date.now());
  assert.equal(readNpmRegistry({ npm_config_registry: "https://registry.npmmirror.com/" }, missingRc), "https://registry.npmmirror.com");
  assert.equal(readNpmRegistry({}, missingRc), "https://registry.npmjs.org");
});

test("AcpUpdater.getReport checks plugin + built-in CLIs, isolates errors, respects native grok and caches", async () => {
  const dir = makeTempDir("dsh-acp-updater-");
  try {
    const cachePath = join(dir, "update-cache.json");
    let fetchCalls = 0;

    const versions = {
      codebuddy: { path: "/opt/npm/lib/node_modules/@tencent-ai/codebuddy-code/cli.js", ver: "2.190.0" },
      "claude-agent-acp": null,
      claude: { path: "/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js", ver: "2.1.337" },
      "codex-acp": { path: "/usr/local/lib/node_modules/@agentclientprotocol/codex-acp/bin.js", ver: "2.13.0" },
      codex: { path: "/usr/local/bin/codex", ver: "0.174.0" },
      grok: { path: "/Users/test/.local/bin/grok", ver: "1.0.90" },
      agy: { path: "/Applications/Antigravity.app/Contents/Resources/app/bin/agy", ver: "1.5.26" },
      kimi: null,
      "glm-acp-agent": { path: "/opt/npm/lib/node_modules/glm-acp-agent/dist/index.js", ver: "1.21.0" },
      mcode: null,
      qwen: null
    };

    const execCalls = [];
    const updater = new AcpUpdater({
      pluginRoot: dir,
      cachePath,
      ttlMs: 60_000,
      hooks: {
        hasGitRepo: () => true,
        readPackageJson: () => ({ name: "dsh-acp-client", version: "0.4.0" }),
        readPackageNear: () => null,
        npmRegistry: () => "https://registry.example.test",
        which: (bin) => (versions[bin] ? `/bin/${bin}` : null),
        realpath: (p) => {
          const bin = p.replace(/^\/bin\//, "");
          return versions[bin] ? versions[bin].path : p;
        },
        isOfficialCodexAcp: () => true,
        exec: async (cmd, args) => {
          execCalls.push([cmd, ...args]);
          if (cmd === "git" && args[0] === "rev-parse" && args.includes("--short")) return { status: 0, stdout: "aaa1111\n", stderr: "" };
          if (cmd === "git" && args[0] === "rev-parse" && args.includes("--abbrev-ref")) return { status: 0, stdout: "main\n", stderr: "" };
          if (cmd === "git" && args[0] === "ls-remote") return { status: 0, stdout: "bbb2222deadbeef\tHEAD\n", stderr: "" };
          if (cmd.endsWith("grok") && args[0] === "update") {
            return {
              status: 0,
              stdout: JSON.stringify({ currentVersion: "1.0.90", latestVersion: "0.1.4", updateAvailable: false }),
              stderr: ""
            };
          }
          if (args[0] === "--version") {
            const bin = Object.keys(versions).find((k) => cmd.endsWith(k));
            return { status: 0, stdout: `${versions[bin]?.ver || ""}\n`, stderr: "" };
          }
          return { status: 0, stdout: "", stderr: "" };
        },
        fetch: async (url) => {
          fetchCalls += 1;
          if (url.includes(encodeURIComponent("dsh-acp-client"))) {
            return { ok: true, json: async () => ({ version: "0.5.0" }) };
          }
          if (url.includes("raw.githubusercontent.com")) {
            return { ok: true, json: async () => ({ version: "0.5.0" }) };
          }
          if (url.includes(encodeURIComponent("@tencent-ai/codebuddy-code"))) {
            return { ok: true, json: async () => ({ version: "2.191.0" }) };
          }
          if (url.includes(encodeURIComponent("@agentclientprotocol/codex-acp"))) {
            return { ok: false, status: 503 };
          }
          if (url.includes(encodeURIComponent("@openai/codex"))) {
            return { ok: true, json: async () => ({ version: "0.174.0" }) };
          }
          if (url.includes(encodeURIComponent("@agentclientprotocol/claude-agent-acp"))) {
            return { ok: true, json: async () => ({ version: "0.115.1" }) };
          }
          return { ok: true, json: async () => ({ version: "2.1.337" }) };
        }
      }
    });

    // Concurrent calls coalesce into a single remote check sweep.
    const [r1, r2] = await Promise.all([updater.getReport(), updater.getReport()]);
    assert.equal(r1.availableCount, 2); // dsh-acp-client 0.4.0->0.5.0, codebuddy 2.190.0->2.191.0
    assert.equal(r2.availableCount, 2);
    const firstFetchCalls = fetchCalls;

    // Subsequent call within TTL uses cache without extra fetches.
    const r3 = await updater.getReport();
    assert.equal(fetchCalls, firstFetchCalls);
    assert.equal(r3.items.length, buildUpdateTargets().length);

    const plugin = r3.items.find((i) => i.id === PLUGIN_TARGET_ID);
    assert.equal(plugin.status, "update-available");
    assert.equal(plugin.updateSupported, true);
    assert.equal(plugin.requiresRestart, true);

    const codebuddy = r3.items.find((i) => i.id === "codebuddy");
    assert.equal(codebuddy.status, "update-available");
    assert.equal(codebuddy.packageManager, "npm");

    const claudeAcp = r3.items.find((i) => i.id === "claude-acp");
    assert.equal(claudeAcp.status, "not-installed");
    assert.equal(claudeAcp.installed, false);
    assert.equal(claudeAcp.updateSupported, true);

    const codexAcp = r3.items.find((i) => i.id === "codex-acp");
    assert.equal(codexAcp.status, "error");
    assert.match(codexAcp.error, /503/);

    const grok = r3.items.find((i) => i.id === "grok");
    assert.equal(grok.status, "up-to-date");
    assert.equal(grok.updateAvailable, false);
    assert.equal(grok.latestVersion, null); // Suppressed downgrade 0.1.4 < 1.0.90

    const agy = r3.items.find((i) => i.id === "agy");
    assert.equal(agy.status, "manual");
    assert.equal(agy.checkSupported, false);
    assert.equal(agy.updateSupported, true);

    const glm = r3.items.find((i) => i.id === "glm");
    assert.equal(glm.installed, true);
    assert.equal(execCalls.some(([cmd]) => cmd.endsWith("glm-acp-agent")), false);

    // Force refresh bypasses cache.
    await updater.getReport({ force: true });
    assert.ok(fetchCalls > firstFetchCalls);
    assert.ok(execCalls.length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AcpUpdater invalidates disk cache when new targets are added", async () => {
  const dir = makeTempDir("dsh-acp-stale-cache-");
  try {
    const cachePath = join(dir, "update-cache.json");
    writeFileSync(cachePath, JSON.stringify({
      checkedAt: Date.now(),
      availableCount: 0,
      items: [{ id: PLUGIN_TARGET_ID, status: "up-to-date" }]
    }));
    let fetchCalls = 0;
    const updater = new AcpUpdater({
      pluginRoot: dir,
      cachePath,
      ttlMs: 60_000,
      hooks: {
        hasGitRepo: () => false,
        readPackageJson: () => ({ name: "dsh-acp-client", version: "0.4.1" }),
        which: () => null,
        fetch: async () => {
          fetchCalls += 1;
          return { ok: true, json: async () => ({ version: "1.0.0" }) };
        }
      }
    });
    const report = await updater.getReport({ force: false });
    assert.ok(fetchCalls > 0);
    assert.equal(report.items.length, buildUpdateTargets().length);
    for (const id of ["kimi", "glm", "minimax", "qianwen", "doubao"]) {
      assert.ok(report.items.some((i) => i.id === id), `missing target ${id}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AcpUpdater respects ttlMs=0 passive baseline without network", async () => {
  const dir = makeTempDir("dsh-acp-ttl0-");
  try {
    let fetchCalls = 0;
    const updater = new AcpUpdater({
      pluginRoot: dir,
      cachePath: join(dir, "cache.json"),
      ttlMs: 0,
      hooks: {
        fetch: async () => {
          fetchCalls += 1;
          return { ok: true, json: async () => ({ version: "1.0.0" }) };
        }
      }
    });
    const report = await updater.getReport({ force: false });
    assert.equal(fetchCalls, 0);
    assert.equal(report.checkedAt, 0);
    assert.ok(report.items.every((i) => i.status === "unchecked"));

    // Even after a manual check populates _cachedReport, ttlMs=0 passive calls must not hit network.
    await updater.getReport({ force: true });
    assert.ok(fetchCalls > 0);
    const afterManual = fetchCalls;
    const cachedPassive = await updater.getReport({ force: false });
    assert.equal(fetchCalls, afterManual);
    assert.ok(cachedPassive.checkedAt > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AcpUpdater.applyUpdate validates targets, guards dirty git, prevents concurrent updates and refreshes runtime", async () => {
  const dir = makeTempDir("dsh-acp-apply-");
  try {
    let pluginDirty = false;
    let codebuddyVer = "2.190.0";
    let cacheCleared = 0;
    let catalogRefreshed = 0;
    const disposedAgents = [];
    const cmds = [];
    let releaseUpdate;

    const updater = new AcpUpdater({
      pluginRoot: dir,
      cachePath: join(dir, "cache.json"),
      hooks: {
        hasGitRepo: () => true,
        readPackageJson: () => ({ name: "dsh-acp-client", version: "0.4.0" }),
        readPackageNear: () => null,
        npmRegistry: () => "https://registry.example.test",
        which: (bin) => (bin === "codebuddy" ? "/bin/codebuddy" : null),
        realpath: (p) => (p === "/bin/codebuddy" ? "/usr/lib/node_modules/@tencent-ai/codebuddy-code/cli.js" : p),
        clearResolutionCache: () => { cacheCleared += 1; },
        fetch: async () => ({ ok: true, json: async () => ({ version: "2.191.0" }) }),
        exec: async (cmd, args) => {
          cmds.push([cmd, ...args]);
          if (cmd === "git" && args[0] === "status") {
            return { status: 0, stdout: pluginDirty ? " M src/index.js\n" : "", stderr: "" };
          }
          if (cmd === "npm" && args[0] === "install" && args.includes("@tencent-ai/codebuddy-code@latest")) {
            await new Promise((r) => { releaseUpdate = r; });
            codebuddyVer = "2.191.0";
            return { status: 0, stdout: "updated\n", stderr: "" };
          }
          if (args[0] === "--version") {
            return { status: 0, stdout: `${codebuddyVer}\n`, stderr: "" };
          }
          return { status: 0, stdout: "", stderr: "" };
        }
      },
      director: {
        disposeIdleForAgent(agentId) {
          disposedAgents.push(agentId);
          return { disposed: 1, skippedBusy: 1 };
        }
      },
      catalogs: new Map([
        ["codebuddy", { refresh: async () => { catalogRefreshed += 1; } }]
      ])
    });

    await assert.rejects(() => updater.applyUpdate("rm-rf-unknown"), { code: "INVALID_TARGET" });

    // Dirty git refuses plugin update safely.
    pluginDirty = true;
    const dirtyRes = await updater.applyUpdate(PLUGIN_TARGET_ID);
    assert.equal(dirtyRes.ok, false);
    assert.match(dirtyRes.message, /未提交/);

    // Concurrent agent update rejects BUSY, then completes and clears caches/idle hosts.
    const pending = updater.applyUpdate("codebuddy");
    while (!releaseUpdate) await new Promise((r) => setTimeout(r, 5));
    await assert.rejects(() => updater.applyUpdate("codebuddy"), { code: "BUSY" });
    releaseUpdate();

    const okRes = await pending;
    assert.equal(okRes.ok, true);
    assert.equal(okRes.previousVersion, "2.190.0");
    assert.equal(okRes.newVersion, "2.191.0");
    assert.equal(okRes.skippedBusy, 1);
    assert.equal(cacheCleared, 1);
    assert.deepEqual(disposedAgents, ["codebuddy"]);
    assert.equal(catalogRefreshed, 1);
    assert.ok(cmds.some((c) => c[0] === "npm" && c.includes("@tencent-ai/codebuddy-code@latest")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AcpUpdater checks plugin via npm first (updating via dsh-acp-client@latest) and falls back to GitHub on 404", async () => {
  const dir = makeTempDir("dsh-acp-npm-plugin-");
  try {
    const cmds = [];
    let npmStatus = 200;
    const updater = new AcpUpdater({
      pluginRoot: dir,
      cachePath: join(dir, "cache.json"),
      hooks: {
        hasGitRepo: () => false,
        readPackageJson: () => ({ name: "dsh-acp-client", version: "0.4.2" }),
        npmRegistry: () => "https://registry.example.test",
        which: (bin) => (bin === "dsh" ? "/usr/local/bin/dsh" : null),
        fetch: async (url) => {
          if (url.includes("/dsh-acp-client/latest")) {
            return npmStatus === 200
              ? { ok: true, json: async () => ({ version: "0.4.3" }) }
              : { ok: false, status: 404 };
          }
          if (url.includes("raw.githubusercontent.com")) {
            return { ok: true, json: async () => ({ version: "0.4.4" }) };
          }
          return { ok: true, json: async () => ({ version: "1.0.0" }) };
        },
        exec: async (cmd, args) => {
          cmds.push([cmd, ...args]);
          return { status: 0, stdout: "ok\n", stderr: "" };
        }
      }
    });

    const npmReport = await updater.getReport({ force: true, targetId: PLUGIN_TARGET_ID });
    const npmPlugin = npmReport.items.find((i) => i.id === PLUGIN_TARGET_ID);
    assert.equal(npmPlugin.latestVersion, "0.4.3");
    assert.equal(npmPlugin.updateSource, "npm");
    assert.equal(npmPlugin.updateAvailable, true);

    await updater.applyUpdate(PLUGIN_TARGET_ID);
    assert.deepEqual(cmds[0], ["/usr/local/bin/dsh", "plugin", "--profile", "web", "add", "dsh-acp-client@latest"]);

    // When npm 404s, falls back cleanly to GitHub raw package.json and github: spec.
    npmStatus = 404;
    cmds.length = 0;
    const ghReport = await updater.getReport({ force: true, targetId: PLUGIN_TARGET_ID });
    const ghPlugin = ghReport.items.find((i) => i.id === PLUGIN_TARGET_ID);
    assert.equal(ghPlugin.latestVersion, "0.4.4");
    assert.equal(ghPlugin.updateSource, "github");
    await updater.applyUpdate(PLUGIN_TARGET_ID);
    assert.deepEqual(cmds[0], ["/usr/local/bin/dsh", "plugin", "--profile", "web", "add", "github:lidaiyue/dsh-acp-client"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP routes enforce loopback trust, JSON validation and wire live-stats & updater", async () => {
  const ctx = {};
  const turnRegistry = {
    liveStats: (sid) => (sid === "s1" ? { sessionId: "s1", tps: 42.5, contextPercent: 18, running: true } : null)
  };
  const liveHandler = createLiveStatsRoute(ctx, turnRegistry);

  const deniedRes = makeMockRes();
  await liveHandler(
    makeMockReq({ url: "/plugins/dsh-acp-client/live-stats?sessionId=s1", headers: { "sec-fetch-site": "cross-site" } }),
    deniedRes
  );
  assert.equal(deniedRes.statusCode, 403);
  assert.notEqual(deniedRes.json().ok, true);

  const okLiveRes = makeMockRes();
  await liveHandler(
    makeMockReq({ url: "/plugins/dsh-acp-client/live-stats?sessionId=s1", headers: { "sec-fetch-site": "same-origin" } }),
    okLiveRes
  );
  assert.equal(okLiveRes.statusCode, 200);
  assert.equal(okLiveRes.json().stats.tps, 42.5);

  const applyCalls = [];
  const fakeUpdater = {
    getReport: async ({ force, targetId } = {}) => ({
      checkedAt: force ? 200 : 100,
      availableCount: 1,
      updating: [],
      items: [
        { id: "codebuddy", updateAvailable: true, updateSupported: true, status: "update-available", targetId },
        { id: "agy", updateAvailable: false, updateSupported: true, status: "manual" }
      ]
    }),
    applyUpdate: async (id) => {
      applyCalls.push(id);
      return { ok: true, targetId: id, report: { checkedAt: 300, availableCount: 0, updating: [], items: [] } };
    },
    applyUpdates: async (ids) => {
      applyCalls.push(...ids);
      return { ok: true, results: ids.map((id) => ({ ok: true, targetId: id })), report: { checkedAt: 300, availableCount: 0, updating: [], items: [] } };
    }
  };

  const updatesRoute = createUpdatesRoute(ctx, fakeUpdater);
  const checkRoute = createUpdatesCheckRoute(ctx, fakeUpdater);
  const applyRoute = createUpdatesApplyRoute(ctx, fakeUpdater);

  const rGet = makeMockRes();
  await updatesRoute(makeMockReq({ url: "/plugins/dsh-acp-client/updates", headers: { "sec-fetch-site": "same-origin" } }), rGet);
  assert.equal(rGet.statusCode, 200);
  assert.equal(rGet.json().checkedAt, 100);

  // POST without Origin is rejected by loopbackRequest.
  const rNoOrigin = makeMockRes();
  await checkRoute(makeMockReq({ method: "POST", headers: { "sec-fetch-site": "same-origin" } }), rNoOrigin);
  assert.equal(rNoOrigin.statusCode, 403);
  assert.notEqual(rNoOrigin.json().ok, true);

  const rCheck = makeMockRes();
  await checkRoute(
    makeMockReq({ method: "POST", headers: { origin: "http://127.0.0.1:3080" }, chunks: ['{"targetId":"codebuddy"}'] }),
    rCheck
  );
  assert.equal(rCheck.statusCode, 200);
  assert.equal(rCheck.json().checkedAt, 200);

  // Invalid JSON & oversized payload return 400 / 413.
  const rBadJson = makeMockRes();
  await applyRoute(
    makeMockReq({ method: "POST", headers: { origin: "http://127.0.0.1:3080" }, chunks: ["{bad"] }),
    rBadJson
  );
  assert.equal(rBadJson.statusCode, 400);

  const rBig = makeMockRes();
  await applyRoute(
    makeMockReq({ method: "POST", headers: { origin: "http://127.0.0.1:3080" }, chunks: ["x".repeat(20 * 1024)] }),
    rBig
  );
  assert.equal(rBig.statusCode, 413);

  // all:true skips manual-only agy and updates only updatable targets.
  const rAll = makeMockRes();
  await applyRoute(
    makeMockReq({ method: "POST", headers: { origin: "http://127.0.0.1:3080" }, chunks: ['{"all":true}'] }),
    rAll
  );
  assert.equal(rAll.statusCode, 200);
  assert.deepEqual(applyCalls, ["codebuddy"]);
});

test("POST /plugins/dsh-acp-client/models/refresh force-refreshes single/all catalogs, emits llm/models-updated, and UI exposes refresh buttons", async () => {
  const emitted = [];
  const disposed = [];
  const refreshOpts = [];
  const ctx = {
    emit: (ev, provider) => emitted.push({ ev, provider })
  };
  const director = {
    disposeIdleForAgent: (id) => { disposed.push(id); return { disposed: 1, skippedBusy: 0 }; }
  };
  const catalogs = new Map([
    ["codebuddy", {
      refresh: async (opts) => {
        refreshOpts.push({ id: "codebuddy", opts });
        return { models: [{ id: "m1" }, { id: "m2" }], currentId: "m1", updatedAt: 1234 };
      },
      failure: () => undefined
    }],
    ["claude", {
      refresh: async (opts) => {
        refreshOpts.push({ id: "claude", opts });
        throw new Error("not logged in");
      },
      failure: () => "Claude 未登录"
    }]
  ]);

  const route = createModelsRefreshRoute(ctx, { director, catalogs, config: {} });

  // Method & target validation
  const rGet = makeMockRes();
  await route(makeMockReq({ method: "GET", headers: { "sec-fetch-site": "same-origin" } }), rGet);
  assert.equal(rGet.statusCode, 405);

  const rBad = makeMockRes();
  await route(makeMockReq({ method: "POST", headers: { origin: "http://127.0.0.1:3080" }, chunks: ['{"agentId":"unknown-agent"}'] }), rBad);
  assert.equal(rBad.statusCode, 400);

  // Single agent force refresh
  const rOne = makeMockRes();
  await route(makeMockReq({ method: "POST", headers: { origin: "http://127.0.0.1:3080" }, chunks: ['{"agentId":"codebuddy"}'] }), rOne);
  assert.equal(rOne.statusCode, 200);
  const oneBody = rOne.json();
  assert.equal(oneBody.ok, true);
  assert.equal(oneBody.results[0].agentId, "codebuddy");
  assert.equal(oneBody.results[0].modelCount, 2);
  assert.deepEqual(disposed, ["codebuddy"]);
  assert.deepEqual(refreshOpts[0], { id: "codebuddy", opts: { force: true } });
  assert.deepEqual(emitted, [{ ev: "llm/models-updated", provider: "codebuddy" }]);

  // Multi-agent refresh isolates per-agent failure
  const rMulti = makeMockRes();
  await route(makeMockReq({ method: "POST", headers: { origin: "http://127.0.0.1:3080" }, chunks: ['{"agentIds":["codebuddy","claude"]}'] }), rMulti);
  assert.equal(rMulti.statusCode, 200);
  const multiBody = rMulti.json();
  assert.equal(multiBody.ok, true);
  assert.equal(multiBody.results.find((r) => r.agentId === "codebuddy").ok, true);
  assert.equal(multiBody.results.find((r) => r.agentId === "claude").ok, false);
  assert.equal(multiBody.results.find((r) => r.agentId === "claude").error, "Claude 未登录");

  // Verify web client AcpUpdatesPanel renders header + per-agent refresh buttons and posts to MODELS_REFRESH_PATH
  const fetchCalls = [];
  let loaded = null;
  let capturedPanel = null;
  const fakeReact = {
    useState: (init) => [typeof init === "function" ? init() : init, () => {}],
    useEffect: () => {},
    useRef: (v) => ({ current: v }),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() })
  };
  const sandbox = {
    window: { __ModuleLoader__: { load(spec) { loaded = spec.factory((id) => (id === "react" ? fakeReact : null)); } } },
    console, Date, Map, Set, WeakMap, Proxy, Reflect, Promise, URL, encodeURIComponent, decodeURIComponent, setTimeout, clearTimeout,
    fetch: async (url, init) => {
      fetchCalls.push({ url: String(url), method: init && init.method, body: init && init.body });
      if (String(url).includes("/updates")) {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            checkedAt: 1000,
            availableCount: 0,
            items: [
              { id: "dsh-acp-client", kind: "plugin", agentId: null, name: "dsh-acp-client", installed: true, status: "up-to-date" },
              { id: "codebuddy", kind: "agent", agentId: "codebuddy", name: "CodeBuddy", installed: true, status: "up-to-date" },
              { id: "claude", kind: "companion", agentId: "claude", name: "Claude Code CLI", installed: true, status: "up-to-date" }
            ]
          })
        };
      }
      return { ok: true, json: async () => ({ ok: true, results: [{ agentId: "codebuddy", ok: true, modelCount: 5, message: "CodeBuddy 模型已刷新（5 个模型）" }] }) };
    }
  };
  vm.runInNewContext(readFileSync(new URL("../src/client.js", import.meta.url), "utf8"), sandbox);
  assert.equal(loaded.MODELS_REFRESH_PATH, MODELS_REFRESH_PATH);
  loaded.apply({
    inject(deps, cb) {
      if (deps.includes("slots")) {
        cb({
          slots: {
            inject(_slot, fn) { return fn(); },
            register(meta, Comp) {
              if (meta.name === "plugins.bundle.config" && meta.key === "dsh-acp-client") capturedPanel = Comp;
              return () => {};
            }
          }
        });
      }
    }
  });
  assert.ok(capturedPanel, "AcpUpdatesPanel must be registered");
  // Trigger initial report load through panel helper by calling fetch directly via header button
  const collectButtons = (node, out = []) => {
    if (!node || typeof node !== "object") return out;
    if (node.type === "button") out.push(node);
    for (const c of node.children || []) collectButtons(c, out);
    return out;
  };
  // First render triggers check button, click "检查更新" to hydrate updateState.items
  const tree1 = capturedPanel({});
  const buttons1 = collectButtons(tree1);
  const checkBtn = buttons1.find((b) => b.children.includes("检查更新"));
  assert.ok(checkBtn);
  checkBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 10));

  // Second render now has plugin + agent + companion rows
  const tree2 = capturedPanel({});
  const buttons2 = collectButtons(tree2);
  const refreshButtons = buttons2.filter((b) => b.children.includes("刷新模型"));
  // 1 in header + 1 on CodeBuddy agent row (0 on plugin, 0 on companion)
  assert.equal(refreshButtons.length, 2, "must render header refresh button plus one per installed agent row (not plugin or companion)");

  // Click per-agent refresh button and confirm POST to MODELS_REFRESH_PATH
  refreshButtons[1].props.onClick();
  await new Promise((r) => setTimeout(r, 10));
  const modelReq = fetchCalls.find((c) => c.url === MODELS_REFRESH_PATH);
  assert.ok(modelReq, "clicking refresh models button must call MODELS_REFRESH_PATH");
  assert.equal(modelReq.method, "POST");
  assert.deepEqual(JSON.parse(modelReq.body), { agentId: "codebuddy" });
});
