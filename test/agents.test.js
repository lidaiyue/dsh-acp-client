import assert from "node:assert/strict";
import test from "node:test";

import {
  AGY_ACP_ARGS,
  AGY_ID,
  CLAUDE_ID,
  CLAUDE_NPX_SPEC,
  CODEBUDDY_ID,
  CODEX_ID,
  CODEX_NPX_SPEC,
  GROK_ID,
  GROK_NPX_SPEC,
  OFFICIAL_CODEX_PACKAGE,
  agentById,
  agentByPreset,
  agentByProvider,
  isOfficialCodexAcp,
  listAgents,
  overlayFor,
  processKey,
  resolveLaunch,
  sessionPrefix
} from "../lib/agents.js";
import { initializeParams } from "../lib/acp.js";

test("built-in catalog exposes codebuddy, claude, codex, grok, and agy with the approved ids", () => {
  const ids = listAgents().map((agent) => agent.id);
  assert.deepEqual(ids, [CODEBUDDY_ID, CLAUDE_ID, CODEX_ID, GROK_ID, AGY_ID]);
  assert.equal(agentById("claude").provider, "claude");
  assert.equal(agentById("claude").name, "Claude");
  assert.equal(agentById("claude").order, 6);
  assert.equal(agentById("codex").provider, "codex");
  assert.equal(agentById("codex").name, "Codex");
  assert.equal(agentById("codex").order, 7);
  assert.equal(agentByPreset("codebuddy").order, 5);
  assert.equal(agentByProvider("codex").id, "codex");
  assert.equal(agentById("grok").provider, "grok");
  assert.equal(agentById("grok").name, "Grok");
  assert.equal(agentById("grok").order, 8);
  assert.equal(agentByProvider("grok").id, "grok");
  assert.equal(agentById("agy").provider, "agy");
  assert.equal(agentById("agy").name, "Antigravity");
  assert.equal(agentById("agy").order, 9);
  assert.equal(agentByProvider("agy").id, "agy");
});

test("processKey always includes the agent id", () => {
  assert.equal(processKey("sess-1", "claude"), "sess-1::claude");
  assert.equal(processKey("sess-1", "codebuddy"), "sess-1::codebuddy");
  assert.equal(processKey("", "claude"), "default::claude");
  assert.equal(processKey(undefined, undefined), "default::codebuddy");
  assert.equal(sessionPrefix("sess-1"), "sess-1::");
  assert.notEqual(processKey("a", "codebuddy"), "a");
});

test("CodeBuddy launch stays codebuddy --acp and never falls back to npx", () => {
  const missing = resolveLaunch("codebuddy", {}, { which() { return undefined; } });
  assert.equal(missing.command, "codebuddy");
  assert.deepEqual(missing.args, ["--acp"]);
  assert.equal(missing.source, "default");
  assert.equal(missing.loginName, "CodeBuddy");

  const found = resolveLaunch("codebuddy", {}, { which(name) { return name === "codebuddy" ? "/bin/codebuddy" : undefined; } });
  assert.equal(found.command, "/bin/codebuddy");
  assert.deepEqual(found.args, ["--acp"]);
  assert.equal(found.source, "path");
  assert.equal(found.command.includes("npx"), false);
});

test("Claude uses claude-agent-acp on PATH, otherwise the pinned npx spec", () => {
  const fromPath = resolveLaunch("claude", {}, {
    which(name) { return name === "claude-agent-acp" ? "/opt/claude-agent-acp" : undefined; }
  });
  assert.equal(fromPath.command, "/opt/claude-agent-acp");
  assert.deepEqual(fromPath.args, []);
  assert.equal(fromPath.source, "path");

  const missing = resolveLaunch("claude", {}, { which() { return undefined; } });
  assert.equal(missing.command, "npx");
  assert.deepEqual(missing.args, ["-y", CLAUDE_NPX_SPEC]);
  assert.equal(missing.source, "npx");
});

test("Claude never treats the claude wrapper as an ACP server", () => {
  const launch = resolveLaunch("claude", {}, {
    which(name) {
      if (name === "claude") return "/Users/dev/.npm-global/bin/claude";
      return undefined;
    }
  });
  assert.equal(launch.command, "npx");
  assert.deepEqual(launch.args, ["-y", CLAUDE_NPX_SPEC]);
  assert.equal(launch.env.CLAUDE_CODE_EXECUTABLE, "/Users/dev/.npm-global/bin/claude");
});

test("Codex skips a Zed binary on PATH and uses the pinned official npx spec", () => {
  const zed = "/Users/dev/.npm-global/bin/codex-acp";
  const launch = resolveLaunch("codex", {}, {
    which(name) {
      if (name === "codex-acp") return zed;
      if (name === "codex") return "/Users/dev/.npm-global/bin/codex";
      return undefined;
    },
    isOfficialCodexAcp(bin) {
      assert.equal(bin, zed);
      return false;
    }
  });
  assert.equal(launch.command, "npx");
  assert.deepEqual(launch.args, ["-y", CODEX_NPX_SPEC]);
  assert.equal(launch.source, "npx");
  assert.equal(launch.env.CODEX_PATH, "/Users/dev/.npm-global/bin/codex");
});

test("Codex uses PATH only after an official identity check", () => {
  const official = "/opt/official/codex-acp";
  const launch = resolveLaunch("codex", {}, {
    which(name) { return name === "codex-acp" ? official : undefined; },
    isOfficialCodexAcp(bin) { return bin === official; }
  });
  assert.equal(launch.command, official);
  assert.deepEqual(launch.args, []);
  assert.equal(launch.source, "path");
});

test("isOfficialCodexAcp accepts the official package name and rejects the Zed package", () => {
  assert.equal(isOfficialCodexAcp("/opt/official/codex-acp", {
    realpath: (bin) => bin,
    readPackageName: () => OFFICIAL_CODEX_PACKAGE,
    tryVersion: () => { throw new Error("should not be needed"); }
  }), true);
  assert.equal(isOfficialCodexAcp("/opt/zed/codex-acp", {
    realpath: (bin) => bin,
    readPackageName: () => "@zed-industries/codex-acp",
    tryVersion: () => true
  }), false);
  assert.equal(isOfficialCodexAcp("/opt/unknown/codex-acp", {
    realpath: (bin) => bin,
    readPackageName: () => undefined,
    tryVersion: () => true
  }), true);
  assert.equal(isOfficialCodexAcp("/opt/unknown/codex-acp", {
    realpath: (bin) => bin,
    readPackageName: () => undefined,
    tryVersion: () => false
  }), false);
});

test("Grok runs grok agent stdio on PATH, otherwise the pinned npx spec", () => {
  const fromPath = resolveLaunch("grok", {}, {
    which(name) { return name === "grok" ? "/Users/dev/.npm-global/bin/grok" : undefined; }
  });
  assert.equal(fromPath.command, "/Users/dev/.npm-global/bin/grok");
  assert.deepEqual(fromPath.args, ["agent", "stdio"]);
  assert.equal(fromPath.source, "path");

  const missing = resolveLaunch("grok", {}, { which() { return undefined; } });
  assert.equal(missing.command, "npx");
  assert.deepEqual(missing.args, ["-y", GROK_NPX_SPEC, "agent", "stdio"]);
  assert.equal(missing.source, "npx");
  assert.equal(missing.loginName, "Grok");
});

test("grok agent id is passed through to the workspace registry", () => {
  assert.equal(processKey("sess-1", "grok"), "sess-1::grok");
  const launch = resolveLaunch("grok", {
    agents: { grok: { command: "/opt/grok", args: ["agent", "--no-leader", "stdio"], env: { XAI_API_KEY: "x" } } }
  }, { which() { return undefined; } });
  assert.equal(launch.command, "/opt/grok");
  assert.deepEqual(launch.args, ["agent", "--no-leader", "stdio"]);
  assert.equal(launch.env.XAI_API_KEY, "x");
  assert.equal(launch.source, "config");
});

test("Antigravity stays agy acp and never falls back to agy-acp or npx", () => {
  const native = resolveLaunch("agy", {}, {
    which(name) { return name === "agy" ? "/Users/dev/.local/bin/agy" : undefined; }
  });
  assert.equal(native.command, "/Users/dev/.local/bin/agy");
  assert.deepEqual(native.args, ["acp"]);
  assert.deepEqual(native.args, Array.from(AGY_ACP_ARGS));
  assert.equal(native.source, "path");
  assert.equal(native.loginName, "Antigravity");

  const bridgeOnly = resolveLaunch("agy", {}, {
    which(name) { return name === "agy-acp" ? "/opt/homebrew/bin/agy-acp" : undefined; }
  });
  assert.equal(bridgeOnly.command, "agy");
  assert.deepEqual(bridgeOnly.args, ["acp"]);
  assert.equal(bridgeOnly.source, "default");

  const missing = resolveLaunch("agy", {}, { which() { return undefined; } });
  assert.equal(missing.command, "agy");
  assert.deepEqual(missing.args, ["acp"]);
  assert.equal(missing.source, "default");
  assert.equal(missing.command.includes("npx"), false);
});

test("agy agent id is passed through and accepts an explicit override", () => {
  assert.equal(processKey("sess-1", "agy"), "sess-1::agy");
  const launch = resolveLaunch("agy", {
    agents: { agy: { command: "/opt/agy", args: ["acp"] } }
  }, { which() { return undefined; } });
  assert.equal(launch.command, "/opt/agy");
  assert.deepEqual(launch.args, ["acp"]);
  assert.equal(launch.source, "config");
});

test("root command, args, and env only overlay CodeBuddy", () => {
  const config = {
    command: "custom-codebuddy",
    args: ["--acp", "--debug"],
    env: { ROOT: "1" },
    agents: {
      claude: { command: "custom-claude", args: ["--stdio"] }
    }
  };
  const codebuddy = resolveLaunch("codebuddy", config, { which() { return undefined; } });
  assert.equal(codebuddy.command, "custom-codebuddy");
  assert.deepEqual(codebuddy.args, ["--acp", "--debug"]);
  assert.equal(codebuddy.env.ROOT, "1");
  assert.equal(codebuddy.source, "config");

  const claude = resolveLaunch("claude", config, { which() { return undefined; } });
  assert.equal(claude.command, "custom-claude");
  assert.deepEqual(claude.args, ["--stdio"]);
  assert.equal(claude.env && claude.env.ROOT, undefined);

  const codex = resolveLaunch("codex", config, { which() { return undefined; } });
  assert.equal(codex.command, "npx");
  assert.deepEqual(codex.args, ["-y", CODEX_NPX_SPEC]);

  const rootOnly = overlayFor({ command: "only-root" }, "claude");
  assert.equal(rootOnly.command, undefined);
});

test("agents.<id>.env wins over companion env and root env for CodeBuddy", () => {
  const launch = resolveLaunch("claude", {
    agents: { claude: { env: { CLAUDE_CODE_EXECUTABLE: "/forced/claude" } } }
  }, {
    which(name) { return name === "claude" ? "/path/claude" : undefined; }
  });
  assert.equal(launch.env.CLAUDE_CODE_EXECUTABLE, "/forced/claude");
});

test("initialize still advertises fs and terminal as closed", () => {
  const params = initializeParams();
  assert.equal(params.clientCapabilities.fs.readTextFile, false);
  assert.equal(params.clientCapabilities.fs.writeTextFile, false);
  assert.equal(params.clientCapabilities.terminal, false);
  assert.deepEqual(params.clientCapabilities.session, { notices: {}, compaction: {} });
  assert.deepEqual(params.clientCapabilities.subagents, {});
  assert.deepEqual(params.capabilities.elicitation, { form: {} });
  assert.deepEqual(params.clientCapabilities.elicitation, { form: {} });
  assert.equal(params.protocolVersion, 2);
});
