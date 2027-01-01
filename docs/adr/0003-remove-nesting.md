# Nesting goes away

Only the top-level pi session can start subagents. A subagent, and any pi
process this extension launches, can never hold the subagent tools. We decided
this in January 2027 and removed the feature.

Version 1.3.0 let an agent name `subagent` in its tools and split its own task.
The tree of processes needed bookkeeping: two environment variables carried a
depth and a limit, the settings and the agent files carried depth keys, and
`run.json` carried the depth of every run. A grandchild run directory landed
under its parent's, so a session could spread over many nested directories.

No user of this extension asked a subagent to start a subagent. The depth guards
protected against a loop that the tool lists made unlikely, and the process
bookkeeping cost more than the feature paid. Removal also removes a class of
bugs: a child that auto-discovers the extension gets no tools at all, whatever
its tool list says.

## What the removal took

- `src/nesting.ts` became `src/child-tools.ts`. It keeps the tool rules: the
  live list is the ceiling, a built-in tool travels alone, and a synthetic
  non-built-in path fails the launch. It adds one rule: an agent file that
  names `subagent` or `subagent_stop` fails the launch with an error that names
  the agent and the tool. Discovery does not validate this. The launch is the
  single reporting point.
- The child tool allowlist never contains a subagent tool, whatever the agent
  file names. `childToolList` refuses the names, and the argument builder of
  `src/run.ts` drops them again as a second gate.
- Every child is spawned with `PI_SUBAGENTS_CHILD=1`. `index.ts` registers
  tools, commands, the prompt block and the status widget only when that
  variable is absent, so a discovered copy of the extension in a child is inert.
- The depth controls are gone: `PI_SUBAGENTS_DEPTH`, `PI_SUBAGENTS_MAX_DEPTH`,
  the `maxDepth` settings key and the `maxDepth` agent-file key. A stale
  `maxDepth` key is an unknown key, and unknown keys cost the user nothing.
- `src/run-record.ts` is deleted. The run map in the dispatcher is the single
  registry, the fleet view reads that map, and a restart clears the view. The
  command line of a child names no extension file, because the child loads the
  host extensions through the discovery of pi.
- Children write flat into `<session dir>/subagents/`. The session file keeps
  the name pi gives it, `<timestamp>_<run id>.jsonl`, and the stderr sidecar
  is `<run id>.stderr.log`. The sidecar always lands, even when empty. There is
  no per-run subdirectory.

## Considered options

- Keep the depth guards and drop only the tree. The two environment values and
  the two settings keys exist to bound a tree. Keeping them for one level is
  bookkeeping for a case that has exactly one answer: a child cannot launch.
- Validate the subagent tool names during discovery instead of at the launch.
  Discovery reports through the agent list only, and the prompt block already
  leaves refused agents out. One reporting point, the launch, keeps the rule in
  one place.
- Keep `run.json` as a debug artifact. A second registry that can disagree with
  the map is worse than no registry, and nothing read it except the fleet view.

## Consequences

- The fleet view shows the runs of the current process only. A user who
  restarts pi loses the list, and the files of the runs stay on disk.
- A run of an older session keeps its `run.json`, its `stderr.log` and its run
  directory. Nothing reads them, and nothing deletes them.
- A tool that lives in a file which the child's discovery cannot reach no
  longer travels through `--extension`, so the child lacks it and the launch of
  an agent that names it still fails. A tool must live where pi discovers it.

Reopen this as a redesign from scratch if a real need for a subagent that
delegates arrives. The old design was not worth keeping piecewise.
