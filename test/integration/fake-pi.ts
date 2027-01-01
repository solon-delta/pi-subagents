#!/usr/bin/env node
// A fake pi executable. It records its arguments and its stdin, prints an
// answer as plain text, and exits with a chosen code. This is the single test
// seam. The SDK of pi cannot stand in for it. A test needs an exit code, a
// stdin, a signal and a child that hangs, and the SDK runs in this same
// process.
//
// The fake writes no session file. Only the real pi does that, so only the
// real-pi test asserts on one. A test of this file asserts on the result
// message of a run, which print mode carries on stdout.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";

// The run log of the concurrency test. Each child writes one line when it
// starts and one line when it ends, and it holds the slot in between.
const log = process.env.FAKE_PI_LOG;
if (log !== undefined) appendFileSync(log, "start\n");
await setTimeout(Number(process.env.FAKE_PI_HOLD_MS ?? "0"));

const argvOut = process.env.FAKE_PI_ARGV_OUT;
if (argvOut !== undefined) writeFileSync(argvOut, JSON.stringify(process.argv.slice(2)));

// The child marker test reads the environment of the child from here.
const envOut = process.env.FAKE_PI_ENV_OUT;
if (envOut !== undefined) writeFileSync(envOut, JSON.stringify(process.env));

const stdinOut = process.env.FAKE_PI_STDIN_OUT;
if (stdinOut !== undefined) writeFileSync(stdinOut, readFileSync(0, "utf8"));

// The answer of the child. Print mode of pi writes the text of the last
// assistant message, and nothing else, so this is one line of plain text. An
// empty answer prints nothing, as a run that ends on a tool call does.
const answer = process.env.FAKE_PI_ANSWER ?? "The task is done.";
if (answer !== "") process.stdout.write(`${answer}\n`);

// A child of the real pi warns on stderr for every new session id, so a run
// that worked has a stderr too. This stands in for such a line.
const warning = process.env.FAKE_PI_STDERR;
if (warning !== undefined) process.stderr.write(warning);

// The stop test. The file says "ready" once the handler is up, and it says
// which signal arrived after that.
const signalOut = process.env.FAKE_PI_SIGNAL_OUT;
// The escalation test keeps the same child alive after the signal. Only
// SIGKILL ends that one.
if (signalOut !== undefined) {
  const stubborn = process.env.FAKE_PI_IGNORE_SIGTERM !== undefined;
  process.on("SIGTERM", () => {
    writeFileSync(signalOut, "SIGTERM");
    if (!stubborn) process.exit(143);
  });
  writeFileSync(signalOut, "ready");
}

// The child that never finishes. The wait is a timer, because node exits at
// once when nothing holds the event loop.
if (process.env.FAKE_PI_HANG !== undefined) await setTimeout(600_000);

if (log !== undefined) appendFileSync(log, "end\n");

const code = Number(process.env.FAKE_PI_EXIT ?? "0");
if (code !== 0) process.stderr.write("the fake child failed\n");
process.exit(code);
