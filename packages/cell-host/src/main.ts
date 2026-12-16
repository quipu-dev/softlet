/**
 * Cell boot: the stable layer that stays loaded for the life of the process.
 *
 * It owns the HTTP listener, the port, the shared runtime state (open turns,
 * sessions, jobs), the event stream every page listens to, the generation
 * registry (which snapshots exist, what still holds each one), and the
 * build → snapshot → import cycle that hot-swaps the serving generation.
 * Everything with product behaviour — routes, tools, the runner, the kernel
 * and planner — lives in the replaceable `host.js` generation loaded from an
 * immutable artifact snapshot under `.softlet/generations/<n>/`.
 *
 * `apply` rebuilds `dist/`, hard-links the artifact tree into a new snapshot,
 * imports it (so every module in the graph is new) and swaps the request
 * handler. An unchanged build keeps the serving generation. A replaced
 * generation is retired — and its snapshot pruned — only once no request and
 * no turn still holds it. The page picks up a rebuilt UI only when the reader
 * refreshes or accepts an update.
 *
 * This boot file itself is the irreducible base: changing it needs the process
 * to be started again (see docs/hot-reload.md). `apply` reports such a change
 * as `bootChanged`; `POST /api/restart` is the user-facing way to ask the
 * launcher for a new process (exit 75), interrupting every active turn without
 * continuing any of them automatically.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse
} from "node:http";
import * as nodeModule from "node:module";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  ApplyResult,
  BootApi,
  GenerationInfo,
  GenerationStatus,
  HotHost,
  SharedState
} from "./state.js";

const CELL_ROOT = process.env.SOFTLET_CELL_ROOT ?? process.cwd();
const SOFTLET = join(CELL_ROOT, ".softlet");
const GENERATIONS = join(SOFTLET, "generations");
const CONFIG_FILE = join(CELL_ROOT, "config.json");
const RUN_FILE = join(SOFTLET, "run.json");
/** How many retired snapshots stay on disk for rollback and debugging. */
const KEEP_RETIRED = 4;
const BUILD_TIMEOUT_MS = 180_000;
/** How long the build output kept for a result may be. */
const BUILD_LOG_LIMIT = 8 * 1024 * 1024;
/** Exit code that asks the launcher to rebuild what moved and start a new process. */
const RESTART_EXIT = 75;
/** How long a restart may wait for a build in flight or a turn to unwind. */
const RESTART_STOP_MS = 5000;

/** Digest of the boot file this process actually started from, before any build. */
const BOOT_ENTRY = fileURLToPath(import.meta.url);
function fileDigest(path: string): string | undefined {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return undefined;
  }
}
const bootDigest = fileDigest(BOOT_ENTRY);

const shared: SharedState = {
  revision: 0,
  generation: 0,
  sessions: new Map(),
  session: undefined,
  turns: new Map(),
  inboxes: new Map()
};
const bootId = randomUUID();

// Node's on-disk V8 compile cache pays off exactly here: every generation
// re-imports the whole module graph from fresh URLs, and the source is usually
// the same bytes as last time. Optional: an older runtime simply skips it.
try {
  mkdirSync(join(SOFTLET, "cache"), { recursive: true });
  const enable = (nodeModule as { enableCompileCache?: (directory?: string) => unknown }).enableCompileCache;
  if (typeof enable === "function") enable.call(nodeModule, join(SOFTLET, "cache", "v8"));
} catch {
  // a missing cache only costs time
}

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
    let target: unknown;
    if (typeof exportsField === "string") target = exportsField;
    else if (exportsField !== null && typeof exportsField === "object" && !Array.isArray(exportsField)) {
      const root = (exportsField as Record<string, unknown>)["."];
      if (typeof root === "string") target = root;
      else if (root !== null && typeof root === "object" && !Array.isArray(root)) {
        target = (root as Record<string, unknown>).import;
      }
    }
    if (typeof target !== "string") target = pkg.main;
    if (typeof target === "string") {
      const resolved = resolve(dir, target);
      if (existsSync(resolved)) entry = resolved;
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

nodeModule.registerHooks({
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

/**
 * A shared state view that only commits its property writes when the host
 * that received it was created successfully. A generation that throws halfway
 * through `createHost` therefore leaves the serving generation's state
 * untouched — no half-registered callbacks, no clobbered tool list.
 */
function stagedShared(base: SharedState): { view: SharedState; commit: () => void } {
  const writes = new Map<PropertyKey, unknown>();
  let committed = false;
  const view = new Proxy(base, {
    get(target, property, receiver) {
      if (writes.has(property)) return writes.get(property);
      return Reflect.get(target, property, receiver);
    },
    set(target, property, value) {
      if (committed) return Reflect.set(target, property, value);
      writes.set(property, value);
      return true;
    },
    has(target, property) {
      return writes.has(property) || property in target;
    },
    ownKeys(target) {
      return [...new Set([...Reflect.ownKeys(target), ...writes.keys()])] as Array<string | symbol>;
    },
    getOwnPropertyDescriptor(target, property) {
      if (writes.has(property)) {
        return { value: writes.get(property), writable: true, enumerable: true, configurable: true };
      }
      return Reflect.getOwnPropertyDescriptor(target, property);
    }
  }) as SharedState;
  const commit = (): void => {
    if (committed) return;
    for (const [property, value] of writes) {
      (base as unknown as Record<PropertyKey, unknown>)[property] = value;
    }
    writes.clear();
    committed = true;
  };
  return { view, commit };
}

/** Content identity of an artifact tree: relative path plus bytes, sorted. */
function artifactDigest(root: string): string {
  const hash = createHash("sha256");
  const walk = (path: string): void => {
    const entries = readdirSync(path, { withFileTypes: true }).sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0
    );
    for (const entry of entries) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) {
        walk(child);
        continue;
      }
      if (!entry.isFile()) continue;
      hash.update(relative(root, child));
      hash.update("\0");
      hash.update(readFileSync(child));
      hash.update("\0");
    }
  };
  walk(root);
  return hash.digest("hex");
}

/** Copy a tree with hard links (same filesystem), falling back to a byte copy. */
function linkTree(from: string, to: string): void {
  rmSync(to, { recursive: true, force: true });
  const walk = (source: string, target: string): void => {
    mkdirSync(target, { recursive: true });
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      const path = join(source, entry.name);
      const destination = join(target, entry.name);
      if (entry.isDirectory()) {
        walk(path, destination);
      } else if (entry.isFile()) {
        try {
          linkSync(path, destination);
        } catch {
          copyFileSync(path, destination);
        }
      }
    }
  };
  walk(from, to);
}

type Generation = {
  sequence: number;
  dir: string;
  host?: HotHost;
  status: GenerationStatus;
  digest: string;
  tools: string[];
  createdAt: number;
  retiredAt?: number;
  loadMs?: number;
  buildMs?: number;
  requests: number;
};

const generations = new Map<number, Generation>();
let currentGeneration: Generation | undefined;
let current: HotHost | undefined;
let generationSequence = 0;
let server: Server | undefined;
let actualPort = 0;
let abortBuild: (() => void) | undefined;
let retiringTimer: ReturnType<typeof setInterval> | undefined;

function generationSnapshot(sequence: number): string {
  return join(GENERATIONS, String(sequence).padStart(4, "0"));
}

function copyDistToSnapshot(sequence: number): string {
  const dist = join(CELL_ROOT, "dist");
  if (!existsSync(dist)) throw new Error("dist/ is missing after build");
  const dir = generationSnapshot(sequence);
  linkTree(dist, dir);
  return dir;
}

/** A snapshot is deleted only when its generation is retired and past the keep window. */
function pruneRetired(): void {
  const retired = [...generations.values()]
    .filter((generation) => generation.status === "retired")
    .sort((left, right) => right.sequence - left.sequence);
  for (const generation of retired.slice(KEEP_RETIRED)) {
    try {
      rmSync(generation.dir, { recursive: true, force: true });
    } catch {
      // a snapshot that cannot be removed is not worth failing the swap
    }
    generations.delete(generation.sequence);
    for (const key of packageEntries.keys()) {
      if (key.startsWith(`${generation.dir}\u0000`)) packageEntries.delete(key);
    }
  }
}

function activeTurnsOf(sequence: number): number {
  let count = 0;
  const turns = shared.turns as Map<string, { generation?: number }>;
  for (const turn of turns.values()) {
    if (turn.generation === sequence) count += 1;
  }
  return count;
}

function scheduleRetire(): void {
  const retiring = [...generations.values()].some((generation) => generation.status === "retiring");
  if (retiring && retiringTimer === undefined) {
    retiringTimer = setInterval(() => {
      maybeRetire();
      if (![...generations.values()].some((generation) => generation.status === "retiring")) {
        if (retiringTimer !== undefined) clearInterval(retiringTimer);
        retiringTimer = undefined;
      }
    }, 200);
    retiringTimer.unref?.();
  }
}

/** Release a replaced generation as soon as nothing holds it any more. */
function maybeRetire(): void {
  for (const generation of generations.values()) {
    if (generation.status !== "retiring") continue;
    if (generation.requests > 0) continue;
    if (activeTurnsOf(generation.sequence) > 0) continue;
    generation.status = "retired";
    generation.retiredAt = Date.now();
    generation.host = undefined;
    console.log(`[cell] generation ${generation.sequence} retired`);
  }
  pruneRetired();
  scheduleRetire();
}

function generationInfos(): GenerationInfo[] {
  return [...generations.values()]
    .sort((left, right) => left.sequence - right.sequence)
    .map((generation) => ({
      sequence: generation.sequence,
      status: generation.status,
      snapshot: relative(CELL_ROOT, generation.dir),
      digest: generation.digest,
      tools: [...generation.tools],
      createdAt: new Date(generation.createdAt).toISOString(),
      ...(generation.retiredAt === undefined ? {} : { retiredAt: new Date(generation.retiredAt).toISOString() }),
      ...(generation.loadMs === undefined ? {} : { loadMs: generation.loadMs }),
      ...(generation.buildMs === undefined ? {} : { buildMs: generation.buildMs }),
      requests: generation.requests,
      turns: activeTurnsOf(generation.sequence)
    }));
}

function retainedCount(): number {
  return generations.size;
}

let eventClients: Set<(event: Record<string, unknown>) => void> = new Set();
let keepalive: ReturnType<typeof setInterval> | undefined;

function writeEvent(res: ServerResponse, event: Record<string, unknown>): void {
  if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(event)}\n\n`);
}

function broadcastRevision(): void {
  const event = {
    type: "update",
    revision: shared.revision,
    bootId,
    generation: shared.generation
  };
  for (const send of eventClients) send(event);
}

/** The same loopback boundary the generation's request guard enforces. */
function localRequestAllowed(req: IncomingMessage): boolean {
  const host = req.headers.host;
  if (typeof host !== "string") return false;
  let hostname: string;
  try {
    hostname = new URL(`http://${host}`).hostname.toLowerCase();
  } catch {
    return false;
  }
  const loopback = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
  if (!loopback.has(hostname)) return false;
  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string" && site !== "same-origin" && site !== "none") return false;
  const origin = req.headers.origin;
  if (typeof origin === "string" && origin !== "") {
    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
      if (!loopback.has(parsed.hostname.toLowerCase())) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * The update stream lives in the boot layer, not in a generation: it reports a
 * process-level fact (the revision moved), it must survive every swap, and a
 * page's long-lived connection must not pin the generation that happened to
 * open it. Updates are pushed the moment the revision moves, not on a poll.
 */
function serveEventStream(req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no"
  });
  res.write("retry: 1500\n\n");
  writeEvent(res, {
    type: "ready",
    revision: shared.revision,
    bootId,
    generation: shared.generation
  });
  const client = (event: Record<string, unknown>): void => writeEvent(res, event);
  eventClients.add(client);
  const stop = (): void => {
    eventClients.delete(client);
    if (eventClients.size === 0 && keepalive !== undefined) {
      clearInterval(keepalive);
      keepalive = undefined;
    }
  };
  req.on("close", stop);
  res.on("close", stop);
  res.on("error", stop);
  if (keepalive === undefined) {
    keepalive = setInterval(() => {
      if (eventClients.size === 0) return;
      for (const send of eventClients) send({ type: "keepalive" });
    }, 15_000);
    keepalive.unref?.();
  }
}

async function loadHost(genDir: string, state: SharedState): Promise<HotHost> {
  const entry = join(genDir, "cell-host", "host.js");
  if (!existsSync(entry)) throw new Error("built cell has no host.js");
  const module = (await import(pathToFileURL(entry).href)) as {
    createHost?: (state: SharedState, boot: BootApi) => Promise<HotHost> | HotHost;
  };
  if (typeof module.createHost !== "function") throw new Error("host.js does not export createHost");
  const host = await module.createHost(state, bootApi);
  if (typeof host?.handle !== "function") throw new Error("createHost returned no handle()");
  if (typeof host.verify === "function") await host.verify();
  return host;
}

function handleRequest(req: IncomingMessage, res: ServerResponse): void {
  const pathname = (req.url ?? "/").split("?")[0];
  if (req.method === "GET" && pathname === "/api/events") {
    if (!localRequestAllowed(req)) {
      res.statusCode = 403;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ error: "forbidden_host" }));
      return;
    }
    serveEventStream(req, res);
    return;
  }
  if (req.method === "POST" && pathname === "/api/restart") {
    void handleRestart(req, res);
    return;
  }
  if (shuttingDown) {
    res.statusCode = 503;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ error: "restarting" }));
    return;
  }
  const generation = currentGeneration;
  const host = generation?.host;
  if (generation === undefined || host === undefined) {
    res.statusCode = 503;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ error: "starting" }));
    return;
  }
  generation.requests += 1;
  let settled = false;
  const release = (): void => {
    if (settled) return;
    settled = true;
    generation.requests = Math.max(0, generation.requests - 1);
    maybeRetire();
  };
  res.once("close", release);
  res.once("finish", release);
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

/**
 * Run `start.js --build-only` in its own process group: a timeout or a
 * shutdown must kill the compiler grandchildren too, not leave them behind
 * holding the build lock.
 */
function runBuildProcess(signal: AbortSignal): Promise<{ ok: boolean; output: string }> {
  return new Promise((done) => {
    let output = "";
    const child = spawn(process.execPath, [join(CELL_ROOT, "start.js"), "--build-only"], {
      cwd: CELL_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true
    });
    const append = (chunk: Buffer): void => {
      output += String(chunk);
      if (output.length > BUILD_LOG_LIMIT) output = output.slice(-BUILD_LOG_LIMIT);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    let finished = false;
    const kill = (killSignal: NodeJS.Signals): void => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, killSignal);
      } catch {
        try {
          child.kill(killSignal);
        } catch {
          // already gone
        }
      }
    };
    const finish = (result: { ok: boolean; output: string }): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (abortBuild === stop) abortBuild = undefined;
      done(result);
    };
    const stop = (): void => {
      if (finished) return;
      finish({ ok: false, output: `${output}\n[build] aborted` });
      kill("SIGTERM");
      setTimeout(() => kill("SIGKILL"), 500).unref?.();
    };
    const onAbort = (): void => stop();
    signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      if (finished) return;
      finish({ ok: false, output: `${output}\n[build] timed out after ${BUILD_TIMEOUT_MS}ms` });
      kill("SIGTERM");
      setTimeout(() => kill("SIGKILL"), 500).unref?.();
    }, BUILD_TIMEOUT_MS);
    timer.unref?.();
    abortBuild = stop;
    child.on("error", (error) => finish({ ok: false, output: `${output}\n${String(error)}` }));
    child.on("exit", (code, exitSignal) => {
      if (code === 0) finish({ ok: true, output });
      else finish({ ok: false, output: output === "" ? `exit ${String(code ?? exitSignal)}` : output });
    });
  });
}

/**
 * Materialize a snapshot as the serving generation: allocate its sequence,
 * stage shared writes, import the host, commit, swap. A failure anywhere
 * before the swap leaves the serving generation and the shared state exactly
 * as they were.
 */
async function swapIn(
  materialize: (target: string) => void,
  digest: string,
  log: string,
  extra: Partial<ApplyResult> = {},
  buildMs?: number
): Promise<ApplyResult> {
  const sequence = ++generationSequence;
  const targetDir = generationSnapshot(sequence);
  const staged = stagedShared(shared);
  const loadStarted = Date.now();
  let host: HotHost;
  // The boot layer itself is never swapped: a rebuilt main.js only runs when
  // the launcher starts a new process. Flag the difference so `apply` does not
  // pretend a boot-layer change is live.
  let bootChanged = false;
  try {
    materialize(targetDir);
    bootChanged = bootDigest !== undefined && fileDigest(join(targetDir, "cell-host", "main.js")) !== bootDigest;
    host = await loadHost(targetDir, staged.view);
  } catch (error) {
    rmSync(targetDir, { recursive: true, force: true });
    const message = error instanceof Error ? error.stack ?? error.message : String(error);
    console.warn(`[cell] hot reload failed; keeping generation ${shared.generation}: ${message}`);
    return {
      ok: false,
      revision: shared.revision,
      log: `${log}\n[hot-reload] ${message}`.slice(-4000)
    };
  }
  const bootNote = bootChanged
    ? "\n[hot-reload] boot layer changed (main.js): this generation builds with it, but the running process keeps its old boot layer until POST /api/restart starts a new one"
    : "";
  staged.commit();
  const tools = shared.toolNames === undefined ? [] : [...shared.toolNames];
  const previous = currentGeneration;
  if (previous !== undefined) previous.status = "retiring";
  const generation: Generation = {
    sequence,
    dir: targetDir,
    host,
    status: "serving",
    digest,
    tools,
    createdAt: Date.now(),
    loadMs: Date.now() - loadStarted,
    ...(buildMs === undefined ? {} : { buildMs }),
    requests: 0
  };
  generations.set(sequence, generation);
  currentGeneration = generation;
  current = host;
  shared.generation = sequence;
  shared.revision += 1;
  broadcastRevision();
  const retained = generations.size;
  console.log(
    `[cell] hot-reloaded generation ${sequence} (revision ${shared.revision}, load ${generation.loadMs}ms, retained ${retained})`
  );
  if (retained > 8) {
    console.warn(
      `[cell] ${retained} generations are retained; loaded module graphs cannot be unloaded, restart the process to reclaim memory`
    );
  }
  maybeRetire();
  return {
    ok: true,
    revision: shared.revision,
    log: bootNote === "" ? log : `${log}${bootNote}`.slice(-4000),
    generation: sequence,
    reloaded: true,
    tools,
    ...(bootChanged ? { bootChanged: true } : {}),
    generations: retainedCount(),
    ...extra
  };
}

async function buildAndSwap(): Promise<ApplyResult> {
  const controller = new AbortController();
  const buildStarted = Date.now();
  try {
    const built = await runBuildProcess(controller.signal);
    const buildMs = Date.now() - buildStarted;
    if (!built.ok) {
      const log = built.output.slice(-4000);
      return { ok: false, revision: shared.revision, log: log === "" ? "build failed" : log };
    }
    const buildLog = built.output.slice(-4000);
    let digest: string;
    try {
      digest = artifactDigest(join(CELL_ROOT, "dist"));
    } catch (error) {
      return {
        ok: false,
        revision: shared.revision,
        log: `${buildLog}\n[hot-reload] ${error instanceof Error ? error.message : String(error)}`.slice(-4000)
      };
    }
    const serving = currentGeneration;
    if (serving !== undefined && serving.digest === digest) {
      return {
        ok: true,
        revision: shared.revision,
        log: `${buildLog}\n[hot-reload] artifacts unchanged; generation ${serving.sequence} keeps serving`,
        generation: serving.sequence,
        reloaded: false,
        unchanged: true,
        tools: [...serving.tools],
        generations: retainedCount()
      };
    }
    const dist = join(CELL_ROOT, "dist");
    return await swapIn((target) => linkTree(dist, target), digest, `${buildLog} [build ${buildMs}ms]`, {}, buildMs);
  } finally {
    // `runBuildProcess` owns clearing the abort hook; nothing to do here.
    void controller;
  }
}

let swapQueue: Promise<unknown> = Promise.resolve();
function enqueueSwap<T>(task: () => Promise<T>): Promise<T> {
  const next = swapQueue.then(task);
  swapQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function applyBuild(): Promise<ApplyResult> {
  return enqueueSwap(buildAndSwap);
}

async function rollbackGeneration(sequence?: number): Promise<ApplyResult> {
  const candidates = [...generations.values()]
    .filter((generation) => generation.status !== "serving" && existsSync(join(generation.dir, "cell-host", "host.js")))
    .sort((left, right) => right.sequence - left.sequence);
  const target = sequence === undefined ? candidates[0] : generations.get(sequence);
  if (target === undefined || target.status === "serving" || !existsSync(join(target.dir, "cell-host", "host.js"))) {
    return {
      ok: false,
      revision: shared.revision,
      log: "rollback: no retained generation matches",
      generations: retainedCount()
    };
  }
  const sourceDir = target.dir;
  const sourceSequence = target.sequence;
  const digest = target.digest;
  return enqueueSwap(() =>
    swapIn((targetDir) => linkTree(sourceDir, targetDir), digest, `[rollback] generation ${sourceSequence} restored`, {
      rolledBackTo: sourceSequence
    })
  );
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
  bootId,
  generations: () => generationInfos(),
  rollback: (sequence?: number) => rollbackGeneration(sequence),
  markIdle: () => maybeRetire(),
  events: true
};

async function main(): Promise<void> {
  // A fresh process starts with no live generations; snapshots from a dead
  // process are never reused.
  rmSync(GENERATIONS, { recursive: true, force: true });
  mkdirSync(GENERATIONS, { recursive: true });

  let digest = "";
  try {
    digest = artifactDigest(join(CELL_ROOT, "dist"));
  } catch {
    digest = "";
  }
  // Generation 1 is the artifact tree already on disk; the boot layer takes
  // ownership of it as the first snapshot.
  try {
    const dir = copyDistToSnapshot(++generationSequence);
    const staged = stagedShared(shared);
    const host = await loadHost(dir, staged.view);
    staged.commit();
    const tools = shared.toolNames === undefined ? [] : [...shared.toolNames];
    const generation: Generation = {
      sequence: generationSequence,
      dir,
      host,
      status: "serving",
      digest,
      tools,
      createdAt: Date.now(),
      requests: 0
    };
    generations.set(generation.sequence, generation);
    currentGeneration = generation;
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

function wait(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function readSmallBody(req: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new Error("body_too_large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * The user's restart: a process-level switch, not a model tool. It takes no
 * options — every active turn is interrupted with reason `restart` and the
 * next process does not continue any of them automatically. The page learns
 * about it from its `bootId` changing in `/health`.
 */
async function handleRestart(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!localRequestAllowed(req)) {
    sendJson(res, 403, { error: "forbidden_host" });
    return;
  }
  if (shuttingDown) {
    sendJson(res, 202, { ok: true, restarting: true, interrupted: 0 });
    return;
  }
  let raw = "";
  try {
    raw = await readSmallBody(req, 64 * 1024);
  } catch {
    sendJson(res, 413, { error: "body_too_large" });
    return;
  }
  if (raw.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      sendJson(res, 400, { error: "invalid_json" });
      return;
    }
    const empty =
      parsed === null ||
      (typeof parsed === "object" && !Array.isArray(parsed) && Object.keys(parsed as object).length === 0);
    if (!empty) {
      sendJson(res, 400, { error: "restart_takes_no_options" });
      return;
    }
  }
  const interrupted = shared.turns.size;
  res.once("finish", () => setImmediate(() => void restartProcess()));
  res.once("close", () => setImmediate(() => void restartProcess()));
  sendJson(res, 202, { ok: true, restarting: true, interrupted });
}

let restarting = false;
async function restartProcess(): Promise<void> {
  if (restarting) return;
  restarting = true;
  shuttingDown = true;
  console.log("[cell] restart requested; interrupting turns and starting a new process");
  try {
    server?.close();
    server?.closeIdleConnections();
  } catch {
    // already closed
  }
  try {
    abortBuild?.();
  } catch {
    // already done
  }
  await Promise.race([swapQueue.catch(() => undefined), wait(RESTART_STOP_MS)]);
  for (const send of eventClients) send({ type: "shutdown" });
  eventClients = new Set();
  const host = currentGeneration?.host;
  if (typeof host?.prepareRestart === "function") {
    try {
      await Promise.race([host.prepareRestart(), wait(RESTART_STOP_MS)]);
    } catch (error) {
      console.warn(`[cell] restart: could not interrupt turns: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const jobs = shared.jobs as { shutdown?: () => Promise<void> } | undefined;
  const done = Promise.resolve()
    .then(() => host?.shutdown?.())
    .then(() => jobs?.shutdown?.())
    .catch(() => undefined);
  await Promise.race([done, wait(RESTART_STOP_MS)]);
  process.exit(RESTART_EXIT);
}

let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    abortBuild?.();
  } catch {
    // already done
  }
  for (const send of eventClients) send({ type: "shutdown" });
  eventClients = new Set();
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
