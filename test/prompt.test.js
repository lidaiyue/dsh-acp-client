import assert from "node:assert/strict";
import test from "node:test";

import { explainAgentError } from "../lib/acp.js";
import { hasUserPrompt, isHarnessSnapshot, isToolContinuation, messageText, userPromptOf, userTurnContent } from "../lib/prompt.js";

test("userPromptOf keeps only the latest user turn and drops system, tools, and history", () => {
  const text = userPromptOf([
    { role: "system", content: [{ type: "text", text: "You are a coding agent." }] },
    { role: "developer", content: [{ type: "text", text: "tool catalog" }] },
    { role: "user", content: [{ type: "text", text: "old question" }] },
    { role: "assistant", content: [{ type: "text", text: "old answer" }, { type: "tool-call", name: "bash", arguments: "{}" }] },
    { role: "tool", content: [{ type: "text", text: "tool result" }] },
    { role: "user", content: [{ type: "text", text: "fix the typo" }] }
  ]);
  assert.equal(text, "fix the typo");
});

test("userPromptOf joins trailing user messages and ignores empty blocks", () => {
  const text = userPromptOf([
    { role: "user", content: [{ type: "text", text: "first" }] },
    { role: "user", content: [{ type: "text", text: "second" }, { type: "image" }] }
  ]);
  assert.equal(text, "first\n\nsecond");
  assert.equal(messageText([{ type: "text", text: "a" }, { type: "text", text: "b" }]), "ab");
});

test("userPromptOf returns empty when there is no user text", () => {
  assert.equal(userPromptOf([]), "");
  assert.equal(userPromptOf([{ role: "system", content: [{ type: "text", text: "sys" }] }]), "");
  assert.equal(userPromptOf(undefined), "");
});

test("explainAgentError asks the user to log in with the official CLI", () => {
  assert.match(explainAgentError({ code: "ENOENT", message: "spawn codebuddy ENOENT" }, "codebuddy"), /官方 CLI/);
  assert.match(explainAgentError(new Error("unauthorized: please login")), /官方 CLI/);
  assert.equal(explainAgentError(new Error("plain failure")), "plain failure");
});

test("userTurnContent keeps official wire order of text and images", () => {
  const attachment = { attachmentId: "sha256:abcdef01", mediaType: "image/png", bytes: 10, width: 1, height: 1 };
  const content = userTurnContent([
    { role: "system", content: [{ type: "text", text: "ignore" }] },
    { role: "user", content: [{ type: "text", text: "old" }] },
    { role: "assistant", content: [{ type: "text", text: "old answer" }] },
    { role: "user", content: [
      { type: "text", text: "look at " },
      { type: "image", attachment },
      { type: "text", text: " please" }
    ] }
  ]);
  assert.deepEqual(content, [
    { type: "text", text: "look at " },
    { type: "image", attachment },
    { type: "text", text: " please" }
  ]);
  assert.equal(hasUserPrompt(content), true);
  assert.equal(userPromptOf([
    { role: "user", content: [
      { type: "text", text: "look at " },
      { type: "image", attachment },
      { type: "text", text: " please" }
    ] }
  ]), "look at  please");
});

test("userTurnContent allows an image-only user turn", () => {
  const attachment = { attachmentId: "sha256:abcdef01", mediaType: "image/png", bytes: 10, width: 1, height: 1 };
  const content = userTurnContent([
    { role: "system", content: [{ type: "text", text: "sys" }] },
    { role: "user", content: [{ type: "image", attachment }] }
  ]);
  assert.deepEqual(content, [{ type: "image", attachment }]);
  assert.equal(hasUserPrompt(content), true);
  assert.equal(userPromptOf([{ role: "user", content: [{ type: "image", attachment }] }]), "");
});


const RUNTIME_REMINDER = `<system-reminder>
The following information describes your current session:

The current working directory is /tmp/project.

File policy: danger-full-access. Approval prompts are disabled and auto-rejected.
Current DeepSeek Harness implementation checkout: /tmp/dsh.
Current DeepSeek Harness Web GUI: http://127.0.0.1:3080
</system-reminder>`;

function runtimeContextMessage(text = RUNTIME_REMINDER) {
  return {
    role: "user",
    source: {
      kind: "runtime-context",
      form: "snapshot",
      sections: [
        { name: "working-directory", text: "The current working directory is /tmp/project." },
        { name: "permission", text: "File policy: danger-full-access." }
      ]
    },
    content: [{ type: "text", text }]
  };
}

test("userTurnContent drops runtime-context snapshots and keeps typed user text", () => {
  const messages = [
    { role: "system", content: [{ type: "text", text: "You are powered by DeepSeek Harness." }] },
    { role: "user", content: [{ type: "text", text: "请介绍下你自己" }] },
    runtimeContextMessage()
  ];
  const content = userTurnContent(messages);
  assert.deepEqual(content, [{ type: "text", text: "请介绍下你自己" }]);
  assert.equal(userPromptOf(messages), "请介绍下你自己");
  assert.equal(isHarnessSnapshot(runtimeContextMessage()), true);
  const joined = userPromptOf(messages);
  assert.equal(joined.includes("danger-full-access"), false);
  assert.equal(joined.includes("127.0.0.1:3080"), false);
  assert.equal(joined.includes("DeepSeek Harness"), false);
  assert.equal(joined.includes("<system-reminder>"), false);
});

test("userPromptOf is empty when the only trailing user message is runtime-context", () => {
  assert.equal(userPromptOf([runtimeContextMessage()]), "");
  assert.equal(userPromptOf([
    { role: "user", content: [{ type: "text", text: "old question" }] },
    { role: "assistant", content: [{ type: "text", text: "old answer" }] },
    runtimeContextMessage()
  ]), "");
  assert.equal(hasUserPrompt(userTurnContent([runtimeContextMessage()])), false);
});

test("userTurnContent still joins trailing typed user messages around a runtime-context snapshot", () => {
  const text = userPromptOf([
    { role: "user", content: [{ type: "text", text: "first" }] },
    { role: "user", content: [{ type: "text", text: "second" }] },
    runtimeContextMessage()
  ]);
  assert.equal(text, "first\n\nsecond");
});

test("userTurnContent drops a user-shaped system-prompt message", () => {
  const messages = [
    {
      role: "user",
      source: { kind: "system-prompt" },
      content: [{ type: "text", text: "powered by DeepSeek Harness. Artifact pages at the Web GUI." }]
    },
    { role: "user", content: [{ type: "text", text: "hello" }] }
  ];
  assert.equal(isHarnessSnapshot(messages[0]), true);
  assert.equal(userPromptOf(messages), "hello");
});

test("userTurnContent keeps typed text that mentions a system-reminder tag", () => {
  const messages = [
    {
      role: "user",
      source: { kind: "user" },
      content: [{ type: "text", text: "what is a <system-reminder> tag?" }]
    }
  ];
  assert.equal(isHarnessSnapshot(messages[0]), false);
  assert.equal(userPromptOf(messages), "what is a <system-reminder> tag?");
});

test("userTurnContent drops a source-less message that is only a system-reminder frame", () => {
  const snapshot = { role: "user", content: [{ type: "text", text: RUNTIME_REMINDER }] };
  assert.equal(isHarnessSnapshot(snapshot), true);
  assert.equal(userPromptOf([
    { role: "user", content: [{ type: "text", text: "请介绍下你自己" }] },
    snapshot
  ]), "请介绍下你自己");
  assert.equal(userPromptOf([snapshot]), "");
});

test("userTurnContent keeps an image-only user turn next to runtime-context", () => {
  const attachment = { attachmentId: "sha256:abcdef01", mediaType: "image/png", bytes: 10, width: 1, height: 1 };
  const content = userTurnContent([
    { role: "user", content: [{ type: "image", attachment }] },
    runtimeContextMessage()
  ]);
  assert.deepEqual(content, [{ type: "image", attachment }]);
  assert.equal(hasUserPrompt(content), true);
});

test("isToolContinuation distinguishes tool continuations from empty user prompts", () => {
  assert.equal(isToolContinuation([
    { role: "user", content: [{ type: "text", text: "review" }] },
    { role: "assistant", content: [{ type: "tool-call", id: "c1", name: "bash", arguments: "{}" }] },
    { role: "tool", content: [{ type: "text", text: "Cancelled" }], isError: true }
  ]), true);
  assert.equal(isToolContinuation([
    { role: "user", content: [{ type: "text", text: "review" }] },
    { role: "assistant", content: [{ type: "tool-call", id: "c1", name: "bash", arguments: "{}" }] },
    { role: "tool", content: [{ type: "text", text: "Cancelled" }], isError: true },
    runtimeContextMessage()
  ]), true);
  assert.equal(isToolContinuation([
    { role: "user", content: [{ type: "text", text: "   " }] }
  ]), false);
  assert.equal(isToolContinuation([
    { role: "user", content: [{ type: "text", text: "old" }] },
    { role: "assistant", content: [{ type: "text", text: "done" }] },
    runtimeContextMessage()
  ]), false);
  assert.equal(isToolContinuation([
    { role: "user", content: [{ type: "text", text: "old" }] },
    { role: "tool", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: [{ type: "text", text: "" }] }
  ]), false);
  assert.equal(isToolContinuation([]), false);
});
