/**
 * Cell boot: the stable layer that stays loaded for the life of the process.
 *
 * It owns the HTTP listener, the port, the shared runtime state (open turns,
 * sessions, jobs), and the build → snapshot → import cycle that hot-swaps the
 * serving generation. Everything with product behaviour — routes, tools, the
 * runner, the kernel and planner — lives in the replaceable `host.js`
 * generation loaded from an immutable artifact snapshot under
 * `.softlet/generations/<n>/`.
 *
 * `apply` rebuilds `dist/`, copies the fresh artifact tree to a new snapshot,
 * imports it (so every module in the graph is new) and swaps the request
 * handler. Old generations stay alive for turns already running in them; the
 * page picks up a rebuilt UI only when the reader refreshes it.
 *
 * This boot file itself is the irreducible base: changing it needs the process
 * to be started again (see docs/hot-reload.md).
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse
} from "node:http";
import { registerHooks } from "node:module";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { ApplyResult, BootApi, HotHost, SharedState } from "./state.js";

const CELL_ROOT = process.env.SOFTLET_CELL_ROOT ?? process.cwd();
const SOFTLET = join(CELL_ROOT, ".softlet");
const GENERATIONS = join(SOFTLET, "generations");
const CONFIG_FILE = join(CELL_ROOT, "config.json");
const RUN_FILE = join(SOFTLET, "run.json");

const shared: SharedState = {
  revision: 0,
  generation: 0,
  sessions: new Map(),
  session: undefined,
  turns: new Map(),
  inboxes: new Map()
};
const bootId = randomUUID();

function fail(message: string): never {
  console.error(`start: ${message}`);
  process.exit(1);
}

function readJsonFile(path: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function readConfigPort(): number | undefined {
  const config = readJsonFile(CONFIG_FILE);
  const port = config?.port;
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535
    ? port
    : undefined;
}

/** First boot pins whatever port the OS gave; later boots read it back. */
function pinPort(port: number): void {
  const config = readJsonFile(CONFIG_FILE) ?? {};
  if (typeof config.port === "number") return;
  const temporary = `${CONFIG_FILE}.tmp-${process.pid}`;
  try {
    writeFileSync(temporary, `${JSON.stringify({ ...config, port }, null, 2)}\n`);
    renameSync(temporary, CONFIG_FILE);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // nothing to clean
    }
    console.warn(`[cell] could not pin port: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function manifestName(): string {
  const manifest = readJsonFile(join(CELL_ROOT, "agent.json"));
  return typeof manifest?.name === "string" && manifest.name !== "" ? manifest.name : "cell";
}

function writeRunState(state: Record<string, unknown>): void {
  if (process.env.SOFTLET_LAUNCHER !== "1") return;
  try {
    const previous = readJsonFile(RUN_FILE) ?? {};
    const next: Record<string, unknown> = { ...previous, ...state };
    if (state.state === "listening") {
      delete next.endedAt;
      delete next.exitCode;
      delete next.signal;
      delete next.error;
    }
    mkdirSync(SOFTLET, { recursive: true });
    writeFileSync(RUN_FILE, `${JSON.stringify(next, null, 2)}\n`);
  } catch (error) {
    console.warn(`[cell] could not write run.json: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Resolve `@softlet/*` imports made by a generation to that generation's own
 * snapshot, not to the live `dist/` that the next build will replace. Relative
 * imports already resolve inside the snapshot; external packages resolve up
 * the tree into the cell's `node_modules`.
 */
const packageEntries = new Map<string, string | undefined>();

function snapshotPackageEntry(genDir: string, name: string): string | undefined {
  const key = `${genDir}\u0000${name}`;
  if (packageEntries.has(key)) return packageEntries.get(key);
  let entry: string | undefined;
  const dir = join(genDir, name);
  const pkg = readJsonFile(join(dir, "package.json"));
  if (pkg !== undefined) {
    const exportsField = pkg.exports;
    let relative: unknown;
    if (typeof exportsField === "string") relative = exportsField;
    else if (exportsField !== null && typeof exportsField === "object" && !Array.isArray(exportsField)) {
      const root = (exportsField as Record<string, unknown>)["."];
      if (typeof root === "string") relative = root;
      else if (root !== null && typeof root === "object" && !Array.isArray(root)) {
        relative = (root as Record<string, unknown>).import;
      }
    }
    if (typeof relative !== "string") relative = pkg.main;
    if (typeof relative === "string") {
      const target = resolve(dir, relative);
      if (existsSync(target)) entry = target;
    }
  }
  const fallback = join(dir, "index.js");
  if (entry === undefined && existsSync(fallback)) entry = fallback;
  packageEntries.set(key, entry);
  return entry;
}

function generationDirOf(parentUrl: string | undefined): string | undefined {
  if (parentUrl === undefined || !parentUrl.startsWith("file:")) return undefined;
  let parentPath: string;
  try {
    parentPath = fileURLToPath(parentUrl.split("?")[0] ?? parentUrl);
  } catch {
    return undefined;
  }
  if (!parentPath.startsWith(GENERATIONS + sep)) return undefined;
  const rest = parentPath.slice(GENERATIONS.length + sep.length);
  const name = rest.split(sep)[0];
  if (name === undefined || name === "") return undefined;
  return join(GENERATIONS, name);
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const genDir = generationDirOf(context.parentURL);
    if (genDir !== undefined && specifier.startsWith("@softlet/")) {
      const name = specifier.slice("@softlet/".length).split("/")[0];
      if (name !== undefined && name !== "") {
        const entry = snapshotPackageEntry(genDir, name);
        if (entry !== undefined) {
          return { url: pathToFileURL(entry).href, shortCircuit: true };
        }
      }
    }
    return nextResolve(specifier, context);
  }
});

/** Copy the freshly built artifact root into a new immutable generation dir. */
function snapshotDist(sequence: number): string {
  const dist = join(CELL_ROOT, "dist");
  if (!existsSync(dist)) throw new Error("dist/ is missing after build");
  const name = String(sequence).padStart(4, "0");
  const dir = join(GENERATIONS, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cpSync(dist, dir, { recursive: true });
  pruneGenerations(sequence);
  return dir;
}

/** Loaded modules keep running from memory; snapshots stay only for lazy imports. */
function pruneGenerations(keepFrom: number): void {
  if (!existsSync(GENERATIONS)) return;
  const cutoff = keepFrom - 4;
  if (cutoff < 1) return;
  for (const entry of readdirSync(GENERATIONS)) {
    const sequence = Number(entry);
    if (!Number.isInteger(sequence) || sequence >= cutoff) continue;
    rmSync(join(GENERATIONS, entry), { recursive: true, force: true });
  }
}

async function loadHost(genDir: string): Promise<HotHost> {
  const entry = join(genDir, "cell-host", "host.js");
  if (!existsSync(entry)) throw new Error("built cell has no host.js");
  const module = (await import(pathToFileURL(entry).href)) as {
    createHost?: (state: SharedState, boot: BootApi) => Promise<HotHost> | HotHost;
  };
  if (typeof module.createHost !== "function") throw new Error("host.js does not export createHost");
  const host = await module.createHost(shared, bootApi);
  if (typeof host?.handle !== "function") throw new Error("createHost returned no handle()");
  return host;
}

let current: HotHost | undefined;
let generationSequence = 0;
let server: Server | undefined;
let actualPort = 0;
let buildController: AbortController | undefined;

function handleRequest(req: IncomingMessage, res: ServerResponse): void {
  const host = current;
  if (host === undefined) {
    res.statusCode = 503;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ error: "starting" }));
    return;
  }
  void host.handle(req, res).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[cell] request failed: ${message}`);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ error: message }));
    } else if (!res.writableEnded) {
      res.end();
    }
  });
}

function startServer(port: number): Promise<Server> {
  return new Promise((done, reject) => {
    const next = createServer(handleRequest);
    const onError = (error: Error): void => {
      next.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      next.off("error", onError);
      done(next);
    };
    next.once("error", onError);
    next.once("listening", onListening);
    next.listen(port, "127.0.0.1");
  });
}

function boundPort(target: Server): number {
  const address = target.address();
  return typeof address === "object" && address !== null ? address.port : 0;
}

const execFileAsync = promisify(execFile);

async function buildAndSwap(): Promise<ApplyResult> {
  const controller = new AbortController();
  buildController = controller;
  let buildLog = "";
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [join(CELL_ROOT, "start.js"), "--build-only"],
      {
        cwd: CELL_ROOT,
        timeout: 180_000,
        maxBuffer: 8 * 1024 * 1024,
        signal: controller.signal
      }
    );
    buildLog = `${stdout}${stderr}`.slice(-4000);
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; message?: string };
    const log = `${failure.stdout ?? ""}${failure.stderr ?? ""}`.slice(-4000);
    return {
      ok: false,
      revision: shared.revision,
      log: log === "" ? String(failure.message ?? error) : log
    };
  } finally {
    if (buildController === controller) buildController = undefined;
  }

  const sequence = ++generationSequence;
  let genDir: string | undefined;
  try {
    genDir = snapshotDist(sequence);
    const next = await loadHost(genDir);
    current = next;
    shared.generation = sequence;
    shared.revision += 1;
    console.log(`[cell] hot-reloaded generation ${sequence} (revision ${shared.revision})`);
    return {
      ok: true,
      revision: shared.revision,
      log: buildLog,
      generation: sequence,
      reloaded: true
    };
  } catch (error) {
    const message = error instanceof Error ? error.stack ?? error.message : String(error);
    if (genDir !== undefined) rmSync(genDir, { recursive: true, force: true });
    console.warn(`[cell] hot reload failed; keeping generation ${shared.generation}: ${message}`);
    return {
      ok: false,
      revision: shared.revision,
      log: `${buildLog}\n[hot-reload] ${message}`.slice(-4000)
    };
  }
}

let buildQueue: Promise<unknown> = Promise.resolve();
function applyBuild(): Promise<ApplyResult> {
  const next = buildQueue.then(buildAndSwap);
  buildQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

async function rebindPort(port: number): Promise<number> {
  if (port === actualPort) return actualPort;
  const next = await startServer(port);
  const old = server;
  server = next;
  actualPort = boundPort(next);
  pinPort(actualPort);
  writeRunState({ state: "listening", pid: process.pid, port: actualPort });
  if (old !== undefined) {
    try {
      old.close();
      old.closeIdleConnections();
    } catch {
      // the old socket is going away anyway
    }
  }
  console.log(`[cell] now listening on http://127.0.0.1:${actualPort}`);
  return actualPort;
}

const bootApi: BootApi = {
  apply: () => applyBuild(),
  rebindPort: (port: number) => rebindPort(port),
  actualPort: () => actualPort,
  bootId
};

async function main(): Promise<void> {
  // A fresh process starts with no live generations; snapshots from a dead
  // process are never reused.
  rmSync(GENERATIONS, { recursive: true, force: true });
  mkdirSync(GENERATIONS, { recursive: true });

  const initial = snapshotDist(++generationSequence);
  try {
    const host = await loadHost(initial);
    current = host;
    shared.generation = generationSequence;
    try {
      await host.recover?.();
    } catch (error) {
      console.warn(`[cell] recover failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  } catch (error) {
    fail(`cannot load generating host: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  }

  const envPort = process.env.PORT;
  const requestedPort =
    envPort !== undefined
      ? Number(envPort)
      : readConfigPort() ?? 0;
  const port = Number.isInteger(requestedPort) && requestedPort >= 0 && requestedPort <= 65535 ? requestedPort : 0;
  let started: Server;
  try {
    started = await startServer(port);
  } catch (error) {
    fail(`cannot listen on ${port}: ${error instanceof Error ? error.message : String(error)}`);
  }
  server = started;
  actualPort = boundPort(started);
  pinPort(actualPort);
  writeRunState({
    state: "listening",
    pid: process.pid,
    port: actualPort,
    startedAt: new Date().toISOString()
  });
  const name = manifestName();
  console.log(`cell ${name} on http://127.0.0.1:${actualPort}`);
}

let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    buildController?.abort();
  } catch {
    // already done
  }
  try {
    server?.close();
    server?.closeIdleConnections();
  } catch {
    // already closed
  }
  const host = current;
  const jobs = shared.jobs as { shutdown?: () => Promise<void> } | undefined;
  const done = Promise.resolve()
    .then(() => host?.shutdown?.())
    .then(() => jobs?.shutdown?.())
    .catch(() => undefined);
  void done.finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

void main();
