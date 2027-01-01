import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { AgentDefinition } from "./agent-file.ts";
import { CHILD_MARKER_ENV, isSubagentTool } from "./child-tools.ts";
import { STDERR_SUFFIX } from "./transcript.ts";

/** How long a stopped child may take to end its own work before SIGKILL. */
const GRACE_MS = 3_000;

/** The status of a run. The list is here, next to the machine that sets it. */
export const RUN_STATUSES = ["queued", "running", "completed", "failed", "stopped"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/**
 * What one run is, held in memory only. The dispatcher's run map is the single
 * registry, so a restart clears the fleet view and no record file exists.
 */
export interface RunRecord {
  id: string;
  agent: string;
  /**
   * The model the child runs, after the dispatcher resolved the agent file
   * model against the models of the session. Null when the session had no
   * active model either, so the child took the pi default.
   */
  model: string | null;
  /**
   * The runs directory of the session, the flat directory that holds the
   * files of every run: the child session file and the stderr sidecar.
   */
  dir: string;
  /** ISO timestamps. A queued run has no start time and no end time. */
  queuedAt: string;
  startedAt?: string;
  endedAt?: string;
  status: RunStatus;
}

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
  /**
   * The tool allowlist of the child. The dispatcher built it from the agent
   * file, and it never names a subagent tool. `childArguments` drops those
   * names again as a second gate.
   */
  tools: string[];
  /**
   * The system prompt block of the resolved skills, or the empty text for an
   * agent that names none. It goes after the body of the agent file.
   */
  skillsBlock: string;
  task: string;
  /** Working directory of the child. */
  cwd: string;
  /**
   * Directory that holds the files of every run of the session: the child
   * session files and the stderr sidecars, all flat.
   */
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
 * One run, from its spawn to its end. The module owns the status: the caller
 * starts, stops and waits, and never sets a status itself.
 */
export interface Run {
  id: string;
  /** The record of this run, read by the fleet view of the session. */
  readonly record: RunRecord;
  /** The runs directory: it holds this run's session file and sidecar. */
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
 * The child keeps its own session file, flat in the runs directory and under
 * its run id. A custom session directory makes pi write the file there, so the
 * name of the file is `<timestamp>_<run id>.jsonl`. The session of a child
 * therefore stays out of the session group of the working directory, where
 * `--continue` and the session picker would offer it.
 *
 * The child is started with "--no-skills", so it sees no skill of the host
 * catalogue. The skills of the agent file reach it in the system prompt.
 *
 * The child loads the extensions of the host through the discovery of pi, and
 * the command line names no extension file. This extension registers nothing in
 * a child, because the launch sets the child marker in the environment.
 *
 * The tool list stays the only gate: `--tools` is an allowlist over built-in
 * tools, extension tools and SDK tools, so an extension that the child loads
 * gives it no tool that the list leaves out. The subagent tools are dropped
 * here again, so a slip above the run module still cannot name them.
 */
function childArguments(options: RunOptions, id: string): string[] {
  const { agent } = options;
  const args = ["--print", "--no-skills", "--session-dir", options.runsDir, "--session-id", id];

  const tools = options.tools.filter((tool) => !isSubagentTool(tool));
  if (tools.length === 0) args.push("--no-tools");
  else args.push("--tools", tools.join(","));

  if (options.model !== undefined) args.push("--model", options.model);

  // An empty body still sends the flag. A replace agent with an empty body asks
  // for an empty system prompt, not for the pi default prompt.
  const flag = agent.systemPromptMode === "append" ? "--append-system-prompt" : "--system-prompt";
  args.push(flag, `${agent.systemPrompt}${options.skillsBlock}`);

  return args;
}

/**
 * Give a run its id, its record and its place in the runs directory, and hand
 * back the whole lifecycle. The child does not run yet, so the record says
 * "queued" until start spawns it.
 *
 * The two questions of the state are not opposites. A killed run that still
 * waits for its child to close is neither live nor ended: the kill took its
 * status, and the close brings its end time.
 */
export function createRun(options: RunOptions): Run {
  // Eight hex characters. The value is the session id of the child, the id of
  // the record and the stem of the two files of the run, and it satisfies the
  // session id rules of pi, which ask for an alphanumeric character at both
  // ends.
  const id = randomBytes(4).toString("hex");
  mkdirSync(options.runsDir, { recursive: true });
  const dir = options.runsDir;
  const args = childArguments(options, id);

  const record: RunRecord = {
    id,
    agent: options.agent.name,
    model: options.model ?? null,
    dir,
    queuedAt: new Date().toISOString(),
    startedAt: undefined,
    endedAt: undefined,
    status: "queued",
  };

  /** A run with an end time is done. No later event changes it. */
  const ended = (): boolean => record.endedAt !== undefined;
  const live = (): boolean => record.status === "queued" || record.status === "running";

  /** What the child printed on stdout. In print mode that is its answer. */
  const output: string[] = [];
  /** What the child printed on stderr. */
  const errors: string[] = [];
  /** The reason of a kill of ours. It replaces the answer of the child. */
  let killedWhy: string | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  let timer: NodeJS.Timeout | undefined;

  // A failed spawn emits "error" and then "close", so both handlers run. The
  // record owns the outcome: the close below writes once, and a second call
  // finds an end time and leaves the record alone. The promise takes the first
  // message and drops every later one.
  let finish: (ok: boolean, failure: string) => void;
  const done = new Promise<RunOutcome>((resolve) => {
    finish = (ok, failure) => {
      clearTimeout(timer);

      if (!ended()) {
        record.endedAt = new Date().toISOString();
        // A killed run already has its status. Only a run that still says
        // "running" takes the answer of the exit code.
        if (record.status === "running") record.status = ok ? "completed" : "failed";
      }
      // The sidecar always lands, even when the child wrote nothing, so the
      // fleet reader finds one file per stream of one run.
      writeFileSync(join(dir, `${id}${STDERR_SUFFIX}`), errors.join(""));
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
    if (!live()) return;
    killedWhy = why;
    // The record carries the status now, and not only when the child is gone.
    // A pi session that shuts down does not wait for the child to close.
    // A queued run has no child, so nothing closes later, and it also takes
    // its end time here.
    record.status = status;
    if (record.startedAt === undefined) record.endedAt = new Date().toISOString();

    if (child === undefined) {
      // The run still waits for a slot. It has no child to kill, so it ends
      // here, and start does nothing when the slot opens.
      finish(false, why);
      return;
    }

    // SIGTERM first. The signal handler of the child ends its own work and
    // closes its session. SIGKILL runs no handler, so that work would be lost.
    const spawned = child;
    spawned.kill("SIGTERM");
    // The escalation replaces the timeout timer, which has no work left. A
    // child that ended before the timer fires takes no signal: node drops a
    // kill on a child it has reaped, so the signal never reaches a reused pid.
    // ponytail: one pid, not a process group. The child stays in the group of
    // pi. A child that ignores SIGTERM therefore dies alone, and its helpers
    // and its bash trees stay alive. Only a detached child covers that, and
    // this project does not want one.
    clearTimeout(timer);
    timer = setTimeout(() => spawned.kill("SIGKILL"), GRACE_MS).unref();
  };

  const start = (): void => {
    if (!live() || child !== undefined) return;

    record.startedAt = new Date().toISOString();
    record.status = "running";

    const spawned = spawn(piExecutable(options.env), args, {
      cwd: options.cwd,
      // The child marker tells the copy of this extension that it must
      // register nothing in that process.
      env: { ...options.env, ...CHILD_MARKER_ENV },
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
    get record() {
      return record;
    },
    dir,
    get status() {
      return record.status;
    },
    get live() {
      return live();
    },
    get started() {
      return record.startedAt !== undefined;
    },
    start,
    stop: (why) => end("stopped", why),
    done,
  };
}
