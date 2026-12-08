/**
 * One throwaway instance, one fake model, one real turn.
 *
 * The cell's chat path costs money and pollutes a session, so an agent that
 * needs to verify it usually hand-builds a fake provider — and gets the process
 * juggling wrong instead. This is that scaffolding, fixed:
 *
 *   pnpm probe          # API assertions against a fake provider
 *   pnpm probe --ui     # also run tools/walkthrough.ts if a CDP endpoint is up
 *
 * Nothing here touches the real cell: the instance lives in `tmp/`, talks to a
 * local OpenAI-compatible stream, and is removed on the way out.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const ROOT = resolve(import.meta.dirname, "..");
const ui = process.argv.slice(2).includes("--ui");
const problems: string[] = [];
const steps: string[] = [];

function check(condition: boolean, message: string): void {
  if (condition) steps.push(message);
  else problems.push(message);
}

/**
 * The smallest DeepSeek-compatible stream. Two scripts:
 *  - plain: one text chunk and one usage sample;
 *  - tools: ask for a `shell` call, then answer once the tool result is back.
 */
function fakeModel(): Server {
  return createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== "POST" || !request.url?.endsWith("/chat/completions")) {
      // The provider may probe `/models`; anything else is a bug worth seeing.
      response.statusCode = 404;
      response.end("{}");
      return;
    }
    let body = "";
    request.on("data", (chunk) => (body += String(chunk)));
    request.on("end", () => {
      const messages = ((): Array<{ role?: string; content?: unknown }> => {
        try {
          const parsed = JSON.parse(body) as { messages?: Array<{ role?: string; content?: unknown }> };
          return parsed.messages ?? [];
        } catch {
          return [];
        }
      })();
      const askedForTools = messages.some((message) => message.role === "tool");
      if (body.includes("run ticks") && !askedForTools) {
        streamToolCall(response);
        return;
      }
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive"
      });
      const chunk = (payload: unknown): void => {
        response.write(`data: ${JSON.stringify(payload)}\n\n`);
      };
      chunk({
        id: "probe-1",
        object: "chat.completion.chunk",
        created: 0,
        model: "probe",
        choices: [{ index: 0, delta: { role: "assistant", content: "probe ok" }, finish_reason: null }]
      });
      chunk({
        id: "probe-1",
        object: "chat.completion.chunk",
        created: 0,
        model: "probe",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 11,
          completion_tokens: 3,
          total_tokens: 14,
          prompt_tokens_details: { cached_tokens: 0 },
          completion_tokens_details: { reasoning_tokens: 0 }
        }
      });
      response.write("data: [DONE]\n\n");
      response.end();
    });
  });
}

/** A tool call for a short ticking command; the kernel runs it for real. */
function streamToolCall(response: ServerResponse): void {
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive"
  });
  const chunk = (payload: unknown): void => {
    response.write(`data: ${JSON.stringify(payload)}\n\n`);
  };
  chunk({
    id: "probe-2",
    object: "chat.completion.chunk",
    created: 0,
    model: "probe",
    choices: [
      {
        index: 0,
        delta: {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "call_probe",
              type: "function",
              function: {
                name: "shell",
                arguments: JSON.stringify({ command: "for i in 1 2 3; do echo tick-$i; sleep 0.4; done" })
              }
            }
          ]
        },
        finish_reason: null
      }
    ]
  });
  chunk({
    id: "probe-2",
    object: "chat.completion.chunk",
    created: 0,
    model: "probe",
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 }
  });
  response.write("data: [DONE]\n\n");
  response.end();
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  return typeof address === "object" && address !== null ? address.port : 0;
}

type Run = { state?: string; pid?: number; port?: number };

function readRun(file: string): Run | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Run;
  } catch {
    return undefined;
  }
}

/** One SSE turn; returns the parsed events and the raw text. */
async function chat(port: number, text: string): Promise<{ events: Array<Record<string, unknown>>; raw: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
      signal: controller.signal
    });
    const raw = await response.text();
    const events = raw
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => {
        try {
          return JSON.parse(line.slice(6)) as Record<string, unknown>;
        } catch {
          return undefined;
        }
      })
      .filter((event): event is Record<string, unknown> => event !== undefined);
    return { events, raw };
  } finally {
    clearTimeout(timer);
  }
}

async function cdpReachable(url: string): Promise<boolean> {
  try {
    const response = await fetch(`${url.replace(/\/+$/, "")}/json/version`, { signal: AbortSignal.timeout(1500) });
    return response.ok;
  } catch {
    return false;
  }
}

const fake = fakeModel();
const fakePort = await listen(fake);
const cell = mkdtempSync(join(ROOT, "tmp", "probe-"));

let child: ChildProcess | undefined;
try {
  mkdirSync(join(cell, "data"), { recursive: true });
  writeFileSync(
    join(cell, "agent.json"),
    `${JSON.stringify(
      {
        manifestVersion: 2,
        name: "probe",
        version: "0.1.0",
        runtime: { entry: "dist/cell-host/main.js" },
        model: { provider: "deepseek", baseURL: `http://127.0.0.1:${fakePort}`, model: "probe", reasoning: "off" }
      },
      null,
      2
    )}\n`
  );

  child = spawn(process.execPath, [join(ROOT, "dist", "cell-host", "main.js")], {
    cwd: cell,
    env: {
      ...process.env,
      SOFTLET_CELL_ROOT: cell,
      SOFTLET_HOME: join(cell, "data"),
      DEEPSEEK_API_KEY: "probe-key",
      PORT: "0"
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true
  });
  let output = "";
  child.stdout?.on("data", (chunk) => (output += String(chunk)));
  child.stderr?.on("data", (chunk) => (output += String(chunk)));

  const deadline = Date.now() + 20_000;
  let port: number | undefined;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`probe host exited with ${child.exitCode}\n${output}`);
    const run = readRun(join(cell, ".softlet", "run.json"));
    if (run?.state === "listening" && typeof run.port === "number") {
      port = run.port;
      break;
    }
    await delay(50);
  }
  if (port === undefined) throw new Error(`probe host never listened\n${output}`);

  const config = (await (await fetch(`http://127.0.0.1:${port}/api/config`)).json()) as {
    actualPort?: number;
    port?: number;
  };
  check(config.actualPort === port, `config: listening on ${port}`);
  check(config.port === port, "config: the port is pinned in agent.json");

  const turn = await chat(port, "ping");
  const text = turn.events.filter((event) => event.type === "text").map((event) => String(event.text)).join("");
  check(text === "probe ok", `chat: streamed text "${text}"`);
  const usage = turn.events.find((event) => event.type === "usage") as
    | { total?: number; cacheRead?: number; reasoning?: number; input?: number }
    | undefined;
  check(usage !== undefined, "chat: a usage event arrived");
  check(usage?.total === 14, `chat: usage total is ${String(usage?.total)}`);
  check(usage?.cacheRead === 0, "chat: cache bucket is reported (0 here)");
  const done = turn.events.find((event) => event.type === "done");
  check(done?.status === "completed", `chat: turn ended ${String(done?.status)}`);

  // A tool turn: the fake asks for a real shell command, the kernel runs it,
  // and its output has to reach the stream before the result.
  const toolTurn = await chat(port, "run ticks");
  const toolEvents = toolTurn.events.filter((event) => event.type === "tool");
  const callAt = toolEvents.findIndex((event) => event.phase === "call" && event.name === "shell");
  const outputAt = toolEvents.findIndex((event) => event.phase === "output");
  const resultAt = toolEvents.findIndex((event) => event.phase === "result");
  const live = toolEvents
    .filter((event) => event.phase === "output")
    .map((event) => String(event.text ?? ""))
    .join("");
  check(callAt >= 0, "tool: the model's shell call reached the stream");
  check(live.includes("tick-1"), `tool: live output streamed (${live.trim().slice(0, 40)})`);
  check(outputAt >= 0 && resultAt > outputAt, "tool: output arrived before the result");
  const toolResult = toolEvents[resultAt] as { ok?: boolean } | undefined;
  check(toolResult?.ok === true, "tool: the command finished ok");

  const history = (await (await fetch(`http://127.0.0.1:${port}/api/history`)).json()) as {
    messages?: Array<Record<string, unknown>>;
  };
  const recorded = (history.messages ?? []).find((item) => item.kind === "usage") as
    | { total?: number; model?: string }
    | undefined;
  check(recorded?.total === 14, "history: the usage sample was persisted");
  check(recorded?.model === "probe", "history: the sample names the model");

  if (ui) {
    const cdp = process.env.CDP_URL ?? "http://127.0.0.1:9222";
    if (await cdpReachable(cdp)) {
      const walked = spawn("pnpm", ["walkthrough"], {
        cwd: ROOT,
        env: { ...process.env, WALKTHROUGH_BASE: `http://127.0.0.1:${port}`, CDP_URL: cdp },
        stdio: ["ignore", "pipe", "pipe"]
      });
      let walkedOutput = "";
      walked.stdout?.on("data", (chunk) => (walkedOutput += String(chunk)));
      walked.stderr?.on("data", (chunk) => (walkedOutput += String(chunk)));
      const code = await new Promise<number | null>((done) => walked.once("exit", done));
      if (code !== 0) throw new Error(`walkthrough failed (${String(code)})\n${walkedOutput}`);
      steps.push(`ui: walkthrough passed against the probe instance`);
    } else {
      steps.push(`ui: skipped (no CDP at ${cdp})`);
    }
  }
} finally {
  if (child?.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
    await delay(150);
    if (child.exitCode === null && child.pid !== undefined) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
  }
  fake.close();
  rmSync(cell, { recursive: true, force: true });
}

for (const step of steps) console.log(`ok   ${step}`);
if (problems.length === 0) {
  console.log("probe ok");
  process.exit(0);
}
for (const problem of problems) console.error(`FAIL ${problem}`);
process.exit(1);
