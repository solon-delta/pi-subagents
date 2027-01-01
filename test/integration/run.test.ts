import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { parseArgs } from "@earendil-works/pi-coding-agent";

import type { AgentDefinition } from "../../src/agent-file.ts";
import { childToolList, type ToolSource } from "../../src/child-tools.ts";
import { createRun, type Run, type RunOutcome } from "../../src/run.ts";

interface AgentLaunch {
  agent: AgentDefinition;
  model: string | undefined;
  tools: string[];
  skillsBlock: string;
}

/** The live tool list of a session that loaded this extension. */
const SESSION_TOOLS: ToolSource[] = [
  { name: "read", path: "<builtin:read>" },
  { name: "grep", path: "<builtin:grep>" },
  { name: "subagent", path: "builtin:subagent" },
  { name: "subagent_stop", path: "builtin:subagent_stop" },
];

/** A launch of one agent, with every tool of the file granted. */
function launch(agent: AgentDefinition): AgentLaunch {
  return {
    agent,
    // The dispatcher resolves the model against the session. These tests drive
    // the run alone, so the agent file value reaches the child as it stands.
    model: agent.model,
    tools: agent.tools,
    skillsBlock: "",
  };
}

/** Start a run and wait for its end. */
function runStarted(run: Run): Promise<RunOutcome> {
  run.start();
  return run.done;
}

const fakePi = fileURLToPath(new URL("./fake-pi.ts", import.meta.url));

/**
 * The command line of the child, checked against the parser of pi. pi keeps an
 * unknown flag for an extension instead of failing, so a flag that pi dropped
 * shows up in `unknownFlags`. The parser reads the line and stops, so it says
 * nothing about a tool name.
 */
function acceptedArgv(runsDir: string): string[] {
  const argv: string[] = JSON.parse(readFileSync(join(runsDir, "argv.json"), "utf8"));

  const parsed = parseArgs(argv);
  assert.deepEqual([...parsed.unknownFlags], [], "pi knows every flag of the child");
  assert.deepEqual(parsed.diagnostics, [], "pi accepts every flag value of the child");
  // The task goes in on stdin. A positional argument would make pi read a file.
  assert.deepEqual(parsed.messages, []);
  assert.deepEqual(parsed.fileArgs, []);

  return argv;
}

const agent: AgentDefinition = {
  name: "reviewer",
  description: "Reviews a diff",
  tools: ["read", "grep"],
  skills: [],
  model: "anthropic/claude-sonnet-5",
  systemPromptMode: "replace",
  systemPrompt: "You review code.",
  file: "/agents/reviewer.md",
};

function environment(runsDir: string, exit: string): NodeJS.ProcessEnv {
  chmodSync(fakePi, 0o755);
  return {
    ...process.env,
    PI_SUBAGENTS_PI_BIN: fakePi,
    FAKE_PI_ARGV_OUT: join(runsDir, "argv.json"),
    FAKE_PI_STDIN_OUT: join(runsDir, "stdin.txt"),
    FAKE_PI_EXIT: exit,
  };
}

test("a run drives the fake child and reports its answer", async () => {
  const runsDir = mkdtempSync(join(tmpdir(), "runs-"));

  const run = createRun({
    ...launch(agent),
    task: "Review the diff",
    cwd: runsDir,
    runsDir,
    env: environment(runsDir, "0"),
    timeoutMs: 0,
  });

  assert.match(run.id, /^[0-9a-f]{8}$/);
  const outcome = await runStarted(run);

  const argv = acceptedArgv(runsDir);
  assert.deepEqual(argv, [
    "--print",
    "--no-skills",
    "--session-dir",
    runsDir,
    "--session-id",
    run.id,
    "--tools",
    "read,grep",
    "--model",
    "anthropic/claude-sonnet-5",
    "--system-prompt",
    "You review code.",
  ]);
  assert.equal(readFileSync(join(runsDir, "stdin.txt"), "utf8"), "Review the diff");

  // The sidecar always lands, even when the child wrote no stderr, and no
  // record file is written anywhere. The child of this test writes no session
  // file, so the run leaves exactly one file of its own.
  assert.equal(readFileSync(join(runsDir, `${run.id}.stderr.log`), "utf8"), "");
  assert.ok(!readdirSync(runsDir).includes("run.json"));

  assert.equal(outcome.record.status, "completed");
  assert.equal(outcome.record.agent, "reviewer");
  assert.equal(outcome.record.model, "anthropic/claude-sonnet-5");
  assert.ok(outcome.record.startedAt !== undefined);
  assert.ok(outcome.record.endedAt !== undefined);

  assert.match(outcome.message, /reviewer/);
  assert.match(outcome.message, new RegExp(run.id));
  assert.match(outcome.message, /The task is done\./);
});

test("the child carries the extension child marker", async () => {
  const runsDir = mkdtempSync(join(tmpdir(), "runs-"));
  const envOut = join(runsDir, "env.json");

  const run = createRun({
    ...launch({ ...agent, model: undefined }),
    task: "task",
    cwd: runsDir,
    runsDir,
    env: { ...environment(runsDir, "0"), FAKE_PI_ENV_OUT: envOut },
    timeoutMs: 0,
  });
  await runStarted(run);

  const childEnv: Record<string, string> = JSON.parse(readFileSync(envOut, "utf8"));
  assert.equal(childEnv.PI_SUBAGENTS_CHILD, "1");
});

test("a task that starts with @ reaches the child unchanged", async () => {
  const runsDir = mkdtempSync(join(tmpdir(), "runs-"));

  const run = createRun({
    ...launch({ ...agent, tools: ["read"] }),
    task: "@types migration",
    cwd: runsDir,
    runsDir,
    env: environment(runsDir, "0"),
    timeoutMs: 0,
  });
  await runStarted(run);

  assert.equal(readFileSync(join(runsDir, "stdin.txt"), "utf8"), "@types migration");
  const argv = acceptedArgv(runsDir);
  assert.ok(!argv.some((arg) => arg.includes("@types")));
});

test("an append agent without tools gets the append flag and --no-tools", async () => {
  const runsDir = mkdtempSync(join(tmpdir(), "runs-"));

  const run = createRun({
    ...launch({
      ...agent,
      tools: [],
      model: undefined,
      systemPromptMode: "append",
      systemPrompt: "",
    }),
    task: "task",
    cwd: runsDir,
    runsDir,
    env: environment(runsDir, "0"),
    timeoutMs: 0,
  });
  await runStarted(run);

  const argv = acceptedArgv(runsDir);
  assert.deepEqual(argv, [
    "--print",
    "--no-skills",
    "--session-dir",
    runsDir,
    "--session-id",
    run.id,
    "--no-tools",
    "--append-system-prompt",
    "",
  ]);
});

test("the command line is the second gate against a subagent tool", async () => {
  const runsDir = mkdtempSync(join(tmpdir(), "runs-"));

  const run = createRun({
    // The grant of src/child-tools.ts refuses these names already. The run
    // module is the second gate, so this list names what a slip there would
    // hand over.
    ...launch({ ...agent, tools: ["read"], model: undefined }),
    tools: ["read", "subagent", "subagent_stop"],
    task: "Read the file",
    cwd: runsDir,
    runsDir,
    env: environment(runsDir, "0"),
    timeoutMs: 0,
  });
  await runStarted(run);

  const argv = acceptedArgv(runsDir);
  assert.equal(argv[argv.indexOf("--tools") + 1], "read");
  assert.ok(!argv.includes("--extension"), "no extension file travels to the child");
});

test("the child grant refuses an agent file that names a subagent tool", () => {
  assert.throws(
    () => childToolList({ ...agent, tools: ["read", "subagent"] }, SESSION_TOOLS),
    /reviewer.*subagent/s,
  );
});

test("the skill block goes to the child after the body of the agent file", async () => {
  const runsDir = mkdtempSync(join(tmpdir(), "runs-"));

  const run = createRun({
    ...launch({ ...agent, model: undefined }),
    skillsBlock: "\n\n<available_skills>review</available_skills>",
    task: "Review the diff",
    cwd: runsDir,
    runsDir,
    env: environment(runsDir, "0"),
    timeoutMs: 0,
  });
  await runStarted(run);

  const argv = acceptedArgv(runsDir);
  assert.ok(argv.includes("--no-skills"));
  assert.equal(
    argv[argv.indexOf("--system-prompt") + 1],
    "You review code.\n\n<available_skills>review</available_skills>",
  );
});

test("a run that printed no answer carries no text and keeps its stderr apart", async () => {
  const runsDir = mkdtempSync(join(tmpdir(), "runs-"));

  const run = createRun({
    ...launch({ ...agent, model: undefined }),
    task: "Review the diff",
    cwd: runsDir,
    runsDir,
    env: {
      ...environment(runsDir, "0"),
      // A run that ends on a tool call prints nothing in print mode.
      FAKE_PI_ANSWER: "",
      FAKE_PI_STDERR: "Warning: no session of that id yet\n",
    },
    timeoutMs: 0,
  });
  const outcome = await runStarted(run);

  assert.equal(outcome.record.status, "completed");
  assert.equal(outcome.message, `Subagent "reviewer" (run ${run.id}) completed.`);
  assert.equal(
    readFileSync(join(runsDir, `${run.id}.stderr.log`), "utf8"),
    "Warning: no session of that id yet\n",
  );
});

test("a non-zero exit fails the run and keeps the stderr of the child", async () => {
  const runsDir = mkdtempSync(join(tmpdir(), "runs-"));

  const run = createRun({
    ...launch({ ...agent, model: undefined }),
    task: "Review the diff",
    cwd: runsDir,
    runsDir,
    env: environment(runsDir, "3"),
    timeoutMs: 0,
  });
  const outcome = await runStarted(run);

  assert.equal(outcome.record.status, "failed");
  assert.match(outcome.message, /failed/);
  // The child printed an answer and then failed. A truncated answer of the real
  // pi arrives that way, with its note on stderr, so the message keeps both.
  assert.match(outcome.message, /The task is done\./);
  assert.match(outcome.message, /the fake child failed/);
  assert.equal(
    readFileSync(join(runsDir, `${run.id}.stderr.log`), "utf8"),
    "the fake child failed\n",
    "the stderr of the child was dropped",
  );
  assert.equal(outcome.record.status, "failed");
});

test("a missing executable fails the run", async () => {
  const runsDir = mkdtempSync(join(tmpdir(), "runs-"));

  const run = createRun({
    ...launch(agent),
    task: "task",
    cwd: runsDir,
    runsDir,
    env: { ...process.env, PI_SUBAGENTS_PI_BIN: join(runsDir, "no-such-pi") },
    timeoutMs: 0,
  });
  const outcome = await runStarted(run);

  assert.equal(outcome.record.status, "failed");
  assert.match(outcome.message, /did not start/);

  // The failed spawn emits "error" and then "close", so both handlers reach the
  // finish function. Only the first one may finish the run. The close call
  // finds the end time and leaves the record alone.
  const delivered = { ...outcome.record };
  await setTimeout(50);

  assert.deepEqual(outcome.record, delivered, "the run was finished twice");
});

test("a stopped child gets SIGTERM, so it can end its own work", async () => {
  const runsDir = mkdtempSync(join(tmpdir(), "runs-"));
  const signalFile = join(runsDir, "signal.txt");

  const run = createRun({
    ...launch(agent),
    task: "task",
    cwd: runsDir,
    runsDir,
    env: {
      ...environment(runsDir, "0"),
      FAKE_PI_HANG: "1",
      FAKE_PI_SIGNAL_OUT: signalFile,
    },
    timeoutMs: 0,
  });
  run.start();

  // The stop must come after the child has its handler, or the default action
  // of SIGTERM would end the child and the test would prove nothing.
  while (!existsSync(signalFile)) await setTimeout(10);
  run.stop("The run was stopped before it finished.");
  const outcome = await run.done;

  assert.equal(outcome.record.status, "stopped");
  assert.equal(readFileSync(signalFile, "utf8"), "SIGTERM");
});

test("a child that ignores SIGTERM takes SIGKILL after the grace time", async () => {
  const runsDir = mkdtempSync(join(tmpdir(), "runs-"));
  const signalFile = join(runsDir, "signal.txt");

  const run = createRun({
    ...launch(agent),
    task: "task",
    cwd: runsDir,
    runsDir,
    env: {
      ...environment(runsDir, "0"),
      FAKE_PI_HANG: "1",
      FAKE_PI_SIGNAL_OUT: signalFile,
      FAKE_PI_IGNORE_SIGTERM: "1",
    },
    // The run has a limit too, so the escalation must replace that timer.
    timeoutMs: 600_000,
  });
  run.start();

  while (!existsSync(signalFile)) await setTimeout(10);
  const started = Date.now();
  run.stop("The run was stopped before it finished.");
  // The child hangs for ten minutes and answers no signal, so only the SIGKILL
  // of the escalation lets this promise resolve.
  const outcome = await run.done;

  assert.equal(readFileSync(signalFile, "utf8"), "SIGTERM");
  assert.ok(Date.now() - started >= 2_500, "the child got its grace time");
  assert.equal(outcome.record.status, "stopped");
});

test("a run that is stopped before it starts ends without a child", async () => {
  const runsDir = mkdtempSync(join(tmpdir(), "runs-"));

  const run = createRun({
    ...launch(agent),
    task: "task",
    cwd: runsDir,
    runsDir,
    env: environment(runsDir, "0"),
    timeoutMs: 0,
  });

  assert.equal(run.status, "queued");
  run.stop("The run was stopped before it finished.");
  assert.equal(run.status, "stopped");

  // A later start does nothing, so the child never writes its argv file.
  run.start();
  const outcome = await run.done;

  assert.equal(outcome.record.status, "stopped");
  assert.equal(outcome.record.startedAt, undefined);
  assert.match(outcome.message, /stopped before it finished/);
  assert.ok(!existsSync(join(runsDir, "argv.json")), "no child ran");
});
