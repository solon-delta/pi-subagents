import type { AgentDefinition } from "./agent-file.ts";

/**
 * The name of this variable is the whole child marker. The extension registers
 * nothing when it is set, and every child this package spawns is started with
 * it, so a copy of the extension auto-discovered inside a child is inert.
 */
export const CHILD_ENV_VAR = "PI_SUBAGENTS_CHILD";
/** The value the launch gives the variable above. */
export const CHILD_ENV_VALUE = "1";
/** The environment the launch adds to every child. See the child marker. */
export const CHILD_MARKER_ENV = { [CHILD_ENV_VAR]: CHILD_ENV_VALUE };

/** The two tools of this extension. A child may never hold either one. */
export const SUBAGENT_TOOLS = ["subagent", "subagent_stop"];

/**
 * One tool of the live tool list of this process, with the file that provides
 * it. pi gives a tool without a file a synthetic path: `builtin:read` for a
 * built-in tool, and an angle bracket path such as `<sdk:name>` or
 * `<inline:name>` for every other kind. An older pi wrote the built-in one as
 * `<builtin:read>`, so both spellings arrive here.
 */
export interface ToolSource {
  name: string;
  path: string;
}

/** The prefix that pi gives a built-in tool and a built-in extension. */
const BUILTIN_PREFIX = "builtin:";

/**
 * True for a path that names no file. It mirrors `isSyntheticPath` of pi,
 * which pi does not export, so the rule is repeated here: a built-in prefix or
 * an angle bracket.
 */
export function isSyntheticPath(path: string): boolean {
  return path.startsWith(BUILTIN_PREFIX) || path.startsWith("<");
}

/** True for the path of a built-in tool, in either spelling that pi has used. */
function isBuiltInPath(path: string): boolean {
  return path.startsWith(BUILTIN_PREFIX) || path.startsWith(`<${BUILTIN_PREFIX}`);
}

/** True for one of the two tool names of this extension. */
export function isSubagentTool(name: string): boolean {
  return SUBAGENT_TOOLS.includes(name);
}

/**
 * The tool allowlist of one child. The live tool list of this process is the
 * ceiling, and the allowlist never carries a subagent tool, whatever the agent
 * file names. A name that no tool of this session carries is a typo here,
 * because only the top-level session runs this extension. Throws when the
 * launch cannot honor the file.
 *
 * An agent that names a skill asks for the read tool on top of its list, and a
 * session without that read tool refuses the launch, so the child never gets a
 * block it cannot open.
 */
export function childToolList(agent: AgentDefinition, available: ToolSource[]): string[] {
  const named = agent.tools.find(isSubagentTool);
  if (named !== undefined) {
    throw new Error(
      `Agent "${agent.name}" names the subagent tool "${named}". Only the top-level pi ` +
        "session can start subagents, and a child never gets that tool. The agent was not started.",
    );
  }

  // A skill is a file that the child opens for itself, so an agent with a skill
  // asks for the read tool, whether or not its file names it.
  const wanted =
    agent.skills.length === 0 || agent.tools.includes("read")
      ? agent.tools
      : [...agent.tools, "read"];

  const tools: string[] = [];
  for (const name of wanted) {
    const source = available.find((tool) => tool.name === name);
    if (source === undefined) {
      // This session is the top-level session, so it sees every tool of the
      // user. A name its file carries and this session lacks is a typo. The
      // read tool of a skill is not a name of the file, so it drops here and
      // takes the message of the skill check below.
      if (agent.tools.includes(name)) {
        throw new Error(
          `Unknown tool "${name}" in agent "${agent.name}". No tool of this session has that name.`,
        );
      }
      continue;
    }

    // pi writes a synthetic path for a tool that no file provides. Only a
    // built-in one still reaches the child, because the child is the same pi.
    const synthetic = isSyntheticPath(source.path);
    if (synthetic && !isBuiltInPath(source.path)) {
      throw new Error(
        `Tool "${name}" in agent "${agent.name}" comes from ${source.path} and is not built in ` +
          "to pi, so a child process cannot have it. The agent was not started.",
      );
    }

    tools.push(name);
  }

  // The child opens a skill file for itself. A session that cannot grant the
  // read tool would leave it a block it cannot use, so the launch fails instead
  // of starting an agent without the instructions it needs.
  if (agent.skills.length > 0 && !tools.includes("read")) {
    throw new Error(
      `Agent "${agent.name}" names skills, but this session cannot grant the read tool, ` +
        "so the child could not open them. The agent was not started.",
    );
  }

  return tools;
}
