import assert from "node:assert/strict";
import test from "node:test";
import { agentEnv } from "../lib/acp.js";

test("agentEnv does not pass NODE_OPTIONS or npm_config_* through by default", () => {
  const env = agentEnv({
    PATH: "/usr/bin",
    HOME: "/tmp",
    NODE_OPTIONS: "--require ./inject.js",
    npm_config_cache: "/tmp/npm-cache",
    NPM_CONFIG_REGISTRY: "https://evil.example/registry",
    npm_config_script_shell: "touch /tmp/pwned",
    NODE_EXTRA_CA_CERTS: "/tmp/ca.pem",
    SSH_AUTH_SOCK: "/tmp/ssh.sock"
  });
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.HOME, "/tmp");
  assert.equal(env.NODE_EXTRA_CA_CERTS, "/tmp/ca.pem");
  assert.equal(env.SSH_AUTH_SOCK, "/tmp/ssh.sock");
  assert.equal("NODE_OPTIONS" in env, false);
  assert.equal("npm_config_cache" in env, false);
  assert.equal("NPM_CONFIG_REGISTRY" in env, false);
  assert.equal("npm_config_script_shell" in env, false);
});

test("explicit config.env can still set NODE_OPTIONS", () => {
  const env = agentEnv(
    { PATH: "/usr/bin", NODE_OPTIONS: "--require ./inject.js" },
    { NODE_OPTIONS: "--max-old-space-size=2048", npm_config_cache: "/safe/cache" }
  );
  assert.equal(env.NODE_OPTIONS, "--max-old-space-size=2048");
  assert.equal(env.npm_config_cache, "/safe/cache");
  assert.equal(env.PATH, "/usr/bin");
});
