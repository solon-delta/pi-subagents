# Context

The terms this repository uses. Use the term as it stands here, in code, in a
comment, in a test name and in an issue.

## The model of a child

A child run starts on one model. Four terms name the values that decide it.

- **Agent file model** — the `model` key of an agent file. A full `provider/id`
  reference, a bare model id, or absent. A human writes it, so it can name a
  model that the provider settings of the session do not serve.
- **Active model** — the model that the session of the parent runs now. It comes
  from `ctx.model` as `provider/id`, and a launch reads it again every time,
  because the user can switch the model between two turns.
- **Available models** — every model with working auth, from
  `ctx.modelRegistry.getAvailable()`, each one as `provider/id`. A launch reads
  this list again too.
- **Effective model** — the model the child really runs. `effectiveModel` in
  `src/dispatch.ts` picks it from the three values above, and `run.json` records
  it. An agent file model that no available model matches gives the active model
  here, so a wrong reference never fails the start of a child.

## The session of a parent

- **Ephemeral session** — a pi session that keeps no session file. pi runs one
  when it starts with `--no-session`, and `getSessionDir()` gives the empty
  string there. `runsDir` in `index.ts` reports `undefined` for it, and the
  dispatcher refuses every launch of such a session, because a run has nowhere
  to keep its files.

## The files of a run

- **Run directory** — the directory of one run, named for the run id, under
  `<session dir>/subagents/<session id>/`. It holds every file of the run, and
  it is the session directory of the child as well, so a run of a grandchild
  lands under it.
- **Child session file** — the pi session file of the child, written by the
  child itself into its run directory. The launch names the directory with
  `--session-dir` and the run id with `--session-id`, so the name of the file is
  `<timestamp>_<run id>.jsonl`. `readTranscript` in `src/transcript.ts` reads it,
  and no code of this extension writes it. See
  [ADR 0002](docs/adr/0002-the-child-owns-its-session-log.md).
- **Run record** — `run.json` in the run directory, written by
  `src/run-record.ts`. It carries the agent, the model, the depth, the removed
  tools, the three timestamps and the status.
- **Stderr log** — `stderr.log` in the run directory, written when the child
  wrote to stderr. pi warns there about a session id that it has not seen, so
  most runs of a child hold this file. It is the whole evidence of a child that
  died before its first message, because pi writes no session file for such a
  run.
- **Transcript** — the task of a run and the rows that the fleet view shows for
  it. `readTranscript` builds it from the child session file, or from the stderr
  log when the run has no session file. It is a view of those files and no file
  of its own.

## The path of a tool

The live tool list of a session names a file for every tool. Three terms name
what a path can be.

- **Synthetic path** — a path that names no file. pi writes one for a tool that
  no extension file provides. `isSyntheticPath` in `src/nesting.ts` mirrors the
  predicate of pi: a path that starts with `builtin:` or with `<`.
- **Built-in tool** — a tool of pi itself, such as `read`. Its path is
  `builtin:read` in pi 1.11, and `<builtin:read>` in an older pi. Both
  spellings are synthetic, and a child needs no extension file for either,
  because the child is the same pi.
- **Extension file** — the file that a launch names to the child with
  `--extension`. Only a path that is not synthetic can be one.
