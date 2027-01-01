import assert from "node:assert/strict";
import { test } from "node:test";

import type { AgentDefinition } from "../src/agent-file.ts";
import { childToolList } from "../src/child-tools.ts";

const agent: AgentDefinition = {
  name: "delegator",
  description: "Splits a task",
  tools: ["read", "bash", "subagent"],
  skills: [],
  model: undefined,
  systemPromptMode: "replace",
  systemPrompt: "You split a task.",
  file: "/agents/delegator.md",
};

/**
 * A built-in tool of pi, which carries no extension file. pi spells such a
 * path `builtin:<name>`, and an older pi wrote `<builtin:read>`.
 */
function builtIn(name: string) {
  return { name, path: `builtin:${name}` };
}

/** The live tool list of a session that loaded this extension. */
const SESSION_TOOLS = [
  builtIn("read"),
  builtIn("bash"),
  builtIn("write"),
  builtIn("grep"),
  { name: "subagent", path: "/pkg/pi-subagents/index.ts" },
  { name: "subagent_stop", path: "/pkg/pi-subagents/index.ts" },
];

test("a launch grants every tool of the agent file", () => {
  const tools = childToolList({ ...agent, tools: ["read", "bash"] }, SESSION_TOOLS);

  assert.deepEqual(tools, ["read", "bash"]);
});

test("an agent file that names the subagent tool fails and names the agent and the tool", () => {
  assert.throws(
    () => childToolList(agent, SESSION_TOOLS),
    (error: Error) => {
      assert.match(error.message, /delegator/);
      assert.match(error.message, /subagent/);
      return true;
    },
  );
});

test("an agent file that names the stop tool fails too", () => {
  assert.throws(
    () => childToolList({ ...agent, tools: ["read", "subagent_stop"] }, SESSION_TOOLS),
    (error: Error) => {
      assert.match(error.message, /delegator/);
      assert.match(error.message, /subagent_stop/);
      return true;
    },
  );
});

test("a subagent tool name fails even when the session lacks that tool", () => {
  // The refusal is about the agent file, not about the live list, so the same
  // name in a session without this extension still fails the launch.
  assert.throws(
    () => childToolList({ ...agent, tools: ["subagent"] }, [builtIn("read")]),
    /subagent/,
  );
});

test("a name that no tool of the session carries fails and names the tool", () => {
  assert.throws(
    () => childToolList({ ...agent, tools: ["read", "webserch"] }, SESSION_TOOLS),
    (error: Error) => {
      assert.match(error.message, /webserch/);
      assert.match(error.message, /delegator/);
      return true;
    },
  );
});

test("a tool without an extension file fails the launch and names the reason", () => {
  const live = [builtIn("read"), { name: "ask", path: "<sdk:ask>" }];

  assert.throws(
    () => childToolList({ ...agent, tools: ["read", "ask"] }, live),
    (error: Error) => {
      assert.match(error.message, /ask/);
      assert.match(error.message, /delegator/);
      assert.match(error.message, /<sdk:ask>/);
      assert.match(error.message, /cannot have it/);
      return true;
    },
  );
});

test("an agent with a skill gets the read tool that its file does not name", () => {
  const reader = { ...agent, tools: ["bash"], skills: ["review"] };

  assert.deepEqual(childToolList(reader, SESSION_TOOLS), ["bash", "read"]);
});

test("an agent with a skill that already names read keeps one read", () => {
  const reader = { ...agent, tools: ["read", "bash"], skills: ["review"] };

  assert.deepEqual(childToolList(reader, SESSION_TOOLS), ["read", "bash"]);
});

test("a session without read refuses a skill agent and names the agent", () => {
  const reader = { ...agent, tools: ["bash"], skills: ["review"] };

  assert.throws(
    () => childToolList(reader, [builtIn("bash")]),
    (error: Error) => {
      assert.match(error.message, /read/);
      assert.match(error.message, /delegator/);
      return true;
    },
  );
});
