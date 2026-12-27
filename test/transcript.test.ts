import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";

import { SessionManager, type SessionMessageEntry } from "@earendil-works/pi-coding-agent";

import { readTranscript } from "../src/transcript.ts";

/** One message of a child session, in the shape that pi writes to its file. */
type ChildMessage = SessionMessageEntry["message"];

/**
 * A run directory. Its name is the run id, which is the session id of the child
 * as well, so the reader finds the file of this run by that name.
 */
function runDir(id = "a1b2c3d4"): string {
  const dir = join(mkdtempSync(join(tmpdir(), "run-")), id);
  mkdirSync(dir);
  return dir;
}

/**
 * The session of one child, written by the SessionManager of pi. The writer is
 * the pinned pi, so a format change of pi reaches this input with the bump of
 * the dependency, and no fixture of this repository freezes an old format.
 */
function childSession(dir: string): SessionManager {
  return SessionManager.create(dir, dir, { id: basename(dir) });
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
  const dir = runDir();
  const session = childSession(dir);
  session.appendMessage(userMessage("the task"));
  session.appendMessage(assistantMessage([{ type: "text", text: "the answer" }]));

  const read = readTranscript(dir);

  assert.equal(read.task, "the task");
  assert.deepEqual(read.rows, ["the answer"]);
});

test("the reader gives one row per line of every assistant message", () => {
  const dir = runDir();
  const session = childSession(dir);
  session.appendMessage(assistantMessage([{ type: "text", text: "first\nsecond" }]));
  session.appendMessage(assistantMessage([{ type: "text", text: "third" }]));

  assert.deepEqual(readTranscript(dir).rows, ["first", "second", "", "third"]);
});

test("the reader names a tool call and drops a thinking part", () => {
  const dir = runDir();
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

  assert.deepEqual(readTranscript(dir).rows, ["[tool read]"]);
});

test("a compacted run shows the messages that the summary replaced", () => {
  const dir = runDir();
  const session = childSession(dir);
  const first = session.appendMessage(assistantMessage([{ type: "text", text: "early" }]));
  session.appendCompaction("a summary of the run", first, 100);
  session.appendMessage(assistantMessage([{ type: "text", text: "late" }]));

  assert.deepEqual(readTranscript(dir).rows, ["early", "", "late"]);
});

test("a run without a session file and without stderr has no row", () => {
  assert.deepEqual(readTranscript(runDir()), { task: "", rows: [] });
});

test("a child that died before its first message shows its stderr", () => {
  const dir = runDir();
  writeFileSync(join(dir, "stderr.log"), "Error: unknown flag\nthe child gave up\n");

  const read = readTranscript(dir);

  assert.equal(read.task, "");
  assert.deepEqual(read.rows, [
    "[no session file, stderr follows]",
    "Error: unknown flag",
    "the child gave up",
  ]);
});

test("the session file of the run wins over the stderr of the run", () => {
  const dir = runDir();
  writeFileSync(join(dir, "stderr.log"), "a warning of the child\n");
  childSession(dir).appendMessage(assistantMessage([{ type: "text", text: "the answer" }]));

  assert.deepEqual(readTranscript(dir).rows, ["the answer"]);
});
