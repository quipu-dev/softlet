/**
 * The cell host: one HTTP server, one conversation, one editable software.
 *
 * Edits go straight into the cell. The host keeps serving, records the
 * conversation as messages, and lets errors surface; it does not judge whether
 * a change was correct.
 */
import { execFile } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { promisify } from "node:util";
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createSession, currentSession, deleteSession, listSessions, selectSession, type SessionRecord } from "@softlet/session";
import { CellRunner, type CellProfile } from "./runner.js";
import type { ApplyResult } from "./tools.js";

type Manifest = {
  manifestVersion?: number;
  name: string;
  version?: string;
  source?: string;
  out?: string;
  data?: string;
  runtime?: { entry?: string; port?: number };
  model?: {
    provider?: string;
    baseURL?: string;
    model?: string;
    reasoning?: "auto" | "on" | "off";
    temperature?: number;
    maxOutputTokens?: number;
  };
};

// The launcher exports this; `pnpm dev` runs from the cell root, which is the
// same thing.
const CELL_ROOT = process.env.SOFTLET_CELL_ROOT ?? process.cwd();
const manifest = JSON.parse(readFileSync(join(CELL_ROOT, "agent.json"), "utf8")) as Manifest;
// Artifact layout: `<cell>/dist/cell-host/shell`. A source checkout has no
// shell until it is built; `pnpm dev:shell` serves it from Vite instead.
const builtShell = join(CELL_ROOT, "dist", "cell-host", "shell");
const shellRoot =
  process.env.SOFTLET_SHELL_ROOT ?? (existsSync(builtShell) ? builtShell : join(dirname(fileURLToPath(import.meta.url)), "shell"));
const dataDir = process.env.SOFTLET_HOME ?? join(CELL_ROOT, manifest.data ?? "data");
const port = Number(process.env.PORT ?? manifest.runtime?.port ?? 0);
let session = currentSession(dataDir, manifest.name);

const profile: CellProfile = {
  baseURL: manifest.model?.baseURL ?? "https://api.deepseek.com",
  model: manifest.model?.model ?? "deepseek-flash",
  reasoning: manifest.model?.reasoning ?? "auto",
  ...(manifest.model?.temperature === undefined ? {} : { temperature: manifest.model.temperature }),
  ...(manifest.model?.maxOutputTokens === undefined ? {} : { maxOutputTokens: manifest.model.maxOutputTokens })
};

const apiKey = readApiKey();
const tools = ["read", "write", "edit", "shell", "apply"];
const run = promisify(execFile);
/** Bumped after a successful rebuild; the page watches it and reloads. */
let revision = 0;
let busy = false;

/**
 * Rebuild the artifacts through the launcher and report what happened. The
 * running process keeps the old code, so a server change still needs a restart;
 * what this buys is that the *page* can pick up a new shell on demand.
 */
async function applyBuild(): Promise<ApplyResult> {
  try {
    const { stdout, stderr } = await run(process.execPath, [join(CELL_ROOT, "start.js"), "--build-only"], {
      cwd: CELL_ROOT,
      timeout: 180_000,
      maxBuffer: 8 * 1024 * 1024
    });
    revision += 1;
    return { ok: true, revision, log: `${stdout}${stderr}`.slice(-4000) };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; message?: string };
    const log = `${failure.stdout ?? ""}${failure.stderr ?? ""}`.slice(-4000);
    return { ok: false, revision, log: log === "" ? String(failure.message ?? error) : log };
  }
}

const runner = new CellRunner({ name: manifest.name, apiKey, profile, onApply: applyBuild });

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2"
};

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 1_000_000) throw new HttpError(413, "body_too_large");
    chunks.push(buffer);
  }
  if (size === 0) return undefined;
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    throw new HttpError(400, "invalid_json");
  }
}

function staticFile(root: string, pathname: string): string | undefined {
  const relative = normalize(pathname === "/" ? "index.html" : pathname.replace(/^\/+/, ""));
  const target = resolve(join(root, relative));
  if (target !== resolve(root) && !target.startsWith(resolve(root) + sep)) return undefined;
  if (existsSync(target) && statSync(target).isFile()) return target;
  // Hash routing: every unknown path is the shell itself.
  const index = join(root, "index.html");
  return existsSync(index) ? index : undefined;
}

function serveFile(file: string | undefined, res: ServerResponse): void {
  if (file === undefined) {
    send(res, 404, { error: "not_found" });
    return;
  }
  res.writeHead(200, {
    "content-type": CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
    "cache-control": "no-store"
  });
  createReadStream(file).pipe(res);
}

function readApiKey(): string | undefined {
  if (typeof process.env.DEEPSEEK_API_KEY === "string" && process.env.DEEPSEEK_API_KEY !== "") {
    return process.env.DEEPSEEK_API_KEY;
  }
  const file = process.env.SOFTLET_CREDENTIALS ?? join(homedir(), ".config", "softlet", "credentials.env");
  if (!existsSync(file)) return undefined;
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const index = line.indexOf("=");
    if (index <= 0) continue;
    if (line.slice(0, index).trim() !== "DEEPSEEK_API_KEY") continue;
    const value = line.slice(index + 1).trim();
    if (value !== "") return value;
  }
  return undefined;
}

async function chat(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!runner.ready) throw new HttpError(503, "no_api_key");
  if (busy) throw new HttpError(409, "another_turn_is_running");

  const body = await readJson(req);
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  if (text === "") throw new HttpError(400, "text_required");

  busy = true;
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no"
  });
  res.write("retry: 1500\n\n");
  const abort = new AbortController();
  res.on("close", () => abort.abort());
  const emit = (event: Record<string, unknown>): void => {
    if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  try {
    await runner.run(text, { session, cellRoot: CELL_ROOT, emit, signal: abort.signal });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The turn's failure has to be visible outside the browser too.
    console.warn(`[cell] turn aborted: ${message}`);
    session.append("message/notice", { text: `这一轮中止：${message}` });
    emit({ type: "error", error: message });
  } finally {
    busy = false;
    if (!res.writableEnded) res.end();
  }
}

type HistoryItem = Record<string, unknown>;

function historyItem(record: SessionRecord): HistoryItem | undefined {
  const time = record.time;
  switch (record.type) {
    case "turn/user":
      return typeof record.data.text === "string" && record.data.text !== ""
        ? { kind: "user", text: record.data.text, time }
        : undefined;
    case "turn/assistant":
      return typeof record.data.text === "string" && record.data.text !== ""
        ? { kind: "assistant", text: record.data.text, time }
        : undefined;
    case "tool/call":
      return {
        kind: "tool",
        phase: "call",
        name: typeof record.data.name === "string" ? record.data.name : "tool",
        arguments: record.data.arguments ?? {},
        time
      };
    case "tool/result":
      return {
        kind: "tool",
        phase: "result",
        name: typeof record.data.name === "string" ? record.data.name : "tool",
        ok: record.data.ok === true,
        preview: typeof record.data.preview === "string" ? record.data.preview : "",
        time
      };
    case "message/notice":
      return { kind: "notice", text: typeof record.data.text === "string" ? record.data.text : "", time };
    case "usage":
      return {
        kind: "usage",
        input: typeof record.data.input === "number" ? record.data.input : undefined,
        output: typeof record.data.output === "number" ? record.data.output : undefined,
        time
      };
    default:
      return undefined;
  }
}

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");

  if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/api/health")) {
    send(res, 200, {
      ok: true,
      cell: manifest.name,
      version: manifest.version ?? "0.1.0",
      planner: runner.ready ? "ai" : "none",
      model: runner.ready ? profile.model : undefined,
      key: apiKey === undefined ? "missing" : "configured",
      tools,
      revision
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/config") {
    send(res, 200, {
      name: manifest.name,
      version: manifest.version ?? "0.1.0",
      model: profile.model,
      baseURL: profile.baseURL,
      reasoning: profile.reasoning,
      key: apiKey === undefined ? "missing" : "configured",
      dataDir,
      tools,
      revision,
      manifest: "agent.json"
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/history") {
    send(res, 200, {
      cell: manifest.name,
      messages: session.records().map(historyItem).filter((item): item is HistoryItem => item !== undefined)
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/sessions") {
    send(res, 200, { current: session.id, sessions: listSessions(dataDir) });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/sessions") {
    if (busy) throw new HttpError(409, "another_turn_is_running");
    const body = await readJson(req);
    const title = typeof body?.title === "string" ? body.title.trim() : "";
    session = createSession(dataDir, manifest.name);
    if (title !== "") session.append("session/title", { title });
    send(res, 201, { current: session.id });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/sessions/delete") {
    if (busy) throw new HttpError(409, "another_turn_is_running");
    const body = await readJson(req);
    const id = typeof body?.id === "string" ? body.id : "";
    if (id === "") throw new HttpError(400, "id_required");
    try {
      deleteSession(dataDir, id);
      send(res, 200, { ok: true });
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/sessions/select") {
    if (busy) throw new HttpError(409, "another_turn_is_running");
    const body = await readJson(req);
    const id = typeof body?.id === "string" ? body.id : "";
    if (id === "") throw new HttpError(400, "id_required");
    try {
      session = selectSession(dataDir, id);
      send(res, 200, { current: session.id });
    } catch (error) {
      throw new HttpError(404, error instanceof Error ? error.message : String(error));
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/chat") {
    await chat(req, res);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/apply") {
    if (busy) throw new HttpError(409, "another_turn_is_running");
    const result = await applyBuild();
    send(res, result.ok ? 200 : 500, result);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/restart") {
    // Not a recovery channel: the process just leaves, and whoever started it
    // decides what happens next. `node start.js` rebuilds on the way in.
    send(res, 200, { ok: true, note: "exiting; run `node start.js` again" });
    setTimeout(() => process.exit(0), 50);
    return;
  }

  if (url.pathname.startsWith("/api/")) throw new HttpError(404, "not_found");
  if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "method_not_allowed");

  serveFile(staticFile(shellRoot, url.pathname), res);
}

const server: Server = createServer((req, res) => {
  route(req, res).catch((error: unknown) => {
    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof Error ? error.message : String(error);
    if (status >= 500) console.error(`[cell] ${req.method} ${req.url}: ${message}`);
    if (!res.headersSent) send(res, status, { error: message });
    else if (!res.writableEnded) res.end();
  });
});

server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  const actual = typeof address === "object" && address !== null ? address.port : port;
  // The launcher reports `starting`; the running cell reports its real address.
  // Fields it does not own (the restart counter) are carried over.
  const runFile = join(CELL_ROOT, ".softlet", "run.json");
  let previous: Record<string, unknown> = {};
  try {
    previous = JSON.parse(readFileSync(runFile, "utf8")) as Record<string, unknown>;
  } catch {
    previous = {};
  }
  mkdirSync(join(CELL_ROOT, ".softlet"), { recursive: true });
  writeFileSync(
    runFile,
    `${JSON.stringify({ ...previous, state: "listening", pid: process.pid, port: actual, startedAt: new Date().toISOString() }, null, 2)}\n`
  );
  console.log(`cell ${manifest.name} on http://127.0.0.1:${actual}`);
  if (!runner.ready) console.warn("model: no API key; chat is disabled until DEEPSEEK_API_KEY is set");
});

function shutdown(): void {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
