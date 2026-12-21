/**
 * Boots this cell through its only gesture (`node start.js`) and walks the HTTP
 * surface the shell uses. Run with `pnpm smoke`.
 *
 * A live cell owns this folder: its `config.json` port, `.softlet/run.json`,
 * `dist/` and workspace links are shared. When one is detected, the same walk
 * runs against a fresh copy instead of deleting the live trace and racing for
 * the port. Without a live cell the walk stays in place and reuses the local
 * build.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CONTRACT_FORMAT } from "../packages/cell-host/src/contract.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(ROOT, "agent.json"), "utf8")) as {
  runtime?: { entry?: string };
};
const entry = typeof manifest.runtime?.entry === "string" ? resolve(ROOT, manifest.runtime.entry) : "";
const configuredPort = readConfiguredPort();
const live = liveCell();
const portBusy = configuredPort === undefined ? false : await portInUse(configuredPort);
const isolated = live !== undefined || portBusy;

let targetRoot = ROOT;
let home: string | undefined;
let copyParent: string | undefined;
let runFile: string | undefined;
let child: ChildProcess | undefined;
let output = "";

try {
  if (isolated) {
    if (live !== undefined) {
      console.log(`cell is running (pid ${live.pid}${live.port === undefined ? "" : `, port ${live.port}`}): using an isolated copy`);
    } else {
      console.log(`port ${String(configuredPort)} is in use: using an isolated copy`);
    }
    copyParent = mkdtempSync(join(tmpdir(), "softlet-smoke-copy-"));
    targetRoot = join(copyParent, "cell");
    home = join(copyParent, "home");
    mkdirSync(home, { recursive: true });
    createCopy(targetRoot);
  } else {
    home = mkdtempSync(join(tmpdir(), "softlet-smoke-"));
  }
  if (home === undefined) throw new Error("smoke home was not created");

  runFile = join(targetRoot, ".softlet", "run.json");
  // In place, the preflight proved no live cell owns this trace; a copy has no
  // trace yet. Never delete a live cell's run state.
  if (!isolated) rmSync(runFile, { force: true });

  child = spawn(process.execPath, ["start.js"], {
    cwd: targetRoot,
    env: {
      ...process.env,
      SOFTLET_HOME: home,
      SOFTLET_CONFIG_HOME: home,
      SOFTLET_CREDENTIALS: join(home, "no-credentials"),
      DEEPSEEK_API_KEY: ""
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true
  });
  child.stdout?.on("data", (chunk) => (output += String(chunk)));
  child.stderr?.on("data", (chunk) => (output += String(chunk)));

  const port = await waitForPort(child, runFile);
  const base = `http://127.0.0.1:${port}`;

  const health = (await (await fetch(`${base}/health`)).json()) as { ok?: boolean; cell?: string };
  if (health.ok !== true) throw new Error(`health failed: ${JSON.stringify(health)}`);

  const config = (await (await fetch(`${base}/api/config`)).json()) as {
    name?: string;
    profile?: { model?: string; baseURL?: string; reasoning?: string };
    key?: { status?: string; source?: string };
  };
  if (typeof config.name !== "string") throw new Error("config has no name");
  if (typeof config.profile?.model !== "string") throw new Error("config has no model profile");
  if (typeof config.profile?.baseURL !== "string") throw new Error("config has no model base URL");
  if (config.key?.status !== "missing" && config.key?.status !== "configured") {
    throw new Error("config has an invalid key state");
  }

  const catalog = (await (await fetch(`${base}/api/catalog`)).json()) as { providers?: unknown[] };
  if (!Array.isArray(catalog.providers)) throw new Error("catalog has no providers array");

  // No pin: following the machine default (none here) is a no-op that must work.
  const follow = await fetch(`${base}/api/model`, { method: "DELETE" });
  if (!follow.ok) throw new Error(`follow default failed: ${follow.status}`);
  // No models.json in the isolated home: writing a default must be refused.
  const defaults = await fetch(`${base}/api/defaults`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider: "official", model: "deepseek-flash" })
  });
  if (defaults.status !== 400) throw new Error(`defaults without a catalog should be 400, got ${defaults.status}`);

  const contract = (await (await fetch(`${base}/api/contract`)).json()) as {
    format?: string;
    endpoints?: Array<{ method?: string; path?: string }>;
    concurrency?: { turns?: string; autoResume?: string };
  };
  if (contract.format !== CONTRACT_FORMAT) throw new Error(`contract format is ${String(contract.format)}`);
  if (contract.concurrency?.turns !== "per-session") throw new Error("contract does not describe per-session turns");
  if (contract.concurrency?.autoResume !== "all") throw new Error("contract does not describe all-session auto-resume");
  if (!contract.endpoints?.some((endpoint) => endpoint.method === "POST" && endpoint.path === "/api/chat")) {
    throw new Error("contract has no chat endpoint");
  }

  const ui = await fetch(`${base}/`);
  if (ui.status !== 200 || !(ui.headers.get("content-type") ?? "").includes("text/html")) {
    throw new Error(`shell not served: ${ui.status}`);
  }

  const history = (await (await fetch(`${base}/api/history`)).json()) as { head?: unknown[]; items?: unknown[] };
  if (!Array.isArray(history.head) || !Array.isArray(history.items)) throw new Error("history has no items");

  const first = (await post(`${base}/api/sessions`, { title: "smoke" })) as { current?: string };
  if (typeof first.current !== "string") throw new Error("session was not created");
  const second = (await post(`${base}/api/sessions`, { title: "smoke-2" })) as { current?: string };
  if (typeof second.current !== "string") throw new Error("second session was not created");

  const selected = (await post(`${base}/api/sessions/select`, { id: first.current })) as { current?: string };
  if (selected.current !== first.current) throw new Error("session was not selected");

  const sessions = (await (await fetch(`${base}/api/sessions`)).json()) as { sessions?: unknown[] };
  if (!Array.isArray(sessions.sessions) || sessions.sessions.length < 2) throw new Error("sessions list is short");

  // The current session cannot be deleted; the other one can.
  await post(`${base}/api/sessions/delete`, { id: second.current });

  // Stopping is explicit and only meaningful while a turn runs.
  const stop = await fetch(`${base}/api/stop`, { method: "POST" });
  if (stop.status !== 409) throw new Error(`stop while idle should be 409, got ${stop.status}`);

  // The agent decides when a rebuild becomes visible; the page watches this.
  const before = (await (await fetch(`${base}/health`)).json()) as { revision?: number; generation?: number };
  const applied = (await post(`${base}/api/apply`, {})) as {
    ok?: boolean;
    revision?: number;
    log?: string;
    reloaded?: boolean;
    unchanged?: boolean;
  };
  if (applied.ok !== true) throw new Error(`apply failed: ${String(applied.log).slice(-300)}`);
  // An unchanged artifact tree swaps nothing: the revision stays put and the
  // result says so instead of pretending a new generation took over.
  const expectedRevision = applied.unchanged === true ? before.revision : (before.revision ?? 0) + 1;
  if (applied.unchanged !== true && applied.reloaded !== true) {
    throw new Error(`apply did not report a swap: ${JSON.stringify(applied)}`);
  }
  if (typeof before.revision !== "number" || applied.revision !== expectedRevision) {
    throw new Error(`revision mismatch: ${String(before.revision)} -> ${String(applied.revision)} (${JSON.stringify(applied)})`);
  }
  const generations = (await (await fetch(`${base}/api/generations`)).json()) as {
    current?: number;
    events?: string;
    generations?: Array<{ sequence?: number; status?: string }>;
  };
  if (!Array.isArray(generations.generations) || generations.generations.length === 0) {
    throw new Error("generations registry is empty");
  }
  if (generations.events !== "boot") throw new Error(`events are not served by the boot layer: ${String(generations.events)}`);
  if (!generations.generations.some((generation) => generation.sequence === generations.current && generation.status === "serving")) {
    throw new Error("no generation is serving");
  }
  const after = await fetch(`${base}/`);
  if (after.status !== 200) throw new Error(`shell gone after apply: ${after.status}`);

  // The page updates in place: `/api/ui` names the serving generation's entry
  // chunk and stylesheet, the chunk is immutable, and `/api/events` pushes the
  // revision move to an open page.
  const uiAssets = (await (await fetch(`${base}/api/ui`)).json()) as {
    revision?: number;
    entry?: string;
    css?: string[];
    vendor?: string;
  };
  if (uiAssets.revision !== applied.revision) throw new Error("/api/ui is not on the applied revision");
  if (typeof uiAssets.entry !== "string") throw new Error("/api/ui published no entry chunk");
  const chunk = await fetch(`${base}${uiAssets.entry}`);
  if (chunk.status !== 200) throw new Error(`entry chunk not served: ${chunk.status}`);
  if (!(chunk.headers.get("cache-control") ?? "").includes("immutable")) {
    throw new Error(`entry chunk is not immutable: ${String(chunk.headers.get("cache-control"))}`);
  }
  const eventsAbort = new AbortController();
  const events = await fetch(`${base}/api/events`, { signal: eventsAbort.signal });
  if (!(events.headers.get("content-type") ?? "").includes("text/event-stream")) {
    throw new Error("/api/events is not an event stream");
  }
  const reader = events.body?.getReader();
  const firstEvent = reader === undefined ? undefined : (await reader.read()).value;
  eventsAbort.abort();
  const firstFrame = firstEvent === undefined ? "" : Buffer.from(firstEvent).toString("utf8");
  if (!firstFrame.includes('"type":"ready"')) throw new Error(`/api/events did not announce itself: ${firstFrame}`);

  // The profile is validated before it is written; an invalid body must not
  // touch config.json.
  const invalid = await fetch(`${base}/api/model`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ profile: { ...config.profile, baseURL: "" } })
  });
  if (invalid.status !== 400) throw new Error(`invalid model profile should be 400, got ${invalid.status}`);

  console.log(
    `smoke ok: ${health.cell} port=${port} model=${config.profile.model} revision=${String(applied.revision)}${isolated ? " (isolated copy)" : ""}`
  );
  console.log(`ui: ${ui.status} ${ui.headers.get("content-type")}`);
} finally {
  if (child !== undefined) {
    const signal = (name: NodeJS.Signals): void => {
      try {
        if (child?.pid !== undefined) process.kill(-child.pid, name);
        else child?.kill(name);
      } catch {
        child?.kill(name);
      }
    };
    signal("SIGTERM");
    if (!(await waitForExit(child, 3000))) {
      signal("SIGKILL");
      await waitForExit(child, 2000);
    }
  }
  // Only the in-place path owns this folder's trace. A copy is removed whole.
  if (!isolated && runFile !== undefined) rmSync(runFile, { force: true });
  if (copyParent !== undefined) rmSync(copyParent, { recursive: true, force: true });
  else if (home !== undefined) rmSync(home, { recursive: true, force: true });
}

/**
 * The copy is a peer, not this checkout: it has its own config, run trace,
 * build root and workspace links, so a live cell keeps all four.
 */
function createCopy(target: string): void {
  const created = spawnSync("pnpm", ["cell:new", target, "--name", "smoke", "--no-git"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 180_000
  });
  if (created.error !== undefined) throw created.error;
  if (created.status !== 0) {
    throw new Error(`cell:new failed\n${created.stdout}\n${created.stderr}`.trim());
  }
  // The copy carries the lockfile, not dependencies. Copy the installed tree
  // instead of running `pnpm install`: smoke is ephemeral, and an offline
  // install still needs to open the shared pnpm store, which can be read-only
  // or outside the workspace. Every link in this tree is relative.
  const modules = join(ROOT, "node_modules");
  if (!existsSync(modules)) throw new Error("dependencies missing: run `pnpm install` before `pnpm smoke`");
  cpSync(modules, join(target, "node_modules"), { recursive: true, verbatimSymlinks: true });
  for (const file of [".modules.yaml", ".pnpm-workspace-state-v1.json"]) {
    rmSync(join(target, "node_modules", file), { force: true });
  }
}

type RunState = { state?: string; pid?: number; port?: number };

function readRun(path: string): RunState | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as RunState;
  } catch {
    return undefined;
  }
}

/** A live cell is the same fact `start.js` uses: a listening pid in this folder. */
function liveCell(): { pid: number; port?: number } | undefined {
  const state = readRun(join(ROOT, ".softlet", "run.json"));
  if (state?.state !== "starting" && state?.state !== "listening") return undefined;
  if (typeof state.pid !== "number" || state.pid <= 0) return undefined;
  if (!isCellProcess(state.pid)) return undefined;
  return { pid: state.pid, ...(typeof state.port === "number" ? { port: state.port } : {}) };
}

function isCellProcess(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== "linux") return true;
  try {
    if (resolve(readlinkSync(`/proc/${pid}/cwd`)) !== ROOT) return false;
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    return (entry !== "" && cmdline.includes(entry)) || cmdline.includes("cell-host");
  } catch {
    return false;
  }
}

function readConfiguredPort(): number | undefined {
  try {
    const config = JSON.parse(readFileSync(join(ROOT, "config.json"), "utf8")) as { port?: unknown };
    const port = config.port;
    return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
  } catch {
    return undefined;
  }
}

/** A busy port is enough reason not to start a second in-place instance. */
function portInUse(port: number): Promise<boolean> {
  return new Promise((done) => {
    const probe = createServer();
    probe.once("error", () => done(true));
    probe.listen(port, "127.0.0.1", () => probe.close(() => done(false)));
  });
}

async function waitForExit(target: ChildProcess, ms: number): Promise<boolean> {
  if (target.exitCode !== null) return true;
  return await new Promise<boolean>((done) => {
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      done(value);
    };
    target.once("exit", () => finish(true));
    setTimeout(() => finish(target.exitCode !== null), ms);
  });
}

async function post(url: string, body: unknown): Promise<unknown> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!response.ok) throw new Error(`POST ${url} -> ${response.status}`);
  return response.json();
}

async function waitForPort(launcher: ChildProcess, file: string): Promise<number> {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (launcher.exitCode !== null) throw new Error(`start.js exited ${launcher.exitCode}\n${output}`);
    const state = readRun(file);
    if (state?.state === "listening" && typeof state.port === "number") return state.port;
    await new Promise((wait) => setTimeout(wait, 150));
  }
  throw new Error(`cell never listened\n${output}`);
}
