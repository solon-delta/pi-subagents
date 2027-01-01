# The child owns its session log

Each child writes its own pi session file into the runs directory of the
session, and this extension writes no log of its own. We decided this in
December 2026.

> Update, January 2027: ADR 0003 removed the nesting feature. The child now
> writes flat into `<session dir>/subagents/`, named by the run id, and the
> `run.json` record of this text no longer exists. The ownership rule stands.

Until version 1.2.0 the parent started the child in JSON mode, read the event
stream of the child line by line, and wrote every line to `transcript.jsonl` in
the run directory. pi saved a session for the child as well, so the same
conversation was on disk twice, and the pi copy landed in the session group of
the working directory, where `--continue` and the session picker offered it to
the user.

The launch now names the run directory with `--session-dir` and the run id with
`--session-id`, so the session of the child is the only copy and it lands next
to `run.json`. `src/transcript.ts` only reads that file.

## Considered options

- Keep the JSON stream and start the child with `--no-session`. One copy as
  well, but the extension then owns a decode path for an event stream, with its
  own schemas and its own type tie to pi, and the child keeps no session that a
  user can resume or export with the tools of pi.
- Keep both copies. The pi copy stays in the session group of the working
  directory, so the session picker of the user fills with the runs of every
  child.
- Read the session file with `buildSessionProjection` or `buildContextEntries`
  of pi. Both build what the model sees: they apply context edits and replace a
  compacted history with its summary. The fleet view shows a human what the
  child did, which is the raw history, so the reader keeps the entries of type
  `message` in file order and skips a `compaction` entry.

## Consequences

Two of them look like a bug in the code, and both are accepted.

- **An empty answer.** The answer of a run comes from stdout, and print mode of
  pi writes the text of the last message of the session when that message is an
  assistant message. A run whose last message is a tool call therefore answers
  nothing, where the old reader gave the last assistant text it had seen
  anywhere in the stream. The status column still says `completed` and the
  fleet view still shows the whole run. A second answer source is not worth the
  code.
- **A missing session file.** pi creates the session file only once the session
  holds a user or an assistant message, so a child that dies on its command line
  leaves none. The run keeps `stderr.log` for that case, and `readTranscript`
  shows its lines behind a marker row when no session file is there.

A third consequence is visible on every run that starts a child: pi warns on
stderr that no session of the given id exists yet, so the run directory holds a
`stderr.log` with that one line. The stderr of a child reaches the parent
conversation for a failed run alone, so the warning never reads as the answer of
a run. A failed run carries its stderr after its text, so a truncated answer
arrives with the note that names it.

Run directories of version 1.2.0 hold a `transcript.jsonl` that the new reader
ignores, so a user who resumes such a session sees an empty pane for those runs.
A fallback would keep the whole deleted decode path alive to serve runs that are
already finished.
