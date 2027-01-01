# Agents

An agent is one markdown file. The frontmatter states the powers of the agent.
The body is the system prompt.

```markdown
---
name: explorer
description: Reads a codebase and answers a question about it.
tools: [read, grep, find, ls]
skills: [code-review]
model: anthropic/claude-sonnet-5
systemPromptMode: replace
---

You explore a codebase and answer one question about it.
```

## Frontmatter keys

| Key                | Required | Meaning                                                    |
| ------------------ | -------- | ---------------------------------------------------------- |
| `name`             | no       | Agent name. The file stem when the key is absent            |
| `description`      | no       | One sentence about the agent. The prompt block shows it     |
| `tools`            | yes      | Tool names the child may call. An empty list gives no tool  |
| `skills`           | no       | Skill names the child receives. Absent names no skill       |
| `model`            | no       | Model of the child. A full `provider/id` reference          |
| `systemPromptMode` | no       | `replace` by default, or `append`                           |

A file without a `tools` key fails the launch. `replace` uses the body as the
whole system prompt. `append` keeps the pi base prompt and adds the body.

A child is started without the skills and the context files of the host, so
`AGENTS.md` and the other context files of your project do not reach it. Its
whole instruction is the body of the agent file and the skills the file names.

## The model of a child

A file without a `model` key starts the child on the model of your session. The
model is read at the moment of the launch, so a run after a model switch uses
the model you switched to.

A `model` key takes a full `provider/id` reference, such as
`anthropic/claude-sonnet-5`. A bare model id works when exactly one available
model carries it, and the child then runs the full reference of that model. Any
other value, including a partial name and a model without working auth, falls
back to the model of your session. The tool result then names both the model the
file asked for and the model the run uses. The run map keeps the model the
child ran.

A child does load the extensions of the host, so an extension that changes how
an agent works changes the child too. Its tools stay bound by the `tools` key,
because `--tools` is an allowlist over every tool source.

## Where agent files live

Agent files are read from three roots, in this order.

- `.pi/agents/` in the project
- `~/.pi/agent/agents/` for the user
- `agents/` in this package

The `agentDirs` setting adds more roots. They are searched after the user root
and before the bundled root. See [settings](settings.md).

The `name` key selects the agent, so `explorer.md` without a `name` key is the
agent `explorer`. A file in an earlier root shadows a file of the same agent
name in a later root. The roots are read once per session, on the first turn or
on the first `/subagent-agents`.

The bundled root carries one agent, `explorer`. It reads a codebase with
`read`, `grep`, `find` and `ls`, and it answers one question about it. A file of
the same name in an earlier root replaces it.

## The agent list in the system prompt

Every turn of your session carries a block that names the agents you can start.
The model reads it and plans a delegation against real names.

```
The following agents can be started as subagents, each in its own pi process.
The subagent tool starts one of them by name and gives it the task text.

<available_agents>
  <agent>
    <name>explorer</name>
    <description>Reads a codebase and answers a question about it.</description>
    <tools>read, grep, find, ls</tools>
  </agent>
</available_agents>
```

The `<name>` and the `<description>` come from the frontmatter. The `<tools>`
element holds the effective list of the agent: the frontmatter list, plus the
`read` tool of an agent that names a skill. A `<skills>` element holds the
frontmatter names, and an agent without a skill has no such element.

The block lists only the agents that can start now. An agent whose file fails to
parse is left out, and so is an agent that this process may not grant. Use
`/subagent-agents` to see those agents with the error of each one.

An ephemeral session, which pi starts with
`--no-session`, can start nothing, and it gets one sentence about the missing
session file instead of the block. See [settings](settings.md).

The block goes into the system prompt of the turn alone. Nothing of it is stored
in your transcript.

## Tool names

A `tools` entry is a plain tool name, never a path. Any tool of your session
works: a pi built-in such as `read` or `bash`, and a tool of any other
extension that your session loaded. The two tools of this package, `subagent`
and `subagent_stop`, never reach a child: an agent file that names either one
fails the launch with an error that names the agent and the tool.

Every launch reads the live tool list of the session and looks the named tools
up in it. A built-in tool needs nothing more, because the child is the same pi
binary. A tool of another extension reaches the child through the extension
discovery of pi, because the child loads the extensions of the host. The
`--tools` allowlist of the child then binds it, whatever the source of a tool.

A name that no tool of your session carries fails the launch with an error that
names the tool and the agent, so a typo never gives you a weaker agent in
silence. A tool without a file, such as an SDK tool or an inline tool, fails the
launch too, because a new process cannot load it.

Only the top-level pi session can start subagents. Every child is spawned with
the environment variable `PI_SUBAGENTS_CHILD=1`, and a copy of this extension
that discovery loads inside a child registers nothing. See
[ADR 0003](adr/0003-remove-nesting.md).

## Skills

A child never sees your skill catalogue. It gets only the skills that its own
agent file names in the `skills` key, so a small task does not carry your whole
catalogue.

Skill files are read from four roots, in this order.

- `.pi/skills/` in the project
- `.agents/skills/` in the project
- `~/.pi/agent/skills/` for the user
- `~/.agents/skills/` for the user

A skill in an earlier root shadows a skill of the same name in a later root, so
a project skill wins over a user skill. A skill is a directory with a `SKILL.md`
file, as pi itself defines it. The two `.agents/skills/` roots are the
cross-client convention, so a skill that another agent installed is a skill an
agent file may name here. pi reads the same four roots.

Three skill sources of pi are left out: the ancestor directories of the working
directory, the `skills` directories of packages, and the `skills` key of the pi
settings.

Every named skill reaches the child in its system prompt, with the name, the
description and the path of the file. The child opens the file when the task
matches the description, so a launch with any skill also gets the `read` tool,
even when the agent file does not name it. The tool list of the process still
applies. A process without `read` cannot grant it here either, so that launch is
refused rather than started with instructions the child could not open.

A skill name that no root carries fails the launch with an error that names the
skill and the agent, so an agent never runs without the instructions it needs.
The four roots are read once per session, with the agent roots above.
