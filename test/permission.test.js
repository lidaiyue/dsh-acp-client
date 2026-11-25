import assert from "node:assert/strict";
import test from "node:test";

import {
  optionForDecision,
  permissionView,
  pickAllowOptionId,
  pickRejectOptionId,
  normalizeDecisionKind
} from "../lib/permission.js";

const FOUR = [
  { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
  { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
  { optionId: "reject-once", name: "Reject", kind: "reject_once" },
  { optionId: "reject-always", name: "Reject always", kind: "reject_always" }
];

test("optionForDecision returns the offered optionId for each official kind", () => {
  assert.equal(optionForDecision(FOUR, "allow-once"), "allow-once");
  assert.equal(optionForDecision(FOUR, "allow_once"), "allow-once");
  assert.equal(optionForDecision(FOUR, "allow-always"), "allow-always");
  assert.equal(optionForDecision(FOUR, "allow_always"), "allow-always");
  assert.equal(optionForDecision(FOUR, "reject"), "reject-once");
  assert.equal(optionForDecision(FOUR, "reject-always"), "reject-always");
});

test("optionForDecision honors an explicit optionId only when the agent offered it", () => {
  assert.equal(optionForDecision(FOUR, "reject", "allow-always"), "allow-always");
  assert.equal(optionForDecision(FOUR, "allow-once", "not-offered"), undefined);
  assert.equal(optionForDecision(FOUR, "cancelled"), undefined);
  assert.equal(normalizeDecisionKind("cancelled"), "cancelled");
});

test("optionForDecision does not guess the first or last option when kinds do not match", () => {
  const onlyReject = [{ optionId: "reject-once", name: "Reject", kind: "reject_once" }];
  assert.equal(optionForDecision(onlyReject, "allow-once"), undefined);
  const onlyAlways = [{ optionId: "allow-always", name: "Always", kind: "allow_always" }];
  assert.equal(optionForDecision(onlyAlways, "allow-once"), undefined);
  assert.equal(optionForDecision(onlyAlways, "allow-always"), "allow-always");
});

test("pickAllowOptionId prefers allow_once then allow_always", () => {
  assert.equal(pickAllowOptionId(FOUR), "allow-once");
  assert.equal(pickAllowOptionId([
    { optionId: "allow-always", kind: "allow_always" },
    { optionId: "reject-once", kind: "reject_once" }
  ]), "allow-always");
  assert.equal(pickAllowOptionId([{ optionId: "reject-once", kind: "reject_once" }]), undefined);
});

test("pickRejectOptionId prefers reject_once then reject_always", () => {
  assert.equal(pickRejectOptionId(FOUR), "reject-once");
  assert.equal(pickRejectOptionId([{ optionId: "reject-always", kind: "reject_always" }]), "reject-always");
});

test("permissionView reads v1 toolCall and v2 subject, including description", () => {
  const v1 = permissionView({
    sessionId: "s1",
    toolCall: { toolCallId: "t1", title: "Run ls" },
    options: FOUR
  });
  assert.equal(v1.toolCallId, "t1");
  assert.equal(v1.title, "Run ls");
  assert.equal(v1.description, "");
  assert.equal(v1.options.length, 4);

  const v2 = permissionView({
    sessionId: "s1",
    title: "Approve file edit?",
    description: "Allow the Agent to edit main.rs",
    subject: { type: "tool_call", toolCall: { toolCallId: "call_001", title: "Edit" } },
    options: FOUR
  });
  assert.equal(v2.toolCallId, "call_001");
  assert.equal(v2.title, "Approve file edit?");
  assert.equal(v2.description, "Allow the Agent to edit main.rs");
  assert.equal(v2.options[1].kind, "allow_always");
});
