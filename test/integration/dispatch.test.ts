import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";

import { createDispatcher, type Host } from "../../src/dispatch.ts";
import type { ToolSource } from "../../src/nesting.ts";
import type { RunRecord } from "../../src/run.ts";

const fakePi = fileURLToPath(new URL("./fake-pi.ts", import.meta.url));
/** The extension file of this package, which backs the two subagent tools. */
const self = fileURLToPath(new URL("../../index.ts", import.meta.url));

/** The live tool list of a session that loaded this extension. */
const SESSION_TOOLS: ToolSource[] = [
  { name: "read", path: "<builtin:read>" },
  { name: "grep", path: "<builtin:grep>" },
  { name: "find", path: "<builtin:find>" },
  { name: "ls", path: "<builtin:ls>" },
  { name: "bash", path: "<builtin:bash>" },
  { name: "subagent", path: self },
  { name: "subagent_stop", path: self },
];

/** The model the fake session runs, and every model it could run. */
const ACTIVE_MODEL = "anthropic/claude-sonnet-5";
const AVAILABLE_MODELS = [ACTIVE_MODEL, "openai/gpt-5"];

interface Notice {
  message: string;
  level: string;
}

interface Fake {
  host: Host;
  /** What the host was told, in arrival order. */
  notices: Notice[];
  results: RunRecord[];
  /** The result text of each finished run, in the same order as `results`. */
  messages: string[];
  /** Every status line the host was given, in arrival order. */
  statusLines: (string | undefined)[];
  /** The current runs directory. A test moves it to model a later tool call. */
  runsDir: string;
  /** True models an ephemeral session, which reports no runs directory. */
  ephemeral: boolean;
  cwd: string;
  /** The live tool list of the fake session. A test narrows it. */
  tools: ToolSource[];
  /** The active model of the fake session. A test switches it. */
  activeModel: string | undefined;
}

/**
 * A host that a test drives by hand. The child is the fake pi script. The extra
 * environment models the values that a parent subagent passes down.
 */
function fakeHost(userSettings: string, extraEnv: NodeJS.ProcessEnv = {}): Fake {
  chmodSync(fakePi, 0o755);
  const agentDir = mkdtempSync(join(tmpdir(), "dispatch-agent-"));
  writeFileSync(join(agentDir, "pi-subagents.json"), userSettings);

  const notices: Notice[] = [];
  const results: RunRecord[] = [];
  const messages: string[] = [];
  const statusLines: (string | undefined)[] = [];
  let runsDir = mkdtempSync(join(tmpdir(), "dispatch-runs-"));
  let cwd = mkdtempSync(join(tmpdir(), "dispatch-cwd-"));
  let tools = SESSION_TOOLS;
  let activeModel: string | undefined = ACTIVE_MODEL;
  let ephemeral = false;

  const host: Host = {
    cwd: () => cwd,
    home: join(tmpdir(), "dispatch-no-home"),
    agentDir,
    projectTrusted: true,
    runsDir: () => (ephemeral ? undefined : runsDir),
    tools: () => tools,
    activeModel: () => activeModel,
    availableModels: () => AVAILABLE_MODELS,
    env: { ...process.env, PI_SUBAGENTS_PI_BIN: fakePi, ...extraEnv },
    notify: (message, level) => notices.push({ message, level }),
    sendResult: (message, record) => {
      results.push(record);
      messages.push(message);
    },
    showStatus: (line) => statusLines.push(line),
  };

  return {
    host,
    notices,
    results,
    messages,
    statusLines,
    get runsDir() {
      return runsDir;
    },
    set runsDir(next: string) {
      runsDir = next;
    },
    get ephemeral() {
      return ephemeral;
    },
    set ephemeral(next: boolean) {
      ephemeral = next;
    },
    get cwd() {
      return cwd;
    },
    set cwd(next: string) {
      cwd = next;
    },
    get tools() {
      return tools;
    },
    set tools(next: ToolSource[]) {
      tools = next;
    },
    get activeModel() {
      return activeModel;
    },
    set activeModel(next: string | undefined) {
      activeModel = next;
    },
  };
}

test("a dispatched run starts at once and keeps its files under the runs directory", () => {
  const fake = fakeHost("{}");

  const launch = createDispatcher(fake.host).dispatch("explorer", "Find the entry point");

  assert.equal(launch.status, "running");
  assert.equal(
    launch.text,
    `Started subagent "explorer" as run ${launch.id}. Do not poll for the result.`,
  );
  assert.equal(launch.dir, join(fake.runsDir, launch.id));
  assert.ok(existsSync(join(launch.dir, "transcript.jsonl")));
  assert.ok(existsSync(join(launch.dir, "run.json")));
});

test("a run above the limit is queued and says so", () => {
  const fake = fakeHost('{"maxConcurrency": 1}');
  const dispatcher = createDispatcher(fake.host);

  dispatcher.dispatch("explorer", "Find the entry point");
  const second = dispatcher.dispatch("explorer", "Find the tests");

  assert.equal(second.status, "queued");
  assert.equal(
    second.text,
    `Queued subagent "explorer" as run ${second.id}. It starts when a slot is free. Do not poll for the result.`,
  );
});

test("the finished run reaches the host as a result", async () => {
  const fake = fakeHost("{}");

  const launch = createDispatcher(fake.host).dispatch("explorer", "Find the entry point");
  while (fake.results.length === 0) await setTimeout(20);

  assert.equal(fake.results[0].id, launch.id);
  assert.equal(fake.results[0].status, "completed");
});

test("the status line follows the run from its start to its end", async () => {
  const fake = fakeHost("{}");

  createDispatcher(fake.host).dispatch("explorer", "Find the entry point");
  assert.equal(fake.statusLines.at(-1), "subagents: 1 working, 0 done");

  while (fake.results.length === 0) await setTimeout(20);

  // The end of the run takes the line away, so the last text is undefined.
  assert.ok(fake.statusLines.length > 1);
  assert.equal(fake.statusLines.at(-1), undefined);
});

test("an unusable settings file warns once and the run still starts", () => {
  const fake = fakeHost("not json");
  const dispatcher = createDispatcher(fake.host);

  dispatcher.dispatch("explorer", "Find the entry point");
  const launch = dispatcher.dispatch("explorer", "Find the tests");

  assert.equal(fake.notices.length, 1, "the settings are read once");
  assert.equal(fake.notices[0].level, "warning");
  assert.match(fake.notices[0].message, /pi-subagents\.json/);
  assert.equal(launch.status, "running");
});

test("a later launch reads the runs directory and the working directory again", () => {
  const fake = fakeHost("{}");
  const dispatcher = createDispatcher(fake.host);

  dispatcher.dispatch("explorer", "Find the entry point");

  // The host moves, as it does when a second tool call brings a new context.
  fake.runsDir = mkdtempSync(join(tmpdir(), "dispatch-runs-moved-"));
  fake.cwd = mkdtempSync(join(tmpdir(), "dispatch-cwd-moved-"));
  const second = dispatcher.dispatch("explorer", "Find the tests");

  assert.equal(second.dir, join(fake.runsDir, second.id));
  assert.ok(existsSync(join(second.dir, "run.json")));
});

test("an unknown agent name fails the dispatch", () => {
  const fake = fakeHost("{}");

  assert.throws(
    () => createDispatcher(fake.host).dispatch("typo", "Find the entry point"),
    /Unknown agent "typo"/,
  );
});

test("a launch at the depth limit is refused and no run directory is written", () => {
  const fake = fakeHost("{}", { PI_SUBAGENTS_DEPTH: "3", PI_SUBAGENTS_MAX_DEPTH: "3" });

  assert.throws(
    () => createDispatcher(fake.host).dispatch("explorer", "Find the entry point"),
    (error: Error) => {
      assert.match(error.message, /depth 3/);
      assert.match(error.message, /limit of 3/);
      return true;
    },
  );
  assert.deepEqual(readdirSync(fake.runsDir), []);
});

test("a launch in an ephemeral session is refused and writes nothing", () => {
  const fake = fakeHost("{}");
  fake.ephemeral = true;

  assert.throws(
    () => createDispatcher(fake.host).dispatch("explorer", "Find the entry point"),
    /ephemeral/,
  );
  // The relative path that the bug built landed here, in the project of the
  // user, so this is the assertion that the refusal has to keep true.
  assert.ok(!existsSync(join(fake.cwd, "subagents")), "the refused launch took disk");
});

test("an ephemeral session gets one sentence and no block", () => {
  const fake = fakeHost("{}");
  fake.ephemeral = true;

  const block = createDispatcher(fake.host).promptBlock();

  assert.match(block, /ephemeral/);
  assert.ok(!block.includes("<available_agents>"), block);
});

test("the child of a run inherits the depth and the limit", async () => {
  const envOut = join(mkdtempSync(join(tmpdir(), "dispatch-env-")), "env.json");
  const fake = fakeHost("{}", {
    PI_SUBAGENTS_DEPTH: "1",
    PI_SUBAGENTS_MAX_DEPTH: "2",
    FAKE_PI_ENV_OUT: envOut,
  });

  createDispatcher(fake.host).dispatch("explorer", "Find the entry point");
  while (fake.results.length === 0) await setTimeout(20);

  const childEnv: Record<string, string> = JSON.parse(readFileSync(envOut, "utf8"));
  assert.equal(childEnv.PI_SUBAGENTS_DEPTH, "2");
  assert.equal(childEnv.PI_SUBAGENTS_MAX_DEPTH, "2");
});

test("a narrow tool list narrows the launch, records the removal and does not fail", async () => {
  const fake = fakeHost("{}", { PI_SUBAGENTS_DEPTH: "1" });
  fake.tools = [
    { name: "read", path: "<builtin:read>" },
    { name: "ls", path: "<builtin:ls>" },
  ];

  const launch = createDispatcher(fake.host).dispatch("explorer", "Find the entry point");
  while (fake.results.length === 0) await setTimeout(20);

  assert.equal(launch.status, "running");
  assert.match(launch.text, /may not grant grep, find/);
  const record = JSON.parse(readFileSync(join(launch.dir, "run.json"), "utf8"));
  assert.deepEqual(record.removedTools, ["grep", "find"]);
  assert.equal(record.depth, 2);
});

test("an agent file without a model key runs the active model", () => {
  const fake = fakeHost("{}");

  const launch = createDispatcher(fake.host).dispatch("explorer", "Find the entry point");

  assert.equal(JSON.parse(readFileSync(join(launch.dir, "run.json"), "utf8")).model, ACTIVE_MODEL);
});

test("a later launch reads the active model again", () => {
  const fake = fakeHost("{}");
  const dispatcher = createDispatcher(fake.host);

  dispatcher.dispatch("explorer", "Find the entry point");
  // The user switched the model between the two turns.
  fake.activeModel = "openai/gpt-5";
  const second = dispatcher.dispatch("explorer", "Find the tests");

  assert.equal(
    JSON.parse(readFileSync(join(second.dir, "run.json"), "utf8")).model,
    "openai/gpt-5",
  );
});

test("an unavailable agent file model falls back and the tool result names both", () => {
  const fake = fakeHost("{}");
  writeProjectAgent(fake.cwd, "picky", "description: d\ntools: [read]\nmodel: openai/gpt-4");

  const launch = createDispatcher(fake.host).dispatch("picky", "Find the entry point");

  assert.match(launch.text, /openai\/gpt-4/);
  assert.match(launch.text, new RegExp(ACTIVE_MODEL.replace("/", "\\/")));
  assert.equal(JSON.parse(readFileSync(join(launch.dir, "run.json"), "utf8")).model, ACTIVE_MODEL);
});

/** A project skill of that name, under the project skill root of `cwd`. */
function writeProjectSkill(cwd: string, name: string): string {
  const dir = join(cwd, CONFIG_DIR_NAME, "skills", name);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "SKILL.md");
  writeFileSync(file, `---\nname: ${name}\ndescription: The ${name} skill.\n---\nHow to review.\n`);
  return file;
}

/** An agent file of the project, written before the dispatcher reads the roots. */
function writeProjectAgent(cwd: string, name: string, frontmatter: string): void {
  const dir = join(cwd, CONFIG_DIR_NAME, "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.md`), `---\n${frontmatter}\n---\nYou review code.\n`);
}

test("the child receives the skill block, the read tool and no host skills", async () => {
  const argvOut = join(mkdtempSync(join(tmpdir(), "dispatch-argv-")), "argv.json");
  const fake = fakeHost("{}", { FAKE_PI_ARGV_OUT: argvOut });
  const skill = writeProjectSkill(fake.cwd, "review");
  // The agent file names no read tool. The skill forces it into the list.
  writeProjectAgent(fake.cwd, "reviewer", "tools: [grep]\nskills: [review]");

  createDispatcher(fake.host).dispatch("reviewer", "Review the diff");
  while (fake.results.length === 0) await setTimeout(20);

  const argv: string[] = JSON.parse(readFileSync(argvOut, "utf8"));
  assert.ok(argv.includes("--no-skills"));
  assert.equal(argv[argv.indexOf("--tools") + 1], "grep,read");
  const prompt = argv[argv.indexOf("--system-prompt") + 1];
  assert.ok(prompt.startsWith("You review code."));
  assert.ok(prompt.includes("<name>review</name>"));
  assert.ok(prompt.includes(`<location>${skill}</location>`));
});

test("a skill name that no root carries fails the launch and leaves no run", () => {
  const fake = fakeHost("{}");
  writeProjectAgent(fake.cwd, "reviewer", "tools: [read]\nskills: [typo]");
  const dispatcher = createDispatcher(fake.host);

  assert.throws(() => dispatcher.dispatch("reviewer", "Review the diff"), /typo.*reviewer/s);
  assert.deepEqual(readdirSync(fake.runsDir), []);
});

test("a launch without the read tool is refused and leaves no run", () => {
  const fake = fakeHost("{}", { PI_SUBAGENTS_DEPTH: "1" });
  fake.tools = [{ name: "grep", path: "<builtin:grep>" }];
  writeProjectSkill(fake.cwd, "review");
  writeProjectAgent(fake.cwd, "reviewer", "tools: [grep]\nskills: [review]");
  const dispatcher = createDispatcher(fake.host);

  assert.throws(() => dispatcher.dispatch("reviewer", "Review the diff"), /reviewer.*read/s);
  assert.deepEqual(readdirSync(fake.runsDir), []);
});

test("a tool of another extension reaches the child with its extension file", async () => {
  const argvOut = join(mkdtempSync(join(tmpdir(), "dispatch-argv-")), "argv.json");
  const fake = fakeHost("{}", { FAKE_PI_ARGV_OUT: argvOut });
  const webFile = join(tmpdir(), "dispatch-web-extension.ts");
  fake.tools = [...SESSION_TOOLS, { name: "web_search", path: webFile }];
  writeProjectAgent(fake.cwd, "searcher", "tools: [read, web_search]");

  createDispatcher(fake.host).dispatch("searcher", "Find the release notes");
  while (fake.results.length === 0) await setTimeout(20);

  const argv: string[] = JSON.parse(readFileSync(argvOut, "utf8"));
  assert.equal(argv[argv.indexOf("--tools") + 1], "read,web_search");
  assert.equal(argv[argv.indexOf("--extension") + 1], webFile);
});

test("a tool name that no tool of the session carries fails the launch and leaves no run", () => {
  const fake = fakeHost("{}");
  writeProjectAgent(fake.cwd, "searcher", "tools: [read, webserch]");
  const dispatcher = createDispatcher(fake.host);

  assert.throws(() => dispatcher.dispatch("searcher", "Find the release notes"), /webserch/);
  assert.deepEqual(readdirSync(fake.runsDir), []);
});

test("the prompt block names each agent with the tools that this session leaves", () => {
  const fake = fakeHost("{}", { PI_SUBAGENTS_DEPTH: "1" });
  writeProjectSkill(fake.cwd, "review");
  // The agent names no read tool. The skill adds it, and the block shows it.
  writeProjectAgent(
    fake.cwd,
    "reviewer",
    "description: Reviews a diff.\ntools: [grep, bash]\nskills: [review]",
  );
  // This process may not grant bash, so the block leaves that name out.
  fake.tools = [
    { name: "read", path: "<builtin:read>" },
    { name: "grep", path: "<builtin:grep>" },
    { name: "find", path: "<builtin:find>" },
    { name: "ls", path: "<builtin:ls>" },
  ];

  const block = createDispatcher(fake.host).promptBlock();

  assert.match(block, /<available_agents>[\s\S]*<\/available_agents>/);
  assert.ok(
    block.includes(
      [
        "  <agent>",
        "    <name>reviewer</name>",
        "    <description>Reviews a diff.</description>",
        "    <tools>grep, read</tools>",
        "    <skills>review</skills>",
        "  </agent>",
      ].join("\n"),
    ),
    block,
  );
  // The bundled agent has no skills, so it carries no skills element.
  assert.ok(block.includes("    <name>explorer</name>"));
  assert.ok(block.includes("    <tools>read, grep, find, ls</tools>"));
  assert.equal(block.match(/<skills>/g)?.length, 1);
});

test("an unusable agent file and a refused agent stay out of the prompt block", () => {
  const fake = fakeHost("{}");
  writeProjectAgent(fake.cwd, "broken", "no colon here");
  writeProjectAgent(fake.cwd, "searcher", "tools: [read, webserch]");

  const block = createDispatcher(fake.host).promptBlock();

  assert.ok(!block.includes("broken"), block);
  assert.ok(!block.includes("searcher"), block);
  assert.ok(block.includes("<name>explorer</name>"));
});

test("a process at its depth limit gets one sentence and no block", () => {
  const fake = fakeHost("{}", { PI_SUBAGENTS_DEPTH: "3", PI_SUBAGENTS_MAX_DEPTH: "3" });

  const block = createDispatcher(fake.host).promptBlock();

  assert.match(block, /depth 3/);
  assert.match(block, /limit of 3/);
  assert.ok(!block.includes("<available_agents>"), block);
});

/** The status in the record file of a run, which the child never writes. */
function fileStatus(dir: string): string {
  return JSON.parse(readFileSync(join(dir, "run.json"), "utf8")).status;
}

/**
 * A host whose children never exit. The caller stops every run it starts, or
 * the child holds the test process open.
 */
function hangingHost(userSettings: string): Fake {
  process.env.FAKE_PI_HANG = "1";
  try {
    return fakeHost(userSettings);
  } finally {
    delete process.env.FAKE_PI_HANG;
  }
}

test("a stopped run gets the stopped status and keeps its transcript", async () => {
  const fake = hangingHost("{}");
  const dispatcher = createDispatcher(fake.host);

  const launch = dispatcher.dispatch("explorer", "Find the entry point");
  // The child prints its events and then hangs. Stop it once it has written.
  const transcript = join(launch.dir, "transcript.jsonl");
  while (readFileSync(transcript, "utf8") === "") await setTimeout(20);

  assert.equal(dispatcher.stop(launch.id), `Stopped subagent run ${launch.id}.`);
  while (fake.results.length === 0) await setTimeout(20);

  assert.equal(fake.results[0].id, launch.id);
  assert.equal(fake.results[0].status, "stopped");
  assert.equal(fileStatus(launch.dir), "stopped");
  assert.match(fake.messages[0], /stopped before it finished/);
  assert.ok(readFileSync(transcript, "utf8").length > 0, "the transcript was dropped");
});

test("a run that passes the time limit is killed and fails", async () => {
  // 0.005 minutes is 300 milliseconds.
  const fake = hangingHost('{"timeoutMinutes": 0.005}');

  const launch = createDispatcher(fake.host).dispatch("explorer", "Find the entry point");
  while (fake.results.length === 0) await setTimeout(20);

  assert.equal(fake.results[0].status, "failed");
  assert.equal(fileStatus(launch.dir), "failed");
  assert.match(fake.messages[0], /passed its limit of .* and was killed/);
});

test("stopping an unknown run changes nothing", () => {
  const fake = fakeHost("{}");

  const message = createDispatcher(fake.host).stop("deadbeef");

  assert.match(message, /No subagent run "deadbeef"/);
  assert.equal(fake.results.length, 0);
});

test("stopping a finished run changes nothing", async () => {
  const fake = fakeHost("{}");
  const dispatcher = createDispatcher(fake.host);

  const launch = dispatcher.dispatch("explorer", "Find the entry point");
  while (fake.results.length === 0) await setTimeout(20);

  assert.equal(
    dispatcher.stop(launch.id),
    `Subagent run ${launch.id} already completed. Nothing changed.`,
  );
  assert.equal(fake.results.length, 1, "the finished run was reported twice");
  assert.equal(fileStatus(launch.dir), "completed");
});

test("a queued run is stopped before it starts a child", async () => {
  const fake = hangingHost('{"maxConcurrency": 1}');
  const dispatcher = createDispatcher(fake.host);

  const first = dispatcher.dispatch("explorer", "Find the entry point");
  const second = dispatcher.dispatch("explorer", "Find the tests");

  assert.equal(dispatcher.stop(second.id), `Stopped queued subagent run ${second.id}.`);
  while (fake.results.length === 0) await setTimeout(20);

  assert.equal(fake.results[0].id, second.id);
  assert.equal(fake.results[0].status, "stopped");

  // The first child still hangs, and it holds the only slot. Stopping it frees
  // the slot, and the stopped run must not start a child now.
  dispatcher.stop(first.id);
  while (fake.results.length < 2) await setTimeout(20);
  assert.equal(fake.results.length, 2);
});

test("the session shutdown stops the running child and the queued run", async () => {
  const fake = hangingHost('{"maxConcurrency": 1}');
  const dispatcher = createDispatcher(fake.host);

  const first = dispatcher.dispatch("explorer", "Find the entry point");
  const second = dispatcher.dispatch("explorer", "Find the tests");
  dispatcher.stopAll();
  while (fake.results.length < 2) await setTimeout(20);

  assert.deepEqual(
    fake.results.map((record) => record.status),
    ["stopped", "stopped"],
  );
  assert.match(fake.messages[0], /end of the pi session/);
  assert.equal(fileStatus(first.dir), "stopped");
  assert.equal(fileStatus(second.dir), "stopped");
});
