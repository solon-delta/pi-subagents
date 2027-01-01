import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { RpcClient } from "@earendil-works/pi-coding-agent";

import { readTranscript } from "../../src/transcript.ts";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const extensionPath = join(repoRoot, "index.ts");

/** The provider and the model that the stub server below answers for. */
const PROVIDER = "stub";
const MODEL = "stub-model";

/** How long the whole scripted conversation may take. */
const DEADLINE_MS = 120_000;

/**
 * The CLI bundle of the pinned pi, or undefined when the package is absent.
 * The bundle runs as plain `node <cli.js>`, so the test needs no pi install.
 * The `bin` field of the package names it, and the exports map hides both that
 * field and the bundle, so this resolves the package entry and walks up to the
 * manifest next to it. The exports map carries no `require` condition, so the
 * resolver of the import side is the one that answers.
 */
function resolveCli(): string | undefined {
  try {
    const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
    const root = join(dirname(entry), "..");
    // SAFETY: the package resolved above is the pi CLI, whose manifest carries
    // the `pi` bin. A manifest without it gives undefined and skips the test.
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      bin?: { pi?: string };
    };
    if (manifest.bin?.pi === undefined) return undefined;
    const cli = join(root, manifest.bin.pi);
    return existsSync(cli) ? cli : undefined;
  } catch {
    return undefined;
  }
}

/** One tool call of a delta. The arguments travel as one JSON text. */
interface ToolCallDelta {
  index: number;
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

/** The piece of an answer that one chunk carries. */
interface Delta {
  content?: string;
  tool_calls?: ToolCallDelta[];
}

/** One chunk of the streamed answer, in the shape of a chat completion. */
interface Chunk {
  choices: [
    {
      index: 0;
      delta: Delta;
      finish_reason?: "stop" | "tool_calls";
    },
  ];
}

/** The arguments of the two tools that this script calls. */
type ToolArguments = { agent: string; task: string } | { path: string };

/**
 * One text answer. The last chunk carries the finish reason, which pi requires:
 * a stream without one fails with "Stream ended without finish_reason".
 */
function textChunks(text: string): Chunk[] {
  return [
    { choices: [{ index: 0, delta: { content: text } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  ];
}

/** One tool call. The arguments go out as one JSON string, as pi expects. */
function callChunks(id: string, name: string, args: ToolArguments): Chunk[] {
  return [
    {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
        },
      ],
    },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ];
}

/** One request body of the chat completions API, as far as the stub reads it. */
interface ChatRequest {
  messages: { role: string; content?: unknown }[];
  tools?: { function?: { name?: string } }[];
}

/** True when the caller of this request was given the tool of this package. */
function hasSubagentTool(body: ChatRequest): boolean {
  return (body.tools ?? []).some((tool) => tool.function?.name === "subagent");
}

/** The whole conversation as one text, for the content checks of the script. */
function conversation(body: ChatRequest): string {
  return JSON.stringify(body.messages);
}

/** The text of the first tool result of the conversation. */
function toolResult(body: ChatRequest): string {
  const message = body.messages.find((entry) => entry.role === "tool");
  return message === undefined ? "" : JSON.stringify(message.content);
}

/**
 * The scripted model. Every reply is chosen by the content of the request and
 * never by the order of the calls, because the result of a run can steer into
 * the turn that runs or start a turn of its own.
 *
 * A request of the parent advertises the subagent tool. A request of the child
 * does not, so the two sessions are told apart by that one fact.
 */
function reply(body: ChatRequest, notePath: string, token: string): Chunk[] {
  const text = conversation(body);

  if (hasSubagentTool(body)) {
    // The run has come back. The verdict ends the conversation.
    if (text.includes('Subagent \\"explorer\\" (run ')) {
      const seen = text.includes(token) ? "yes" : "no";
      return textChunks(`FINAL token seen: ${seen}`);
    }
    // The launch was accepted. The turn ends, and the result arrives later.
    if (text.includes("Started subagent")) {
      return textChunks("The subagent works now. I wait for its answer.");
    }
    return callChunks("call-subagent", "subagent", {
      agent: "explorer",
      task: `Read the file ${notePath} and report the token that it contains.`,
    });
  }

  // The child. Its second request carries the result of the read tool.
  if (body.messages.some((entry) => entry.role === "tool")) {
    return textChunks(`The note file says: ${toolResult(body)}`);
  }
  return callChunks("call-read", "read", { path: notePath });
}

/** The stub endpoint, and the base URL that models.json points at. */
async function startStub(notePath: string, token: string): Promise<Server> {
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (!(request.url ?? "").includes("/chat/completions")) {
      response.writeHead(404, { "Content-Type": "application/json" });
      response.end('{"error":"the stub serves chat completions only"}');
      return;
    }

    const parts: Buffer[] = [];
    request.on("data", (chunk: Buffer) => parts.push(chunk));
    request.on("end", () => {
      // SAFETY: pi is the only caller of this endpoint, and it sends a chat
      // completions body. The script below reads two fields of it and no more,
      // so a field that moves gives a missed branch and not a wrong type.
      const body = JSON.parse(Buffer.concat(parts).toString("utf8")) as ChatRequest;
      response.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      // pi always asks for a stream on this API, so every answer is SSE.
      for (const chunk of reply(body, notePath, token)) {
        response.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }
      response.write("data: [DONE]\n\n");
      response.end();
    });
  });

  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", () => listening()));
  return server;
}

/** The port that the stub listens on. */
function port(server: Server): number {
  // SAFETY: startStub awaited a listen on a TCP host and port, so address()
  // gives an AddressInfo here and never a socket path and never null.
  return (server.address() as AddressInfo).port;
}

/** Poll the last assistant text of the parent until it carries the verdict. */
async function finalText(client: RpcClient): Promise<string> {
  const deadline = Date.now() + DEADLINE_MS;
  while (Date.now() < deadline) {
    // A session without an assistant message answers with no text at all.
    const text = (await client.getLastAssistantText()) ?? "";
    if (text.startsWith("FINAL ")) return text;
    await sleep(250);
  }
  return "";
}

const cliPath = resolveCli();

test(
  "the real pi launches an agent whose tools are all built in",
  { skip: cliPath === undefined ? "the pinned pi CLI bundle does not resolve" : false },
  async (t) => {
    assert.ok(cliPath !== undefined);

    // The note that the child reads. Its token rides the whole way back.
    const token = `token-${Math.random().toString(36).slice(2, 10)}`;
    const work = mkdtempSync(join(tmpdir(), "real-pi-"));
    const notePath = join(work, "note.txt");
    writeFileSync(notePath, `The secret of this note is ${token}.\n`);

    const server = await startStub(notePath, token);
    t.after(() => new Promise<void>((closed) => server.close(() => closed())));

    // A fresh config directory. It holds the stub provider and no credential
    // of the user, so no request can reach a real provider.
    const configDir = mkdtempSync(join(tmpdir(), "real-pi-config-"));
    writeFileSync(
      join(configDir, "models.json"),
      JSON.stringify({
        providers: {
          [PROVIDER]: {
            baseUrl: `http://127.0.0.1:${port(server)}/v1`,
            api: "openai-completions",
            apiKey: "stub-key",
            models: [{ id: MODEL }],
          },
        },
      }),
    );
    const sessionDir = mkdtempSync(join(tmpdir(), "real-pi-session-"));

    // The test image has no pi on PATH. The shim points the single test seam
    // at the same pinned bundle that the parent runs.
    const shim = join(work, "pi-shim.sh");
    writeFileSync(shim, `#!/bin/sh\nexec node ${JSON.stringify(cliPath)} "$@"\n`);
    chmodSync(shim, 0o755);

    const client = new RpcClient({
      cliPath,
      // The bundled explorer agent is found under the root of this repository.
      cwd: repoRoot,
      provider: PROVIDER,
      model: MODEL,
      env: {
        PI_CODING_AGENT_DIR: configDir,
        PI_CODING_AGENT_SESSION_DIR: sessionDir,
        PI_SUBAGENTS_PI_BIN: shim,
      },
      args: [
        "--extension",
        extensionPath,
        "--no-skills",
        "--no-context-files",
        "--approve",
        "--offline",
      ],
    });

    // RPC mode, and not print mode: print mode disposes the runtime when the
    // turn of the prompt settles, which fires the shutdown handler of this
    // extension and kills the child before its result can return.
    await client.start();
    t.after(() => client.stop());

    const state = await client.getState();
    await client.prompt("Delegate the note to the explorer agent.");

    // The verdict comes first, because it says that both sessions are done.
    // The files of the run are checked before it, so a child that died on its
    // command line reports that reason and not the missing token.
    const verdict = await finalText(client);

    // The child writes its files flat into the subagents directory of the
    // parent session: one session file and one stderr sidecar, named by the
    // run id. No per-run subdirectory and no record file exist any more.
    const subagents = join(sessionDir, "subagents");
    assert.ok(existsSync(subagents), `no subagents directory under ${subagents}`);
    const names = readdirSync(subagents);
    const sessionFiles = names.filter((name) => name.endsWith(".jsonl"));
    assert.equal(
      sessionFiles.length,
      1,
      `the subagents directory holds ${sessionFiles.length} session files instead of one`,
    );
    assert.ok(!names.includes("run.json"), "a record file was written");
    const runId = sessionFiles[0].slice(sessionFiles[0].indexOf("_") + 1, -".jsonl".length);
    assert.ok(
      names.includes(`${runId}.stderr.log`),
      `no stderr sidecar for run ${runId}: ${names.join(", ")}`,
    );

    const transcript = readTranscript(subagents, runId);
    // A child that died on its command line printed nothing, and the reason is
    // its stderr, which the extension carried into the parent conversation. The
    // whole conversation goes into the message, so a break names its own cause.
    assert.match(
      verdict,
      /^FINAL token seen: yes/,
      `the parent never reported the token.\nChild transcript:\n${transcript.rows.join("\n")}\n\n` +
        `Parent conversation:\n${JSON.stringify(await client.getMessages(), null, 2)}\n\n` +
        `Parent stderr:\n${client.getStderr()}`,
    );

    // The child owns its session log. It writes one file, it writes it into
    // the subagents directory, and it writes it under the id of the run, so
    // nothing of the child lands in the session group of the working
    // directory, where `--continue` and the session picker would offer it.
    // pi names the file `<timestamp>_<run id>.jsonl`. The stamp is an ISO-like
    // text, so the run id is checked as the stem behind the last underscore.
    assert.match(runId, /^[0-9a-f]{8}$/);
    assert.ok(sessionFiles[0].endsWith(`_${runId}.jsonl`));
    const group = readdirSync(sessionDir).filter((name) => name.endsWith(".jsonl"));
    assert.equal(
      group.length,
      1,
      `the session group holds ${group.length} session files instead of the one of the parent`,
    );
    assert.ok(
      group[0].endsWith(`${state.sessionId}.jsonl`),
      `the session group holds ${group[0]} and not the session of the parent`,
    );

    assert.ok(
      transcript.rows.includes("[tool read]"),
      `the child never called the built-in read tool:\n${transcript.rows.join("\n")}`,
    );
    assert.ok(
      transcript.rows.some((row) => row.includes(token)),
      `the transcript of the child carries no token:\n${transcript.rows.join("\n")}`,
    );
  },
);
