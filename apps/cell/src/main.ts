/**
 * The cell host: a fixed shell (chat + preview) around one editable app.
 *
 * The shell and the agent loop are core; `app/` is the software and the only
 * thing the C2 tools may write. Every turn that writes is a growth
 * transaction: a candidate generation is checked, then `app/current` moves.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createSession, currentSession, deleteSession, listSessions, selectSession, type SessionRecord } from "@softlet/session";
import { CellRunner, type CellProfile } from "./runner.js";
import { CellStore } from "./transaction.js";

type Manifest = {
  manifestVersion?: number;
  name: string;
  version?: string;
  core?: { version?: string; hash?: string };
  app?: { root?: string };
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

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(ROOT, "agent.json"), "utf8")) as Manifest;
const shellRoot = join(ROOT, "core", "shell");
const dataDir = process.env.SOFTLET_HOME ?? join(ROOT, "data");
const port = Number(process.env.PORT ?? manifest.runtime?.port ?? 4319);
let session = currentSession(dataDir, manifest.name);

const store = new CellStore(ROOT);
/** The check harness boots a candidate directly instead of through `current`. */
const pinnedAppRoot = process.env.SOFTLET_APP_ROOT;
const recovery = pinnedAppRoot === undefined ? store.recover() : [];
const defaultCoreStatus = store.verifyCore();

const profile: CellProfile = {
  baseURL: manifest.model?.baseURL ?? "https://api.deepseek.com",
  model: manifest.model?.model ?? "deepseek-flash",
  reasoning: manifest.model?.reasoning ?? "auto",
  ...(manifest.model?.temperature === undefined ? {} : { temperature: manifest.model.temperature }),
  ...(manifest.model?.maxOutputTokens === undefined ? {} : { maxOutputTokens: manifest.model.maxOutputTokens })
};

const apiKey = readApiKey();
const runner = new CellRunner({ name: manifest.name, apiKey, profile });
let busy = false;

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

function appRoot(): string | undefined {
  return pinnedAppRoot ?? store.currentDir();
}

function staticFile(root: string, pathname: string, fallback = "index.html"): string | undefined {
  const relative = normalize(pathname === "/" ? fallback : pathname.replace(/^\/+/, ""));
  const target = resolve(join(root, relative));
  if (target !== resolve(root) && !target.startsWith(resolve(root) + sep)) return undefined;
  if (existsSync(target) && statSync(target).isFile()) return target;
  const index = join(root, fallback);
  if (existsSync(index)) return index;
  return undefined;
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

function transactionPayload(outcome: {
  ok: boolean;
  generation: number;
  previous?: number;
  checks: Array<{ name: string; ok: boolean; detail?: string }>;
  error?: string;
}): Record<string, unknown> {
  return {
    type: "transaction",
    status: outcome.ok ? "committed" : "rejected",
    generation: outcome.generation,
    previous: outcome.previous,
    checks: outcome.checks.map((check) => ({ name: check.name, ok: check.ok, detail: check.detail })),
    error: outcome.error
  };
}

async function chat(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!runner.ready) throw new HttpError(503, "no_api_key");
  if (busy) throw new HttpError(409, "another_turn_is_running");

  const core = store.verifyCore();
  if (core === "mismatch") throw new HttpError(409, "core_changed");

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

  const candidate = store.begin();
  try {
    const result = await runner.run(text, { session, appRoot: candidate.dir, emit, signal: abort.signal });
    if (!result.changed) {
      store.discard(candidate);
      emit({ type: "transaction", status: "unchanged", generation: candidate.generation });
    } else {
      const outcome = await store.commit(candidate);
      emit(transactionPayload(outcome));
      session.append(outcome.ok ? "transaction/commit" : "transaction/reject", {
        generation: outcome.generation,
        previous: outcome.previous ?? null,
        error: outcome.error ?? null,
        checks: outcome.checks
      });
      if (outcome.ok) {
        emit({ type: "app/changed", generation: outcome.generation });
      } else {
        session.append("message/notice", { text: `上一轮改动未生效：${outcome.error ?? "检查未通过"}` });
      }
    }
  } catch (error) {
    store.discard(candidate);
    emit({ type: "error", error: error instanceof Error ? error.message : String(error) });
  } finally {
    busy = false;
    if (!res.writableEnded) res.end();
  }
}

type HistoryItem = Record<string, unknown>;

function historyItem(record: SessionRecord): HistoryItem | undefined {
  switch (record.type) {
    case "turn/user":
      return typeof record.data.text === "string" && record.data.text !== ""
        ? { kind: "user", text: record.data.text }
        : undefined;
    case "turn/assistant":
      return typeof record.data.text === "string" && record.data.text !== ""
        ? { kind: "assistant", text: record.data.text }
        : undefined;
    case "tool/call":
      return {
        kind: "tool",
        phase: "call",
        name: typeof record.data.name === "string" ? record.data.name : "tool",
        arguments: record.data.arguments ?? {}
      };
    case "tool/result":
      return {
        kind: "tool",
        phase: "result",
        name: typeof record.data.name === "string" ? record.data.name : "tool",
        ok: record.data.ok === true,
        preview: typeof record.data.preview === "string" ? record.data.preview : ""
      };
    case "transaction/reject":
      return { kind: "transaction", ok: false, error: record.data.error ?? null, generation: record.data.generation ?? null };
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
      tools: ["read", "write", "edit", "shell"],
      generation: store.currentGeneration() ?? null,
      core: store.verifyCore(),
      transaction: "on"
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

  if (req.method === "GET" && url.pathname === "/api/transactions") {
    send(res, 200, {
      cell: manifest.name,
      current: store.currentGeneration() ?? null,
      generations: store.generations(),
      core: store.verifyCore(),
      records: store.records(50).reverse()
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/rollback") {
    if (busy) throw new HttpError(409, "another_turn_is_running");
    if (store.verifyCore() === "mismatch") throw new HttpError(409, "core_changed");
    const body = await readJson(req);
    const to = body?.to;
    if (to !== undefined && (typeof to !== "number" || !Number.isInteger(to))) {
      throw new HttpError(400, "to_must_be_a_generation");
    }
    try {
      const { from, to: target } = store.rollback(to);
      send(res, 200, { ok: true, from, to: target });
    } catch (error) {
      throw new HttpError(409, error instanceof Error ? error.message : String(error));
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/chat") {
    await chat(req, res);
    return;
  }

  if (url.pathname.startsWith("/api/")) throw new HttpError(404, "not_found");

  if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "method_not_allowed");

  if (url.pathname === "/" || url.pathname === "/index.html") {
    serveFile(staticFile(shellRoot, "index.html"), res);
    return;
  }
  if (url.pathname === "/shell.js" || url.pathname === "/shell.css") {
    serveFile(staticFile(shellRoot, url.pathname.slice(1)), res);
    return;
  }
  if (url.pathname === "/app" || url.pathname === "/app/") {
    const root = appRoot();
    serveFile(root === undefined ? undefined : staticFile(root, "index.html"), res);
    return;
  }
  if (url.pathname.startsWith("/app/")) {
    const root = appRoot();
    serveFile(root === undefined ? undefined : staticFile(root, url.pathname.slice("/app/".length)), res);
    return;
  }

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
  console.log(`cell ${manifest.name} on http://127.0.0.1:${actual} (gen ${store.currentGeneration() ?? "none"})`);
  if (!runner.ready) console.warn("model: no API key; chat is disabled until DEEPSEEK_API_KEY is set");
  if (defaultCoreStatus === "mismatch") console.warn("core: hash mismatch; growth is disabled");
  if (defaultCoreStatus === "unrecorded") console.warn("core: no recorded hash; growth is unverified");
  if (recovery.length > 0) console.warn(`recovered: ${recovery.join(", ")}`);
});

function shutdown(): void {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
