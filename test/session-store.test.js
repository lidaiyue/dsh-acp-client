import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  SessionLoadError,
  canLoadSession,
  createSessionStore,
  isReplayConversationUpdate,
  storeKey,
  REPLAY_GRACE_MS
} from "../lib/session-store.js";

test("store persists ACP session ids beside a DSH session and agent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-acp-store-"));
  try {
    const store = createSessionStore({ path: join(dir, "sessions.json") });
    assert.equal(store.get("s1", "codebuddy"), undefined);
    store.save("s1", "codebuddy", { acpSessionId: "acp-1", cwd: "/tmp/ws" });
    assert.deepEqual(store.get("s1", "codebuddy").acpSessionId, "acp-1");
    assert.equal(store.get("s1", "claude"), undefined);
    assert.equal(storeKey("s1", "codebuddy"), "s1::codebuddy");
    store.markFresh("s1", "codebuddy");
    assert.equal(store.get("s1", "codebuddy").startFresh, true);
    store.clear("s1", "codebuddy");
    assert.equal(store.get("s1", "codebuddy"), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("canLoadSession treats a v2 session object as resumable", () => {
  assert.equal(canLoadSession({ capabilities: { session: { prompt: { image: {} } } } }), false);
  assert.equal(canLoadSession({
    info: { name: "claude-agent-acp", version: "0.111.0" },
    capabilities: { session: { prompt: { image: {} }, mcp: {} } }
  }), true);
  assert.equal(canLoadSession({ capabilities: { session: { load: {} } } }), true);
  assert.equal(canLoadSession({ agentCapabilities: { loadSession: true } }), true);
  assert.equal(canLoadSession({ agentCapabilities: { sessionCapabilities: { resume: {} } } }), true);
  assert.equal(REPLAY_GRACE_MS, 300);
  assert.equal(isReplayConversationUpdate("agent_message_chunk"), true);
  assert.equal(isReplayConversationUpdate("usage_update"), false);
  assert.equal(isReplayConversationUpdate("replay_complete"), false);
});

test("SessionLoadError tells the user to send another message", () => {
  const err = new SessionLoadError("session not found", { agentName: "CodeBuddy" });
  assert.equal(err.code, "session-load");
  assert.match(err.userMessage("zh"), /请再发送一条消息/);
  assert.match(err.userMessage("zh"), /智能体将看不到此前的对话/);
  assert.match(err.userMessage("en"), /Send the message again/);
});
