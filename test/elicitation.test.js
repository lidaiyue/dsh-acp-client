import assert from "node:assert/strict";
import test from "node:test";
import { formOf, answerForm, DECLINE } from "../lib/elicitation.js";

const params = {
  mode: "form",
  message: "Pick a color",
  requestedSchema: {
    type: "object",
    required: ["color"],
    properties: {
      color: { type: "string", title: "Color", enum: ["red", "blue"] },
      count: { type: "integer", title: "Count", default: 1 }
    }
  }
};

test("formOf reads a JSON Schema into fields", () => {
  const form = formOf(params);
  assert.equal(form.message, "Pick a color");
  assert.equal(form.fields[0].kind, "choice");
  assert.equal(form.fields[0].required, true);
  assert.equal(form.fields[1].kind, "integer");
});

test("answerForm accepts, declines, or cancels", () => {
  const form = formOf(params);
  const accepted = answerForm(form, { color: "red", count: 2 });
  assert.equal(accepted.response.action, "accept");
  assert.deepEqual(accepted.response.content, { color: "red", count: 2 });
  assert.match(accepted.chosen, /Color: red/);
  assert.deepEqual(answerForm(form, DECLINE).response, { action: "decline" });
  assert.equal(answerForm(form, undefined).response.action, "cancel");
});

test("formOf rejects url mode and missing schema", () => {
  assert.throws(() => formOf({ mode: "url", url: "https://example" }), /only form/);
  assert.throws(() => formOf({ mode: "form" }), /requestedSchema/);
});
