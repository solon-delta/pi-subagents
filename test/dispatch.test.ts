import assert from "node:assert/strict";
import { test } from "node:test";

import { effectiveModel } from "../src/dispatch.ts";

const ACTIVE = "anthropic/claude-sonnet-5";
const AVAILABLE = [
  "anthropic/claude-sonnet-5",
  "anthropic/claude-haiku-4-5",
  "openai/claude-haiku-4-5",
  "openai/gpt-5",
];

test("an agent file without a model key takes the active model", () => {
  const chosen = effectiveModel(undefined, ACTIVE, AVAILABLE);

  assert.equal(chosen.model, ACTIVE);
  assert.equal(chosen.note, "");
});

test("an available provider/id reference is kept", () => {
  const chosen = effectiveModel("openai/gpt-5", ACTIVE, AVAILABLE);

  assert.equal(chosen.model, "openai/gpt-5");
  assert.equal(chosen.note, "");
});

test("a bare id that one available model carries becomes that reference", () => {
  const chosen = effectiveModel("gpt-5", ACTIVE, AVAILABLE);

  assert.equal(chosen.model, "openai/gpt-5");
  assert.equal(chosen.note, "");
});

test("a bare id that two available models carry falls back to the active model", () => {
  const chosen = effectiveModel("claude-haiku-4-5", ACTIVE, AVAILABLE);

  assert.equal(chosen.model, ACTIVE);
  assert.match(chosen.note, /claude-haiku-4-5/);
});

test("an unavailable model falls back to the active model and names both", () => {
  const chosen = effectiveModel("openai/gpt-4", ACTIVE, AVAILABLE);

  assert.equal(chosen.model, ACTIVE);
  assert.match(chosen.note, /openai\/gpt-4/);
  assert.match(chosen.note, /anthropic\/claude-sonnet-5/);
});

test("a session without an active model gives the child no model", () => {
  const chosen = effectiveModel("openai/gpt-4", undefined, AVAILABLE);

  assert.equal(chosen.model, undefined);
  assert.match(chosen.note, /openai\/gpt-4/);
});
