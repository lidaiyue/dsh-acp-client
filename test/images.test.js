import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  acpPromptFromContent,
  acpPromptHasContent,
  promptPreview,
  textOnlyImageText
} from "../lib/images.js";
import { IMAGE_READ_ERROR, userTurnContent } from "../lib/prompt.js";

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PNG_BYTES = Buffer.from(PNG_BASE64, "base64");
const ATTACHMENT = {
  attachmentId: "sha256:abcdef0123456789deadbeef",
  mediaType: "image/png",
  bytes: PNG_BYTES.length,
  width: 1,
  height: 1
};

function attachments(impl) {
  return { readImage: impl };
}

test("acpPromptFromContent keeps text-only prompts unchanged", async () => {
  const prompt = await acpPromptFromContent([{ type: "text", text: "fix the typo" }]);
  assert.deepEqual(prompt, [{ type: "text", text: "fix the typo" }]);
  assert.equal(acpPromptHasContent(prompt), true);
});

test("mixed text and image blocks keep official wire order", async () => {
  const prompt = await acpPromptFromContent([
    { type: "text", text: "look at " },
    { type: "image", attachment: ATTACHMENT },
    { type: "text", text: " please" }
  ], {
    attachments: attachments(async (ref) => {
      assert.equal(ref, ATTACHMENT);
      return { ref: ATTACHMENT, data: PNG_BYTES };
    })
  });
  assert.deepEqual(prompt, [
    { type: "text", text: "look at " },
    { type: "image", data: PNG_BASE64, mimeType: "image/png" },
    { type: "text", text: " please" }
  ]);
  assert.equal(promptPreview(prompt).includes(PNG_BASE64), false);
  assert.match(promptPreview(prompt), /\[image\]/);
});

test("an image-only prompt is allowed", async () => {
  const prompt = await acpPromptFromContent(
    [{ type: "image", attachment: ATTACHMENT }],
    { attachments: attachments(async () => ({ ref: ATTACHMENT, data: PNG_BYTES })) }
  );
  assert.equal(prompt.length, 1);
  assert.equal(prompt[0].type, "image");
  assert.equal(prompt[0].mimeType, "image/png");
  assert.equal(prompt[0].data, PNG_BASE64);
  assert.equal(acpPromptHasContent(prompt), true);
});

test("offloaded images use official placeholder text instead of bytes", async () => {
  const calls = [];
  const prompt = await acpPromptFromContent(
    [
      { type: "text", text: "what is this?" },
      { type: "image", attachment: ATTACHMENT, offloaded: true }
    ],
    { attachments: attachments(async () => { calls.push("read"); return { ref: ATTACHMENT, data: PNG_BYTES }; }) }
  );
  assert.deepEqual(prompt, [
    { type: "text", text: "what is this?" },
    { type: "text", text: textOnlyImageText(ATTACHMENT) }
  ]);
  assert.equal(calls.length, 0);
  assert.match(prompt[1].text, /image omitted because this model accepts text only/);
});

test("unreadable images fail closed and do not drop the image silently", async () => {
  await assert.rejects(
    () => acpPromptFromContent(
      [
        { type: "text", text: "look" },
        { type: "image", attachment: ATTACHMENT }
      ],
      { attachments: attachments(async () => { throw new Error("corrupt"); }) }
    ),
    (err) => err && err.message === IMAGE_READ_ERROR
  );
  await assert.rejects(
    () => acpPromptFromContent([{ type: "image", attachment: ATTACHMENT }]),
    (err) => err && err.message === IMAGE_READ_ERROR
  );
});

test("userTurnContent feeds the same official order into ACP prompt conversion", async () => {
  const content = userTurnContent([
    { role: "user", content: [
      { type: "text", text: "look at " },
      { type: "image", attachment: ATTACHMENT },
      { type: "text", text: " please" }
    ] }
  ]);
  const prompt = await acpPromptFromContent(content, {
    attachments: attachments(async () => ({ ref: ATTACHMENT, data: PNG_BYTES }))
  });
  assert.equal(prompt[0].text, "look at ");
  assert.equal(prompt[1].type, "image");
  assert.equal(prompt[2].text, " please");
});

test("the host adapter injects the official attachments service before reading images", () => {
  const source = readFileSync(new URL("../lib/index.js", import.meta.url), "utf8");
  assert.match(source, /inject\(\["llm", "agents", "approval", "attachments", "permissionPresets"\]/);
});
