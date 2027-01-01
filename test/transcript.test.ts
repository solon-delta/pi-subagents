import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { SessionManager, type SessionMessageEntry } from "@earendil-works/pi-coding-agent";

import { readTranscript } from "../src/transcript.ts";

/** One message of a child session, in the shape that pi writes to its file. */
type ChildMessage = SessionMessageEntry["message"];

const RUN_ID = "a1b2c3d4";

/**
 * The runs directory. The child session file and the stderr sidecar of a run
 * land flat in it, and the run id is the session id of the child, so the reader
 * finds the files of a run by that id.
 */
function runsDir(): string {
  return mkdtempSync(join(tmpdir(), "runs-"));
}

/**
 * The session of one child, written by the SessionManager of pi into the runs
 * directory. The writer is the pinned pi, so a format change of pi reaches this
 * input with the bump of the dependency, and no fixture of this repository
 * freezes an old format.
 */
function childSession(dir: string, id = RUN_ID): SessionManager {
  return SessionManager.create(dir, dir, { id });
}

/** A user message, as pi stores the task that went in on stdin. */
function userMessage(text: string): Extract<ChildMessage, { role: "user" }> {
  return { role: "user", content: text, timestamp: Date.now() };
}

/** An assistant message. The fields that no reader looks at hold zero. */
function assistantMessage(content: Extract<ChildMessage, { role: "assistant" }>["content"]) {
  return {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "stub",
    model: "stub-model",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  } satisfies ChildMessage;
}

test("the first user message is the task and stays out of the rows", () => {
  const dir = runsDir();
  const session = childSession(dir);
  session.appendMessage(userMessage("the task"));
  session.appendMessage(assistantMessage([{ type: "text", text: "the answer" }]));

  const read = readTranscript(dir, RUN_ID);

  assert.equal(read.task, "the task");
  assert.deepEqual(read.rows, ["the answer"]);
});

test("the reader gives one row per line of every assistant message", () => {
  const dir = runsDir();
  const session = childSession(dir);
  session.appendMessage(assistantMessage([{ type: "text", text: "first\nsecond" }]));
  session.appendMessage(assistantMessage([{ type: "text", text: "third" }]));

  assert.deepEqual(readTranscript(dir, RUN_ID).rows, ["first", "second", "", "third"]);
});

test("the reader names a tool call and drops a thinking part", () => {
  const dir = runsDir();
  const session = childSession(dir);
  session.appendMessage(
    assistantMessage([
      { type: "thinking", thinking: "hmm" },
      { type: "toolCall", id: "1", name: "read", arguments: {} },
    ]),
  );
  session.appendMessage({
    role: "toolResult",
    toolCallId: "1",
    toolName: "read",
    content: [{ type: "text", text: "the file" }],
    isError: false,
    timestamp: Date.now(),
  });

  assert.deepEqual(readTranscript(dir, RUN_ID).rows, ["[tool read]"]);
});

test("a compacted run shows the messages that the summary replaced", () => {
  const dir = runsDir();
  const session = childSession(dir);
  const first = session.appendMessage(assistantMessage([{ type: "text", text: "early" }]));
  session.appendCompaction("a summary of the run", first, 100);
  session.appendMessage(assistantMessage([{ type: "text", text: "late" }]));

  assert.deepEqual(readTranscript(dir, RUN_ID).rows, ["early", "", "late"]);
});

test("the reader picks this run's file when two runs share the directory", () => {
  const dir = runsDir();
  childSession(dir, "a1b2c3d4").appendMessage(
    assistantMessage([{ type: "text", text: "first run" }]),
  );
  childSession(dir, "ffffffff").appendMessage(
    assistantMessage([{ type: "text", text: "second run" }]),
  );

  assert.deepEqual(readTranscript(dir, "ffffffff").rows, ["second run"]);
});

test("a run without a session file and without stderr has no row", () => {
  assert.deepEqual(readTranscript(runsDir(), RUN_ID), { task: "", rows: [] });
});

test("a child that died before its first message shows its stderr", () => {
  const dir = runsDir();
  writeFileSync(join(dir, `${RUN_ID}.stderr.log`), "Error: unknown flag\nthe child gave up\n");

  const read = readTranscript(dir, RUN_ID);

  assert.equal(read.task, "");
  assert.deepEqual(read.rows, [
    "[no session file, stderr follows]",
    "Error: unknown flag",
    "the child gave up",
  ]);
});

test("the session file of the run wins over the stderr of the run", () => {
  const dir = runsDir();
  writeFileSync(join(dir, `${RUN_ID}.stderr.log`), "a warning of the child\n");
  childSession(dir).appendMessage(assistantMessage([{ type: "text", text: "the answer" }]));

  assert.deepEqual(readTranscript(dir, RUN_ID).rows, ["the answer"]);
});
