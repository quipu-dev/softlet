/**
 * One throwaway instance, one fake model, real turns.
 *
 * The cell's chat path costs money and pollutes a session, so an agent that
 * needs to verify it usually hand-builds a fake provider — and gets the process
 * juggling wrong instead. This is that scaffolding, fixed:
 *
 *   pnpm probe          # bare instance, API assertions against a fake provider
 *   pnpm probe --ui     # a real copied cell (build + launcher) plus browser
 *                       assertions: usage bar, image row, hot-replace prompts
 *
 * The `--ui` mode needs a CDP endpoint (`CDP_URL`, default 9222); without one
 * it skips the browser phase instead of failing. Nothing touches the real cell.
 *
 * Launch Chrome with background throttling off, or the shell's poll looks dead:
 *
 *   chrome --headless=new --remote-debugging-port=9222 \
 *     --disable-background-timer-throttling --disable-renderer-backgrounding \
 *     --disable-backgrounding-occluded-windows --user-data-dir=<dir> about:blank
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connectCdp } from "./cdp.js";
import { MANIFEST_FORMAT } from "../packages/cell-host/src/models.js";

const ROOT = resolve(import.meta.dirname, "..");
const args = new Set(process.argv.slice(2));
const ui = args.has("--ui");
// The probe owns a temporary host tree and deletes it; keep Node's on-disk
// V8 cache out of that tree so cleanup cannot race a live cache writer.
process.env.NODE_DISABLE_COMPILE_CACHE = "1";
const problems: string[] = [];
const steps: string[] = [];

function check(condition: boolean, message: string): void {
  if (condition) steps.push(message);
  else problems.push(message);
}

const SSE_HEADERS = {
  "content-type": "text/event-stream",
  "cache-control": "no-cache",
  connection: "keep-alive"
};

type ToolCall = { name: string; arguments: Record<string, unknown> };

/** Every model request, so a probe can look at what actually went on the wire. */
const requests: string[] = [];

/** The smallest DeepSeek-compatible stream, scripted by what the turn asked. */
function fakeModel(): Server {
  return createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== "POST" || !request.url?.endsWith("/chat/completions")) {
      response.statusCode = 404;
      response.end("{}");
      return;
    }
    let body = "";
    request.on("data", (chunk) => (body += String(chunk)));
    request.on("end", () => {
      requests.push(body);
      const script = scriptFor(body);
      if (script.tool !== undefined) {
        streamToolCall(response, script.tool);
        return;
      }
      if (script.delayMs !== undefined) {
        setTimeout(() => streamText(response, script.text ?? "probe ok"), script.delayMs);
        return;
      }
      streamText(response, script.text ?? "probe ok");
    });
  });
}

const PROMPTS = {
  ticks: "run ticks",
  image: "look at the picture",
  job: "job probe",
  slow: "slow turn",
  steer: "steer probe",
  notify: "notify probe"
} as const;

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** The current prompt's parts, as they went on the wire. */
function lastUserParts(body: string): Array<Record<string, unknown>> {
  try {
    type Message = { role?: string; content?: unknown };
    const messages = (JSON.parse(body) as { messages?: Message[] }).messages ?? [];
    const user = [...messages].reverse().find((message) => message.role === "user");
    return Array.isArray(user?.content) ? (user.content as Array<Record<string, unknown>>) : [];
  } catch {
    return [];
  }
}

/**
 * Turn-local state: the current prompt is the last user message, and only tool
 * messages after it belong to this turn. History holds earlier ones.
 */
function scriptFor(body: string): { tool?: ToolCall; text?: string; delayMs?: number } {
  type Message = { role?: string; content?: unknown };
  const messages = ((): Message[] => {
    try {
      return (JSON.parse(body) as { messages?: Message[] }).messages ?? [];
    } catch {
      return [];
    }
  })();
  let promptAt = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") {
      promptAt = index;
      break;
    }
  }
  const prompt = promptAt < 0 ? "" : String(messages[promptAt]?.content ?? "");
  const turn = messages.slice(promptAt + 1);
  const tools = turn.filter((message) => message.role === "tool").length;

  if (prompt.includes(PROMPTS.ticks)) {
    if (tools === 0) {
      return { tool: { name: "shell", arguments: { command: "for i in 1 2 3; do echo tick-$i; sleep 0.3; done" } } };
    }
    return { text: "ticks done" };
  }
  if (prompt.includes(PROMPTS.image)) {
    if (tools === 0) return { tool: { name: "read", arguments: { path: "probe-dot.png" } } };
    return { text: "image ok" };
  }
  if (prompt.includes(PROMPTS.steer)) {
    // A tool call buys the probe a window to type while the turn is running.
    if (tools === 0) return { tool: { name: "shell", arguments: { command: "sleep 0.8; echo steer-done" } } };
    return { text: "steer ok" };
  }
  if (prompt.includes(PROMPTS.notify)) {
    if (tools === 0) {
      return { tool: { name: "job", arguments: { action: "start", command: "sleep 0.6; echo late-job-output" } } };
    }
    return { text: "started" };
  }
  if (prompt.includes(PROMPTS.slow)) {
    return { text: "slow ok", delayMs: 5000 };
  }
  if (prompt.includes(PROMPTS.job)) {
    if (tools === 0) {
      return { tool: { name: "job", arguments: { action: "start", command: "for i in 1 2 3; do echo job-$i; sleep 0.3; done" } } };
    }
    if (tools === 1) {
      const id = JSON.stringify(turn).match(/job-[0-9a-z]+-\d+/)?.[0];
      if (id !== undefined) return { tool: { name: "job", arguments: { action: "wait", id, timeoutSeconds: 5 } } };
    }
    return { text: "job ok" };
  }
  return { text: "probe ok" };
}

function streamText(response: ServerResponse, text: string): void {
  response.writeHead(200, SSE_HEADERS);
  const chunk = (payload: unknown): void => {
    response.write(`data: ${JSON.stringify(payload)}\n\n`);
  };
  chunk({
    id: "probe-text",
    object: "chat.completion.chunk",
    created: 0,
    model: "probe",
    choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }]
  });
  chunk({
    id: "probe-text",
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
}

function streamToolCall(response: ServerResponse, call: ToolCall): void {
  response.writeHead(200, SSE_HEADERS);
  const chunk = (payload: unknown): void => {
    response.write(`data: ${JSON.stringify(payload)}\n\n`);
  };
  chunk({
    id: "probe-tool",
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
              id: `call_${call.name}`,
              type: "function",
              function: { name: call.name, arguments: JSON.stringify(call.arguments) }
            }
          ]
        },
        finish_reason: null
      }
    ]
  });
  chunk({
    id: "probe-tool",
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

async function waitForPort(
  cell: string,
  child: ChildProcess,
  output: () => string,
  ms: number,
  expectedPid?: number
): Promise<number> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`instance exited with ${child.exitCode}\n${output()}`);
    const run = readRun(join(cell, ".softlet", "run.json"));
    if (
      run?.state === "listening" &&
      typeof run.port === "number" &&
      (expectedPid === undefined || run.pid === expectedPid)
    ) {
      return run.port;
    }
    await delay(50);
  }
  throw new Error(`instance never listened\n${output()}`);
}

type ChatTurn = { events: Array<Record<string, unknown>>; raw: string };

async function chat(
  port: number,
  text: string,
  options: { images?: string[]; session?: string } = {}
): Promise<ChatTurn> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90_000);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text,
        ...(options.images === undefined ? {} : { images: options.images }),
        ...(options.session === undefined ? {} : { session: options.session })
      }),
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

async function newSession(port: number, title: string): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title })
  });
  const body = (await response.json()) as { current?: string };
  if (body.current === undefined || body.current === "") throw new Error("session was not created");
  return body.current;
}

type HistoryBody = {
  head?: Array<Record<string, unknown>>;
  items?: Array<Record<string, unknown>>;
  prefix?: number;
  cursor?: number;
  hasMore?: boolean;
};

/** The transcript a history response carries: head plus the body from `prefix`. */
function historyItemsOf(body: HistoryBody | undefined): Array<Record<string, unknown>> {
  return [...(body?.head ?? []), ...(body?.items ?? [])];
}

async function historyOf(port: number, session: string, after?: number): Promise<HistoryBody> {
  const query = after === undefined ? "" : `&after=${after}`;
  const response = await fetch(`http://127.0.0.1:${port}/api/history?session=${encodeURIComponent(session)}${query}`);
  if (!response.ok) throw new Error(`history ${response.status}`);
  return (await response.json()) as HistoryBody;
}

/** Attach to a session's live stream and collect its frames until it ends. */
async function followStream(
  port: number,
  session: string,
  after?: number
): Promise<{ frames: Array<Record<string, unknown>>; sync?: Record<string, unknown>; ended: boolean }> {
  const query = after === undefined ? "" : `&after=${after}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(
      `http://127.0.0.1:${port}/api/session/stream?session=${encodeURIComponent(session)}${query}`,
      { signal: controller.signal }
    );
    if (!response.ok) throw new Error(`stream ${response.status}`);
    const raw = await response.text();
    const frames = raw
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice("data: ".length)) as Record<string, unknown>);
    return { frames, sync: frames.find((frame) => frame.type === "sync"), ended: true };
  } catch {
    return { frames: [], ended: false };
  } finally {
    clearTimeout(timer);
  }
}

/** One GET whose response encoding is read off the wire, not undici's decoding. */
function encodedGet(port: number, path: string): Promise<{ encoding?: string; bytes: number }> {
  return new Promise((done) => {
    const request = httpRequest(
      { host: "127.0.0.1", port, path, method: "GET", headers: { "accept-encoding": "gzip" } },
      (response) => {
        let bytes = 0;
        response.on("data", (chunk: Buffer) => (bytes += chunk.length));
        response.on("end", () =>
          done({
            ...(typeof response.headers["content-encoding"] === "string"
              ? { encoding: response.headers["content-encoding"] }
              : {}),
            bytes
          })
        );
      }
    );
    request.on("error", () => done({ bytes: 0 }));
    request.end();
  });
}

async function currentSessionOf(port: number): Promise<string> {
  const body = (await (await fetch(`http://127.0.0.1:${port}/api/sessions`)).json()) as { current?: string };
  if (typeof body.current !== "string" || body.current === "") throw new Error("no current session");
  return body.current;
}

async function post(port: number, path: string): Promise<number> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST" });
  return response.status;
}

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

/** Patch the copied cell: fake provider, no reasoning, the picture to read. */
function prepareCell(cell: string, fakePort: number): void {
  // The boot layer snapshots `<cell>/dist/` per generation; a hand-built probe
  // cell has no launcher to create it, so copy the repository artifact root.
  cpSync(join(ROOT, "dist"), join(cell, "dist"), { recursive: true });
  writeFileSync(join(cell, "probe-dot.png"), PNG);
  // The probe cell carries a project file so the block that holds it exists
  // from the first turn; the prompt phase edits it and checks it does not move.
  writeFileSync(join(cell, "AGENTS.md"), "# probe\n\nprobe: house rules\n");
  // The model profile is local config, not part of the cell's identity.
  const config = {
    model: {
      provider: "probe",
      baseURL: `http://127.0.0.1:${fakePort}`,
      model: "probe",
      reasoning: "off",
      apiKeyEnv: "DEEPSEEK_API_KEY"
    }
  };
  writeFileSync(join(cell, "config.json"), `${JSON.stringify(config, null, 2)}\n`);
}

function stopGroup(child: ChildProcess | undefined): void {
  const pid = child?.pid;
  if (child === undefined || pid === undefined || child.exitCode !== null) return;
  const signal = (name: NodeJS.Signals): void => {
    try {
      process.kill(-pid, name);
    } catch {
      try {
        child.kill(name);
      } catch {
        // already gone
      }
    }
  };
  signal("SIGTERM");
  setTimeout(() => signal("SIGKILL"), 2000).unref();
}

const fake = fakeModel();
const fakePort = await listen(fake);

// `cell:new` refuses targets inside the cell, so the copied-cell mode needs a
// directory outside it — same rule `tests/e2e/cell-new.e2e.ts` follows.
const parent = ui ? mkdtempSync(join(tmpdir(), "softlet-probe-")) : mkdtempSync(join(ROOT, "tmp", "probe-"));
let cell = join(parent, "cell");
let child: ChildProcess | undefined;
let output = "";

try {
  if (ui) {
    // A real cell: apply and hot replacement need a launcher to rebuild and start it.
    const created = spawnSync("pnpm", ["cell:new", cell, "--name", "probe", "--no-git"], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 180_000
    });
    if (created.status !== 0) throw new Error(`cell:new failed\n${created.stdout}\n${created.stderr}`);
    // A copy carries the lockfile, not `node_modules`; the UI mode needs a
    // launcher that can actually build and start the copied cell.
    const installed = spawnSync("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], {
      cwd: cell,
      encoding: "utf8",
      timeout: 180_000
    });
    if (installed.status !== 0) throw new Error(`pnpm install failed\n${installed.stdout}\n${installed.stderr}`);
    prepareCell(cell, fakePort);
    child = spawn(process.execPath, ["start.js"], {
      cwd: cell,
      env: {
        ...process.env,
        SOFTLET_CONFIG_HOME: join(parent, "config-home"),
        DEEPSEEK_API_KEY: "probe-key"
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true
    });
  } else {
    mkdirSync(join(cell, "data"), { recursive: true });
    writeFileSync(
      join(cell, "agent.json"),
      `${JSON.stringify(
        {
          format: MANIFEST_FORMAT,
          id: "11111111-1111-4111-8111-111111111111",
          name: "probe",
          runtime: { entry: "dist/cell-host/main.js" }
        },
        null,
        2
      )}\n`
    );
    prepareCell(cell, fakePort);
    child = spawn(process.execPath, [join(ROOT, "dist", "cell-host", "main.js")], {
      cwd: cell,
      env: {
        ...process.env,
        SOFTLET_CELL_ROOT: cell,
        // The probe owns this temp cell the way the launcher owns a real one,
        // so the host reports its address in `.softlet/run.json` for the probe
        // to read; a hand-started host leaves that file alone.
        SOFTLET_LAUNCHER: "1",
        SOFTLET_HOME: join(cell, "data"),
        SOFTLET_CONFIG_HOME: join(cell, ".config-home"),
        DEEPSEEK_API_KEY: "probe-key",
        PORT: "0"
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true
    });
  }
  child.stdout?.on("data", (chunk) => (output += String(chunk)));
  child.stderr?.on("data", (chunk) => (output += String(chunk)));
  const port = await waitForPort(cell, child, () => output, ui ? 120_000 : 20_000);

  const config = (await (await fetch(`http://127.0.0.1:${port}/api/config`)).json()) as {
    actualPort?: number;
    port?: number;
    contextWindow?: number;
  };
  check(config.actualPort === port, `config: listening on ${port}`);
  check(config.port === port, "config: the port is pinned in config.json");
  const manifestFile = JSON.parse(readFileSync(join(cell, "agent.json"), "utf8")) as {
    runtime?: { port?: number };
    model?: unknown;
  };
  check(manifestFile.runtime?.port === undefined, "config: agent.json keeps no port");
  check(manifestFile.model === undefined, "config: agent.json keeps no model");

  // 1. A text turn.
  const turn = await chat(port, "ping");
  const text = turn.events.filter((event) => event.type === "text").map((event) => String(event.text)).join("");
  check(text === "probe ok", `chat: streamed text "${text}"`);
  const usage = turn.events.find((event) => event.type === "usage") as
    | { total?: number; cacheRead?: number; reasoning?: number; input?: number }
    | undefined;
  check(usage !== undefined, "chat: a usage event arrived");
  check(usage?.total === 14, `chat: usage total is ${String(usage?.total)}`);
  check(usage?.cacheRead === 0, "chat: cache bucket is reported (0 here)");
  check(turn.events.find((event) => event.type === "done")?.status === "completed", "chat: turn completed");

  // 1b. The blocks a session installs are announced while the turn runs: they
  // are written before the first request, so a page would otherwise see the
  // loading turn only after the answer arrived.
  const loads = turn.events
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => event.type === "context" && event.mode === "load");
  const firstText = turn.events.findIndex((event) => event.type === "text");
  const blocks = loads.map(({ event }) => String(event.block));
  check(blocks.includes("cell_identity"), `blocks: the loading turn is announced live (${blocks.join(", ")})`);
  check(
    loads.every(({ index }) => firstText === -1 || index < firstText),
    "blocks: loads are announced before the model's first token"
  );
  // The frozen prompt is a row of that same loading turn, and it sits above the
  // blocks — the order the history projection keeps.
  check(blocks[0] === "system_prompt", `blocks: the frozen prompt is announced first (${blocks.join(", ")})`);
  check(loads[0]?.event.title === "系统提示词", "blocks: the prompt row carries its own title");

  // 1b. Sessions run independently: two slow turns overlap, the same session
  // refuses a second one, and each history stays its own.
  const sessionA = await newSession(port, "probe-a");
  const sessionB = await newSession(port, "probe-b");
  const slowA = chat(port, `${PROMPTS.slow} A`, { session: sessionA });
  const slowB = chat(port, `${PROMPTS.slow} B`, { session: sessionB });
  await delay(300);
  const running = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as {
    runningSessions?: unknown;
    turns?: unknown;
  };
  check(
    Array.isArray(running.runningSessions) && running.runningSessions.length === 2,
    `sessions: two turns run at once (${JSON.stringify(running.runningSessions)})`
  );
  check(Array.isArray(running.turns) && running.turns.length === 2, "sessions: health names both turns");
  const busy = await fetch(`http://127.0.0.1:${port}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "second", session: sessionA })
  });
  check(busy.status === 409, `sessions: the same session is refused while busy (${busy.status})`);
  const [turnA, turnB] = await Promise.all([slowA, slowB]);
  check(turnA.events.find((event) => event.type === "done")?.status === "completed", "sessions: first turn completed");
  check(turnB.events.find((event) => event.type === "done")?.status === "completed", "sessions: second turn completed");
  const historyA = await historyOf(port, sessionA);
  const historyB = await historyOf(port, sessionB);
  const textA = historyItemsOf(historyA).map((message) => String(message.text ?? "")).join("\n");
  const textB = historyItemsOf(historyB).map((message) => String(message.text ?? "")).join("\n");
  check(textA.includes(`${PROMPTS.slow} A`), "sessions: A keeps its own prompt");
  check(textB.includes(`${PROMPTS.slow} B`), "sessions: B keeps its own prompt");
  check(!textA.includes(`${PROMPTS.slow} B`), "sessions: A does not see B");
  check(historyA.hasMore === false, "sessions: history reports no hidden tail");

  // 2. A shell turn: the kernel runs a real command and streams its output.
  const ticks = await chat(port, PROMPTS.ticks);
  const toolEvents = ticks.events.filter((event) => event.type === "tool");
  const callAt = toolEvents.findIndex((event) => event.phase === "call" && event.name === "shell");
  const outputAt = toolEvents.findIndex((event) => event.phase === "output");
  const resultAt = toolEvents.findIndex((event) => event.phase === "result");
  const live = toolEvents.filter((event) => event.phase === "output").map((event) => String(event.text ?? "")).join("");
  check(callAt >= 0, "tool: the shell call reached the stream");
  check(live.includes("tick-1"), `tool: live output streamed (${live.trim().slice(0, 40)})`);
  check(outputAt >= 0 && resultAt > outputAt, "tool: output arrived before the result");

  // 3. An image turn: the picture is admitted once and rendered from the store.
  const image = await chat(port, PROMPTS.image);
  const imageResult = image.events.filter((event) => event.type === "tool" && event.phase === "result").at(-1) as
    | { preview?: string; image?: { id?: string; mediaType?: string }; sourcePath?: string }
    | undefined;
  check(imageResult?.preview?.includes("图片") === true, `image: described as ${String(imageResult?.preview)}`);
  check(imageResult?.sourcePath === "probe-dot.png", "image: the row names the source file");
  const imageId = imageResult?.image?.id;
  check(typeof imageId === "string" && imageId.startsWith("sha256:"), "image: the result carries a content id");
  if (typeof imageId === "string") {
    const served = await fetch(`http://127.0.0.1:${port}/api/attachment/${encodeURIComponent(imageId)}`);
    check(served.ok && served.headers.get("content-type") === "image/webp", "image: the store serves the normalized bytes");
    await served.arrayBuffer();
  }

  const imageRequest = requests.at(-1) ?? "";
  const encoded = imageRequest.match(/data:image\/webp;base64,[A-Za-z0-9+/=]+/)?.[0];
  check(
    encoded !== undefined && imageRequest.includes("image_url"),
    "image: the model request carries the picture as an image_url part"
  );

  // Reading the same file again yields the same object, which is what keeps a
  // later request byte-identical.
  const again = await chat(port, PROMPTS.image);
  const againResult = again.events.filter((event) => event.type === "tool" && event.phase === "result").at(-1) as
    | { image?: { id?: string } }
    | undefined;
  check(againResult?.image?.id === imageId, "image: a second read resolves to the same attachment");
  const againEncoded = (requests.at(-1) ?? "").match(/data:image\/webp;base64,[A-Za-z0-9+/=]+/)?.[0];
  check(againEncoded === encoded, "image: both requests send byte-identical image data");

  // 3b. A reader's upload enters the same store and the same request path.
  const upload = await fetch(`http://127.0.0.1:${port}/api/attach?name=upload.png`, { method: "POST", body: PNG });
  check(upload.ok, "upload: the reader's picture is admitted");
  const uploaded = (await upload.json()) as { image?: { id?: string } };
  check(typeof uploaded.image?.id === "string", "upload: the reply is a durable reference");
  if (typeof uploaded.image?.id === "string") {
    const turnWithPicture = await chat(port, "贴了一张图", { images: [uploaded.image.id] });
    const text = turnWithPicture.events.filter((event) => event.type === "text").map((event) => String(event.text)).join("");
    check(text === "probe ok", "upload: the turn ran with the picture attached");
    // The turn's own message, not an earlier one: the prompt has to carry the
    // picture the reader attached, or the model reads the caption blind.
    const sent = lastUserParts(requests.at(-1) ?? "");
    const sentUrl = sent.map((part) => asRecord(part.image_url).url).find((url) => typeof url === "string");
    check(
      sent.some((part) => part.type === "text" && part.text === "贴了一张图") &&
        typeof sentUrl === "string" &&
        sentUrl.startsWith("data:image/webp;base64,"),
      "upload: the prompt itself carries the picture, not only the history"
    );
    const historyWithPicture = (await (await fetch(`http://127.0.0.1:${port}/api/history`)).json()) as HistoryBody;
    const said = [...historyItemsOf(historyWithPicture)].reverse().find((item) => item.kind === "user");
    check(Array.isArray(said?.images), "upload: the transcript keeps the attached picture");
  }

  // 3c. The system prompt carries only the reading rules. Identity, the project
  // conventions and the tool catalog are context blocks in the history, so an
  // AGENTS.md edit never reaches the request prefix (ADR-77ZHF4WP).
  const systemOf = (body: string): string => {
    try {
      const messages = (JSON.parse(body) as { messages?: Array<{ role?: string; content?: unknown }> }).messages ?? [];
      const system = messages.find((message) => message.role === "system");
      return typeof system?.content === "string" ? system.content : "";
    } catch {
      return "";
    }
  };
  const userTextsOf = (body: string): string[] => {
    try {
      const messages = (JSON.parse(body) as { messages?: Array<{ role?: string; content?: unknown }> }).messages ?? [];
      return messages
        .filter((message) => message.role === "user" && typeof message.content === "string")
        .map((message) => message.content as string);
    } catch {
      return [];
    }
  };
  const frozenSystem = systemOf(requests.at(-1) ?? "");
  check(
    frozenSystem.includes("<context_blocks>") && frozenSystem.includes("<rules>"),
    "prompt: the system message is the reading rule"
  );
  const loaded = userTextsOf(requests.at(-1) ?? "");
  const identityAt = loaded.findIndex((text) => text.includes("<softlet:cell_identity>"));
  const projectAt = loaded.findIndex((text) => text.includes("<softlet:project_instructions>"));
  const catalogAt = loaded.findIndex((text) => text.includes("<softlet:tool_catalog>"));
  check(identityAt === 0, "blocks: identity is the first thing the model reads");
  check(
    identityAt >= 0 && projectAt > identityAt && catalogAt > projectAt,
    "blocks: identity, conventions and catalog load in that order"
  );
  appendFileSync(join(cell, "AGENTS.md"), "\n\nprobe: extra instruction\n");
  const afterEdit = await chat(port, "ping again");
  check(systemOf(requests.at(-1) ?? "") === frozenSystem, "prompt: the frozen text survives the edit");
  check(
    afterEdit.events.some(
      (event) => event.type === "context" && event.block === "project_instructions" && event.mode === "update"
    ),
    "blocks: the change reaches the page while the turn runs"
  );
  const updatesOf = (body: string): number =>
    userTextsOf(body).filter((text) => text.includes('<softlet:update kind="project_instructions">')).length;
  check(
    userTextsOf(requests.at(-1) ?? "").some((text) => text.includes("probe: extra instruction")),
    "blocks: an edited AGENTS.md carries its new text"
  );
  check(updatesOf(requests.at(-1) ?? "") === 1, "blocks: the change arrives as an update block");
  check(
    !(requests.at(-1) ?? "").includes("<softlet:interjection>\n<softlet:update"),
    "blocks: an update is not nested inside an interjection"
  );
  await chat(port, "ping once more");
  check(updatesOf(requests.at(-1) ?? "") === 1, "blocks: an unchanged file is not sent again");

  // 3d. A message typed mid-turn is admitted, not run: the turn keeps its
  // socket and the sentence rides the next request.
  const steeringTurn = chat(port, PROMPTS.steer);
  await delay(400);
  const steered = await fetch(`http://127.0.0.1:${port}/api/steer`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "steer marker please" })
  });
  const steeredBody = (await steered.json()) as { steered?: boolean; turnId?: string };
  check(steered.status === 202 && steeredBody.steered === true, "steer: the running turn admits a message");
  const steering = await steeringTurn;
  const steerAt = steering.events.findIndex(
    (event) => event.type === "steer" && event.text === "steer marker please"
  );
  const steerResultAt = steering.events
    .map((event) => event.type === "tool" && event.phase === "result")
    .lastIndexOf(true);
  check(
    steerAt > steerResultAt,
    "steer: the page is told at the request boundary, after the old request's last result"
  );
  const wire = requests.at(-1) ?? "";
  check(
    wire.includes("<softlet:interjection>") && wire.includes("steer marker please"),
    "steer: the sentence rides the next request"
  );
  const afterSteer = (await (await fetch(`http://127.0.0.1:${port}/api/history`)).json()) as HistoryBody;
  const steeredRow = historyItemsOf(afterSteer).find(
    (item) => item.kind === "user" && item.text === "steer marker please"
  );
  check(steeredRow?.steered === true, "steer: the transcript keeps it as its own row");
  check(steeredRow?.read === true, "steer: the sentence a request carried is marked read");

  // 3d'. Delivered while the model is already writing: no request follows, so
  // the log must not claim the model read it.
  const lateTurn = chat(port, `${PROMPTS.slow} unread`);
  await delay(600);
  const late = await fetch(`http://127.0.0.1:${port}/api/steer`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "unread sentence" })
  });
  check(late.status === 202, "steer: a turn that is already answering still admits a message");
  await lateTurn;
  const afterLate = (await (await fetch(`http://127.0.0.1:${port}/api/history`)).json()) as HistoryBody;
  const lateRow = historyItemsOf(afterLate).find(
    (item) => item.kind === "user" && item.text === "unread sentence"
  );
  check(lateRow?.steered === true && lateRow?.read === false, "steer: a sentence no request read is marked unread");
  check(!(requests.at(-1) ?? "").includes("unread sentence"), "steer: the ended turn never carried it");
  const idle = await fetch(`http://127.0.0.1:${port}/api/steer`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "nobody is running" })
  });
  check(idle.status === 409, "steer: with no turn running it is refused, not queued");

  // A sentence rides the request after the one it arrived during, so history
  // must show it after that request's tool output — the model reads the past it
  // actually had, and the next prompt stays an extension of the last one.
  await chat(port, "after the steer");
  const rewound = requests.at(-1) ?? "";
  check(
    rewound.indexOf("steer marker please") > rewound.indexOf("steer-done"),
    "steer: history keeps the order the model actually read"
  );

  // 3d''. A page that is not the sender follows the turn on the session stream:
  // one sync frame with the delta, then the same events, and the stream ends
  // with the turn. The cursor asks only for what the page does not have.
  const followSession = await currentSessionOf(port);
  const beforeFollow = await historyOf(port, followSession);
  const followTurn = chat(port, `${PROMPTS.slow} followed`, { session: followSession });
  await delay(400);
  const followed = await followStream(port, followSession, beforeFollow.cursor);
  await followTurn;
  check(followed.ended, "follow: the stream closes when the turn ends");
  check(followed.sync?.running === true, "follow: the sync frame says a turn is running");
  check(
    followed.frames.some((frame) => frame.type === "done"),
    "follow: the follower sees the turn's events, not only a snapshot"
  );
  const beforeBody = historyItemsOf(beforeFollow);
  const beforeHead = (beforeFollow.head ?? []).length;
  const delta = await historyOf(port, followSession, beforeFollow.cursor);
  const full = await historyOf(port, followSession);
  const merged = [
    ...(delta.head ?? []),
    ...beforeBody.slice(beforeHead).slice(0, delta.prefix ?? 0),
    ...(delta.items ?? [])
  ];
  check((delta.prefix ?? 0) > 0, "history: a cursor reuses the completed turns the caller has");
  check(
    JSON.stringify(merged) === JSON.stringify(historyItemsOf(full)),
    "history: the delta merges into the whole transcript"
  );
  check(
    (delta.items ?? []).length < historyItemsOf(full).length,
    "history: a cursor sends only the tail, not the whole transcript"
  );
  const packed = await encodedGet(port, `/api/history?session=${encodeURIComponent(followSession)}`);
  check(packed.encoding === "gzip", `history: a caller that accepts gzip gets it compressed (${String(packed.encoding)})`);
  check(packed.bytes < JSON.stringify(full).length, "history: the compressed answer is smaller on the wire");

  // 3e. A job that outlives its turn is reported on the next one: no wakeup, no
  // polling, and the notice is logged once.
  await chat(port, PROMPTS.notify);
  await delay(1200);
  await chat(port, "after the job");
  const eventsIn = (body: string): number =>
    userTextsOf(body).filter((text) => text.includes('<softlet:event kind="job">')).length;
  check(eventsIn(requests.at(-1) ?? "") === 1, "job notice: a finished job reaches the next request");
  check((requests.at(-1) ?? "").includes("late-job-output"), "job notice: it carries the output tail");
  await chat(port, "one more time");
  check(eventsIn(requests.at(-1) ?? "") === 1, "job notice: it is not sent twice");

  // 4. A job turn: start, then read by id, both through the model.
  const jobs = await chat(port, PROMPTS.job);
  const jobEvents = jobs.events.filter((event) => event.type === "tool");
  const jobStart = jobEvents.find((event) => event.phase === "call" && event.name === "job") as
    | { arguments?: { action?: string } }
    | undefined;
  check(jobStart?.arguments?.action === "start", "job: the model started a background task");
  const jobPreview = jobEvents.filter((event) => event.phase === "result").map((event) => String(event.preview ?? "")).join("");
  check(jobPreview.includes("job-1"), "job: waiting for it by id returned its output");

  const roster = (await (await fetch(`http://127.0.0.1:${port}/api/jobs`)).json()) as {
    foregroundSeconds?: number;
    jobs?: Array<{ id: string; sessionId: string; status: string }>;
  };
  check(roster.foregroundSeconds === 60, "jobs: the foreground budget is published");
  const listed = roster.jobs?.[0];
  check(listed !== undefined && listed.sessionId.startsWith("sess-"), "jobs: the roster carries its session");
  const jobOutput = listed === undefined
    ? undefined
    : ((await (await fetch(`http://127.0.0.1:${port}/api/jobs/output?id=${encodeURIComponent(listed.id)}`)).json()) as {
        text?: string;
        bytes?: number;
      });
  check(jobOutput?.text?.includes("job-") === true, "jobs: the log is readable from the page");

  const history = (await (await fetch(`http://127.0.0.1:${port}/api/history`)).json()) as HistoryBody;
  const recorded = historyItemsOf(history).find((item) => item.kind === "usage") as
    | { total?: number; model?: string }
    | undefined;
  check(recorded?.total === 14, "history: the usage sample was persisted");
  check(recorded?.model === "probe", "history: the sample names the model");

  // 5. Every open turn is restored after a crash, not just the current one.
  // Two slow turns are in flight when the process dies; the next generation
  // has to resume both. This is the all-session rule, not a "last active" pick.
  if (!ui) {
    const resumeA = await newSession(port, "resume-a");
    const resumeB = await newSession(port, "resume-b");
    const pendingA = chat(port, `${PROMPTS.slow} resume A`, { session: resumeA }).catch(() => undefined);
    const pendingB = chat(port, `${PROMPTS.slow} resume B`, { session: resumeB }).catch(() => undefined);
    await delay(300);
    const running = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as {
      runningSessions?: unknown;
    };
    check(
      Array.isArray(running.runningSessions) && running.runningSessions.length === 2,
      "resume: both sessions are running before the crash"
    );

    const old = child;
    if (old !== undefined) {
      stopGroup(old);
      const deadline = Date.now() + 3000;
      while (old.exitCode === null && Date.now() < deadline) await delay(50);
    }

    const entry = join(ROOT, "dist", "cell-host", "main.js");
    child = spawn(process.execPath, [entry], {
      cwd: cell,
      env: {
        ...process.env,
        SOFTLET_CELL_ROOT: cell,
        // The probe owns this temp cell the way the launcher owns a real one,
        // so the host reports its address in `.softlet/run.json` for the probe
        // to read; a hand-started host leaves that file alone.
        SOFTLET_LAUNCHER: "1",
        SOFTLET_HOME: join(cell, "data"),
        SOFTLET_CONFIG_HOME: join(cell, ".config-home"),
        DEEPSEEK_API_KEY: "probe-key",
        PORT: "0"
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true
    });
    child.stdout?.on("data", (chunk) => (output += String(chunk)));
    child.stderr?.on("data", (chunk) => (output += String(chunk)));
    const restartedPort = await waitForPort(cell, child, () => output, 20_000, child.pid);
    await delay(6500);
    const resumedA = await historyOf(restartedPort, resumeA);
    const resumedB = await historyOf(restartedPort, resumeB);
    const noticed = (body: HistoryBody): boolean =>
      historyItemsOf(body).some(
        (message) => message.kind === "notice" && String(message.text ?? "").includes("宿主进程意外退出")
      );
    check(noticed(resumedA), "resume: session A continued after the crash");
    check(noticed(resumedB), "resume: session B continued after the crash");
    await Promise.allSettled([pendingA, pendingB]);

  }

  if (ui) {
    const cdpUrl = process.env.CDP_URL ?? "http://127.0.0.1:9222";
    let reachable = false;
    try {
      reachable = (await fetch(`${cdpUrl.replace(/\/+$/, "")}/json/version`, { signal: AbortSignal.timeout(1500) })).ok;
    } catch {
      reachable = false;
    }
    if (!reachable) {
      steps.push(`ui: skipped (no CDP at ${cdpUrl})`);
    } else {
      const page = await connectCdp(cdpUrl, `http://127.0.0.1:${port}`);
      try {
        await page.waitFor("document.querySelector('.cell-ball')");
        await page.waitFor("document.querySelector('.cell-usage')");
        const cells = await page.evaluate<number>("document.querySelectorAll('.cell-usage-cell').length");
        check(cells === 3, `ui: the footer shows 3 readings (${cells})`);
        const total = await page.evaluate<string>(
          "document.querySelector('.cell-usage-cell:last-child .cell-usage-value').textContent"
        );
        check(total.trim() !== "", `ui: the footer shows a total (${total})`);

        await page.click(".cell-ball");
        await page.waitFor("!document.querySelector('.cell-panel').hidden");
        await page.click(".cell-usage-row");
        await page.waitFor("document.querySelector('.cell-usage-pop')");
        check(true, "ui: the breakdown opens as a bubble");
        await page.evaluate("document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))");
        await page.waitFor("!document.querySelector('.cell-usage-pop')");

        // The panel keeps one size across tabs. Its position is computed from
        // the geometry, so a content-sized panel would drift away from the ball.
        const panelHeight = await page.evaluate<number>(
          "document.querySelector('.cell-panel').getBoundingClientRect().height"
        );
        for (const tab of ["sessions", "jobs", "settings", "chat"]) {
          await page.click(`#cell-tab-${tab}`);
          const height = await page.evaluate<number>(
            "document.querySelector('.cell-panel').getBoundingClientRect().height"
          );
          check(Math.abs(height - panelHeight) < 1, `ui: the panel keeps its size on the ${tab} tab (${height} vs ${panelHeight})`);
        }

        await page.click("#cell-tab-jobs");
        await page.waitFor("document.querySelector('.job')");
        const jobText = await page.evaluate<string>("document.querySelector('.job').textContent");
        check(jobText.includes("job-"), "ui: the jobs tab lists the background task");
        await page.click(".job-main");
        await page.waitFor("document.querySelector('.job-log')");
        await page.waitFor("document.querySelector('.job-log').textContent.includes('job-')");
        check(true, "ui: the expanded job shows its log tail");
        await page.click("#cell-tab-chat");

        // Open every turn and row so the image row is in the document.
        await page.evaluate("document.querySelectorAll('.turn-head').forEach((node) => node.click())");
        await page.waitFor("document.querySelector('.turn-rows')");
        await page.evaluate("document.querySelectorAll('.row-head').forEach((node) => node.click())");
        await page.waitFor("document.querySelector('.row-image')");
        await page.waitFor("document.querySelector('.row-image').naturalWidth > 0");
        check(true, "ui: the image row loaded through /api/attachment");

        // Apply: the page says it is stale and waits for the reader. A no-op
        // build swaps nothing, so the copy gets one real source change first.
        appendFileSync(join(cell, "packages", "cell-host", "src", "title.ts"), "\n// probe change 1\n");
        check((await post(port, "/api/apply")) === 200, "apply: rebuilt");
        await page.waitFor("document.querySelector('.cell-stale')", 40_000);
        check(true, "ui: rebuild marks the page stale");
        await page.click(".cell-stale .cell-button");
        await page.waitFor("!document.querySelector('.cell-stale')", 30_000);
        check(true, "ui: updating clears the stale prompt");

        // Hot replacement: the settings button rebuilds and swaps the serving
        // generation without dropping the connection; the page never reloads
        // itself, it only asks the reader to refresh once the revision moves.
        const errorsBeforeApply = page.errors.length;
        appendFileSync(join(cell, "packages", "cell-host", "src", "title.ts"), "\n// probe change 2\n");
        await page.click("#cell-tab-settings");
        await page.waitFor("document.querySelector('.cell-settings')");
        await page.evaluate(
          "(() => { const button = [...document.querySelectorAll('.cell-settings button')].find((node) => node.textContent.includes('重建并热替换')); if (button === undefined) throw new Error('no apply button'); button.click(); return true; })()"
        );
        await page.waitFor("document.querySelector('.cell-stale')?.textContent.includes('界面已更新')", 40_000);
        check(true, "ui: hot replacement asks for a refresh without a restart");
        const after = page.errors.slice(errorsBeforeApply);
        check(after.length === 0, `ui: hot replacement logged no console errors (${after.slice(0, 2).join(" | ")})`);
      } finally {
        page.close();
      }
    }
  }
} finally {
  stopGroup(child);
  await delay(200);
  fake.close();
  rmSync(parent, { recursive: true, force: true });
}

for (const step of steps) console.log(`ok   ${step}`);
if (problems.length === 0) {
  console.log("probe ok");
  process.exit(0);
}
for (const problem of problems) console.error(`FAIL ${problem}`);
process.exit(1);
