import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

import { parseSessionEntries, type SessionMessageEntry } from "@earendil-works/pi-coding-agent";

/**
 * The stderr of a child, which src/run.ts writes when the child wrote to it.
 * The writer takes the name from here, so one module names the file.
 */
export const STDERR_FILE = "stderr.log";

/** The first row of a run whose child never reached its first message. */
const STDERR_MARKER = "[no session file, stderr follows]";

/** One message of a child session, in the shape that pi writes to its file. */
type ChildMessage = SessionMessageEntry["message"];

/** The transcript of one run, as a reader sees it. */
export interface RunTranscript {
  /** The task of the run, from its first user message, or the empty text. */
  task: string;
  /** What the child said and did. An empty list means that it printed nothing. */
  rows: string[];
}

/**
 * The session file of this run. The run directory is named for the run id, and
 * the child ran with that id as its session id, so the name of the file ends in
 * it. The timestamp in front of it needs no glob this way.
 */
function sessionFile(dir: string): string | undefined {
  const suffix = `_${basename(dir)}.jsonl`;
  try {
    const name = readdirSync(dir).find((entry) => entry.endsWith(suffix));
    return name === undefined ? undefined : join(dir, name);
  } catch {
    return undefined;
  }
}

/** The text of one user message. pi stores the task as plain text or as parts. */
function taskText(content: Extract<ChildMessage, { role: "user" }>["content"]): string {
  if (!Array.isArray(content)) return content;
  return content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/**
 * The rows of one assistant message. A tool call gives a row that names the
 * tool, so a run that only works with tools still shows what it does. A
 * thinking part carries no row.
 */
function messageRows(message: Extract<ChildMessage, { role: "assistant" }>): string[] {
  const rows: string[] = [];
  for (const part of message.content) {
    if (part.type === "text") rows.push(...part.text.split("\n"));
    if (part.type === "toolCall") rows.push(`[tool ${part.name}]`);
  }
  return rows;
}

/**
 * The stderr of a child that left no session file. pi writes the file only once
 * the session holds a message, so a child that died on its command line has
 * none, and its stderr is the whole evidence of the run. The marker names the
 * stream, so a reader knows what is on screen.
 */
function stderrTranscript(dir: string): RunTranscript {
  try {
    const text = readFileSync(join(dir, STDERR_FILE), "utf8").trimEnd();
    return { task: "", rows: [STDERR_MARKER, ...text.split("\n")] };
  } catch {
    return { task: "", rows: [] };
  }
}

/**
 * Read the session file that the child of one run wrote. The entries come out
 * in file order, which is the raw history of the child: a projection helper of
 * pi would apply context edits and hide the messages that a compaction replaced
 * with its summary, and a human reads the view to see what the child did.
 *
 * The first user message is the task, because the launch sends the task and
 * nothing else on stdin. Every assistant message gives its rows, and a tool
 * result carries none.
 */
export function readTranscript(dir: string): RunTranscript {
  const file = sessionFile(dir);
  if (file === undefined) return stderrTranscript(dir);

  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return { task: "", rows: [] };
  }

  let task = "";
  const rows: string[] = [];
  for (const entry of parseSessionEntries(text)) {
    if (entry.type !== "message") continue;
    const message = entry.message;

    if (message.role === "user") {
      // A steering message can arrive later. Only the first one is the task.
      if (task === "") task = taskText(message.content);
      continue;
    }
    if (message.role !== "assistant") continue;

    const before = rows.length;
    rows.push(...messageRows(message));
    // One blank row between two messages, so the reader sees where one ends.
    if (rows.length > before) rows.push("");
  }

  // The blank row after the last message carries nothing.
  if (rows.at(-1) === "") rows.pop();
  return { task, rows };
}
