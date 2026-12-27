import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { AgentDefinition } from "./agent-file.ts";
import { type ChildNesting, isSyntheticPath } from "./nesting.ts";
import { createRunRecord, type RunRecord, type RunStatus } from "./run-record.ts";
import { STDERR_FILE } from "./transcript.ts";

export type { RunRecord, RunStatus } from "./run-record.ts";

/** How long a stopped child may take to end its own work before SIGKILL. */
const GRACE_MS = 3_000;

/** The message that carries a finished run back into the parent conversation. */
export function resultMessage(record: RunRecord, text: string): string {
  const head = `Subagent "${record.agent}" (run ${record.id}) ${record.status}.`;
  return text === "" ? head : `${head}\n\n${text}`;
}

export interface RunOptions {
  agent: AgentDefinition;
  /**
   * The model this child runs, or undefined for the pi default. The dispatcher
   * resolved it against the models of the session, so the agent file model is
   * not used here. See `effectiveModel` in src/dispatch.ts.
   */
  model: string | undefined;
  /** Depth, limit, tools and extension files of this child. */
  nesting: ChildNesting;
  /**
   * The system prompt block of the resolved skills, or the empty text for an
   * agent that names none. It goes after the body of the agent file.
   */
  skillsBlock: string;
  task: string;
  /** Working directory of the child. */
  cwd: string;
  /** Directory that holds one subdirectory per run. */
  runsDir: string;
  env: NodeJS.ProcessEnv;
  /** Wall clock limit in milliseconds. Zero means that the run has no limit. */
  timeoutMs: number;
}

export interface RunOutcome {
  record: RunRecord;
  /** The message that goes back into the parent conversation. */
  message: string;
}

/**
 * One run, from its directory to its end. The module owns the status: the
 * caller starts, stops and waits, and never writes the record itself.
 */
export interface Run {
  id: string;
  /** Directory with the session file of the child and the record of this run. */
  dir: string;
  /** The status of the run right now. */
  readonly status: RunStatus;
  /** True while the run can still be stopped: it waits for a slot, or it runs. */
  readonly live: boolean;
  /** True once the run has spawned a child. A queued run has none. */
  readonly started: boolean;
  /**
   * Spawn the child. A run that was stopped while it waited for a slot does
   * nothing here, and a second call does nothing.
   */
  start(): void;
  /**
   * End the run. A run that never started ends here. A running run keeps the
   * status from this call, and its child takes SIGTERM now and SIGKILL a few
   * seconds later, so the child has time to end its own work first. A run that
   * already ended does not change.
   */
  stop(why: string): void;
  /** Resolves when the run ends, whether or not a child ever ran. */
  done: Promise<RunOutcome>;
}

/**
 * The path of the pi executable. The environment variable is the single test
 * seam: a test points it at a fake pi script.
 */
function piExecutable(env: NodeJS.ProcessEnv): string {
  return env.PI_SUBAGENTS_PI_BIN ?? "pi";
}

/**
 * The command line of one child run. The task text is not here: pi reads a
 * positional argument that starts with "@" as a file path, and it has no escape
 * for that, so the task goes to the child on stdin.
 *
 * The child keeps its own session file, in its run directory and under its run
 * id. A custom session directory makes pi write the file flat, so the name of
 * the file is `<timestamp>_<run id>.jsonl` and nothing else lands there. The
 * session of a child therefore stays out of the session group of the working
 * directory, where `--continue` and the session picker would offer it.
 *
 * The child is started with "--no-skills", so it sees no skill of the host
 * catalogue. The skills of the agent file reach it in the system prompt.
 *
 * The child loads the extensions of the host, so the behavior the user chose
 * reaches it. The extension file of every granted tool is still named here,
 * because a tool may come from a file that discovery does not reach. pi reads
 * one file once, so a file from both ways loads once. A built-in tool needs no
 * file.
 *
 * The tool list stays the only gate: `--tools` is an allowlist over built-in
 * tools, extension tools and SDK tools, so an extension that the child loads
 * gives it no tool that the list leaves out.
 */
function childArguments(options: RunOptions, id: string, dir: string): string[] {
  const { agent, nesting } = options;
  const args = [
    "--print",
    "--no-skills",
    "--no-context-files",
    "--session-dir",
    dir,
    "--session-id",
    id,
  ];

  if (nesting.tools.length === 0) args.push("--no-tools");
  else args.push("--tools", nesting.tools.join(","));
  // A synthetic path names no file, and the child loader rejects it. Nesting
  // keeps one out of this list already, so this is the second gate: a slip
  // there must not reach the command line of the child.
  for (const file of nesting.extensions) {
    if (!isSyntheticPath(file)) args.push("--extension", file);
  }

  if (options.model !== undefined) args.push("--model", options.model);

  // An empty body still sends the flag. A replace agent with an empty body asks
  // for an empty system prompt, not for the pi default prompt.
  const flag = agent.systemPromptMode === "append" ? "--append-system-prompt" : "--system-prompt";
  args.push(flag, `${agent.systemPrompt}${options.skillsBlock}`);

  return args;
}

/**
 * Give a run its id, its directory and its record, and hand back the whole
 * lifecycle. The child does not run yet, so the record says "queued" until
 * start spawns it.
 *
 * This function drives the child process. The status of the run belongs to
 * src/run-record.ts, which every event below reports to.
 */
export function createRun(options: RunOptions): Run {
  // Eight hex characters. The value is the name of the run directory, the id of
  // the record and the session id of the child, and it satisfies the session id
  // rules of pi, which ask for an alphanumeric character at both ends.
  const id = randomBytes(4).toString("hex");
  const dir = join(options.runsDir, id);
  mkdirSync(dir, { recursive: true });
  const args = childArguments(options, id, dir);

  const state = createRunRecord(dir, {
    id,
    agent: options.agent.name,
    model: options.model ?? null,
    depth: options.nesting.depth,
    removedTools: options.nesting.removed,
  });
  const record = state.record;

  /** What the child printed on stdout. In print mode that is its answer. */
  const output: string[] = [];
  /** What the child printed on stderr. */
  const errors: string[] = [];
  /** The reason of a kill of ours. It replaces the answer of the child. */
  // ponytail: the reason stays in this variable and never reaches run.json, so
  // a timeout and a child that never started both read "failed" on disk. Give
  // the record a reason field when a reader has to tell them apart later.
  let killedWhy: string | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  let timer: NodeJS.Timeout | undefined;

  // A failed spawn emits "error" and then "close", so both handlers run. The
  // record owns the outcome: state.close writes once, and a second call finds
  // an end time and leaves the record alone. The promise takes the first
  // message and drops every later one.
  let finish: (ok: boolean, failure: string) => void;
  const done = new Promise<RunOutcome>((resolve) => {
    finish = (ok, failure) => {
      clearTimeout(timer);

      state.close(ok);
      // The stderr of the child is the whole evidence of a run that died before
      // its first message, because pi writes no session file for such a run.
      if (errors.length > 0) writeFileSync(join(dir, STDERR_FILE), errors.join(""));
      // A killed child says why it ended. Its partial answer is not the answer
      // to the task, so the reason replaces it.
      //
      // The answer of a run is what print mode wrote on stdout, which is the
      // text of the last message of the child session. A run whose last message
      // is no assistant message, a run that ends on a tool call for example,
      // therefore answers nothing. The fleet view still shows the whole run.
      const text = killedWhy ?? output.join("").trim();
      // The stderr of the child speaks for a failed run alone. pi writes a
      // warning there for every new session id, so a run that worked must not
      // carry that line as its answer. A failed run keeps both its text and its
      // stderr: a truncated answer arrives with its note on stderr.
      const reason = ok ? "" : failure;
      const parts = [text, reason].filter((part) => part !== "");
      resolve({ record, message: resultMessage(record, parts.join("\n\n")) });
    };
  });

  /** End the run for a reason of ours: a stop by the caller, or the timeout. */
  const end = (status: "failed" | "stopped", why: string): void => {
    if (!state.live) return;
    killedWhy = why;
    // The record carries the status now, and not only when the child is gone.
    // A pi session that shuts down does not wait for the child to close.
    state.kill(status);

    if (child === undefined) {
      // The run still waits for a slot. It has no child to kill, so it ends
      // here, and start does nothing when the slot opens.
      finish(false, why);
      return;
    }

    // SIGTERM first. The signal handler of the child kills the bash trees of
    // its own level and ends its own session, which stops the runs of that
    // level. SIGKILL runs no handler, so all of that work would survive.
    const spawned = child;
    spawned.kill("SIGTERM");
    // The escalation replaces the timeout timer, which has no work left. A
    // child that ended before the timer fires takes no signal: node drops a
    // kill on a child it has reaped, so the signal never reaches a reused pid.
    // ponytail: one pid, not a process group. The child stays in the group of
    // pi. A child that ignores SIGTERM therefore dies alone, and its helpers,
    // its bash trees and the whole subagent tree below it stay alive. Only a
    // detached child covers that, and this project does not want one.
    clearTimeout(timer);
    timer = setTimeout(() => spawned.kill("SIGKILL"), GRACE_MS).unref();
  };

  const start = (): void => {
    if (!state.live || child !== undefined) return;

    state.start();

    const spawned = spawn(piExecutable(options.env), args, {
      cwd: options.cwd,
      // The nesting values travel to the child, which reads them when it
      // launches a child of its own.
      env: { ...options.env, ...options.nesting.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child = spawned;

    // The task goes on stdin. See the comment on childArguments.
    spawned.stdin.on("error", () => {});
    spawned.stdin.end(options.task);

    spawned.stdout.setEncoding("utf8");
    spawned.stderr.setEncoding("utf8");
    spawned.stdout.on("data", (chunk: string) => output.push(chunk));
    spawned.stderr.on("data", (chunk: string) => errors.push(chunk));

    spawned.on("error", (error) => finish(false, `The child did not start: ${error.message}`));
    // The close event arrives once the process is gone and both streams above
    // are at their end, so every chunk of the child is in hand here.
    spawned.on("close", (code) => finish(code === 0, errors.join("").trim()));

    if (options.timeoutMs > 0) {
      const limit = `${options.timeoutMs / 60_000} minutes`;
      timer = setTimeout(
        () => end("failed", `The run passed its limit of ${limit} and was killed.`),
        options.timeoutMs,
      );
    }
  };

  return {
    id,
    dir,
    get status() {
      return record.status;
    },
    get live() {
      return state.live;
    },
    get started() {
      return state.started;
    },
    start,
    stop: (why) => end("stopped", why),
    done,
  };
}
