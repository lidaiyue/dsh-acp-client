import assert from "node:assert/strict";
import test from "node:test";

import { createUpdateNormalizer, negotiateInitialize } from "../lib/dialect.js";

test("v2 session baseline resumes even without a resume key", () => {
  const claude = negotiateInitialize({
    protocolVersion: 2,
    info: { name: "claude-agent-acp", title: "Claude Agent", version: "0.111.0" },
    capabilities: {
      session: {
        prompt: { image: {} },
        mcp: { stdio: {} },
        delete: {},
        fork: {}
      }
    }
  });
  assert.equal(claude.generation, 2);
  assert.equal(claude.loadSession, true);
  assert.equal(claude.resumeMethod, "session/resume");
});

test("v1 loadSession stays on session/load, and resume-only agents switch methods", () => {
  const loaded = negotiateInitialize({
    protocolVersion: 1,
    agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } }
  });
  assert.equal(loaded.generation, 1);
  assert.equal(loaded.loadSession, true);
  assert.equal(loaded.resumeMethod, "session/load");

  const harness = negotiateInitialize({
    protocolVersion: 1,
    agentCapabilities: { sessionCapabilities: { resume: {} } }
  });
  assert.equal(harness.loadSession, true);
  assert.equal(harness.resumeMethod, "session/resume");
});

test("a v1 body that only advertises protocolVersion 2 is not v2", () => {
  const openIdeaShape = negotiateInitialize({
    protocolVersion: 2,
    agentInfo: { name: "agent", version: "1" },
    agentCapabilities: { loadSession: true }
  });
  assert.equal(openIdeaShape.generation, 1);
  assert.equal(openIdeaShape.resumeMethod, "session/load");
});

test("a whole agent message keeps only the suffix its chunks missed", () => {
  const normalizer = createUpdateNormalizer();
  const chunk = normalizer.normalize("s", {
    sessionUpdate: "agent_message_chunk",
    messageId: "m1",
    content: { type: "text", text: "hello " }
  });
  assert.equal(chunk[0].content.text, "hello ");
  const whole = normalizer.normalize("s", {
    sessionUpdate: "agent_message",
    messageId: "m1",
    content: { type: "text", text: "hello world" }
  });
  assert.equal(whole.length, 1);
  assert.equal(whole[0].sessionUpdate, "agent_message_chunk");
  assert.equal(whole[0].content.text, "world");
  const again = normalizer.normalize("s", {
    sessionUpdate: "agent_message",
    messageId: "m1",
    content: { type: "text", text: "hello world" }
  });
  assert.deepEqual(again, []);
});
