#!/usr/bin/env node
/**
 * Cell launcher: dependencies → rebuild stale artifacts → run `runtime.entry`.
 *
 * Plain ESM with no imports outside `node:` so a cell whose source is broken
 * can still be repaired from outside. `agent.json` is the only contract read.
 *
 *   node start.js                 # build if stale, then run
 *   node start.js --build-only    # build, then exit (how a running cell rebuilds)
 *
 * Artifacts land in one root (`out`, default `dist/`), one directory per
 * package, and `node_modules/@softlet/*` points at them so Node resolves the
 * compiled code instead of the sources.
 */
import { execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync
} from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const CELL = dirname(fileURLToPath(import.meta.url));
const MANIFEST = join(CELL, "agent.json");
const CONFIG_FILE = join(CELL, "config.json");
const SOFTLET = join(CELL, ".softlet");
const RUN_FILE = join(SOFTLET, "run.json");
const LOG_FILE = join(SOFTLET, "run.log");
/** One previous generation is enough to debug a crash loop. */
const MAX_LOG_BYTES = 1024 * 1024;

function rotateLog() {
  try {
    if (statSync(LOG_FILE).size > MAX_LOG_BYTES) renameSync(LOG_FILE, `${LOG_FILE}.1`);
  } catch {
    // no log yet
  }
}

function fail(message) {
  console.error(`start: ${message}`);
  process.exit(1);
}

/** Local config is optional: a missing or corrupt file means "use defaults". */
function readConfig() {
  try {
    const value = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return fail(`${relative(CELL, path)}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const manifestFile = MANIFEST;
let manifest = readJson(manifestFile);
if (manifest.manifestVersion !== 2) fail("agent.json: manifestVersion must be 2");
if (typeof manifest.name !== "string" || manifest.name === "") fail("agent.json: name is required");
if (typeof manifest.runtime?.entry !== "string" || manifest.runtime.entry === "") {
  fail("agent.json: runtime.entry is required");
}

const sourceRoot = resolve(CELL, manifest.source ?? "packages");
const outRoot = resolve(CELL, manifest.out ?? "dist");
const packages = sortByDependencies(listPackages(sourceRoot));
if (packages.length === 0) fail(`no packages under ${relative(CELL, sourceRoot)}/`);

const flags = new Set(process.argv.slice(2));
for (const flag of flags) {
  if (flag !== "--build-only") fail(`unknown option ${flag}`);
}

checkDependencies();
// Links come first so the build can resolve workspace packages by name.
linkPackages();
rotateLog();
// `--build-only` is how a running cell rebuilds itself, so it must not care
// that another instance owns the port.
if (flags.has("--build-only")) process.exit(build() ? 0 : 1);

const running = runningPid();
if (running !== undefined) fail(`already running (pid ${running}); see ${relative(CELL, RUN_FILE)}`);
if (needsBuild() && !build()) process.exit(1);

/**
 * The software asks for a rebuild by leaving with this code. Anything else
 * ends the launcher the way it always did.
 */
const RESTART_EXIT = 75;
/** A restart this soon after starting counts as a loop. */
const QUICK_RESTART_MS = 3000;
const MAX_QUICK_RESTARTS = 5;

let child;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    try {
      child?.kill(signal);
    } catch {
      // already gone
    }
  });
}

// One launcher, many generations: a requested restart rereads the manifest
// (the software may have just pinned its port), rebuilds and comes back.
let quick = 0;
for (;;) {
  const startedAt = Date.now();
  const code = await run(await choosePort());
  if (code !== RESTART_EXIT) process.exit(code);
  quick = Date.now() - startedAt < QUICK_RESTART_MS ? quick + 1 : 0;
  if (quick > MAX_QUICK_RESTARTS) fail(`restart loop: the software asked to restart ${quick} times in a row`);
  console.log("start: restart requested, rebuilding");
  manifest = readJson(manifestFile);
  if (!build()) process.exit(1);
  await new Promise((done) => setTimeout(done, 200));
}

function listPackages(root) {
  if (!existsSync(root)) fail(`source root missing: ${relative(CELL, root)}`);
  const found = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name);
    const manifestPath = join(dir, "package.json");
    if (!existsSync(manifestPath)) continue;
    const pkg = readJson(manifestPath);
    found.push({ dir, name: pkg.name, version: pkg.version ?? "0.0.0", pkg, dependencies: Object.keys(pkg.dependencies ?? {}) });
  }
  return found;
}

/** Build order: a package compiles after everything it imports. */
function sortByDependencies(found) {
  const byName = new Map(found.map((pkg) => [pkg.name, pkg]));
  const ordered = [];
  const visiting = new Set();
  const done = new Set();
  const visit = (pkg) => {
    if (done.has(pkg.name)) return;
    if (visiting.has(pkg.name)) fail(`dependency cycle at ${pkg.name}`);
    visiting.add(pkg.name);
    for (const dependency of pkg.dependencies) {
      const next = byName.get(dependency);
      if (next !== undefined) visit(next);
    }
    visiting.delete(pkg.name);
    done.add(pkg.name);
    ordered.push(pkg);
  };
  for (const pkg of found) visit(pkg);
  return ordered;
}

function checkDependencies() {
  if (!existsSync(join(CELL, "node_modules"))) {
    fail("dependencies missing: run `pnpm install` in this folder");
  }
}

function outDirOf(pkg) {
  return join(outRoot, basename(pkg.dir));
}

function needsBuild() {
  const newest = newestMtime(sourceRoot, MANIFEST);
  for (const pkg of packages) {
    const artifact = join(outDirOf(pkg), "package.json");
    if (!existsSync(artifact)) {
      console.log(`start: ${basename(pkg.dir)} has no artifact yet`);
      return true;
    }
    if (statSync(artifact).mtimeMs < newest) {
      console.log(`start: ${basename(pkg.dir)} artifact is older than its source`);
      return true;
    }
  }
  return false;
}

function newestMtime(...paths) {
  let newest = 0;
  const walk = (path) => {
    const stat = statSync(path);
    if (stat.isDirectory()) {
      const name = basename(path);
      if (name === "node_modules" || name === "dist") return;
      for (const entry of readdirSync(path)) walk(join(path, entry));
      return;
    }
    if (stat.mtimeMs > newest) newest = stat.mtimeMs;
  };
  for (const path of paths) if (existsSync(path)) walk(path);
  return newest;
}

function build() {
  console.log(`start: rebuilding ${relative(CELL, outRoot)}/`);
  const bin = join(CELL, "node_modules", ".bin");
  // Build beside the artifact root and swap only when every package compiled:
  // a failed build must leave the software serving its previous artifact.
  const stage = join(SOFTLET, "build");
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  // A build failure is the most likely reason a cell will not start; it belongs
  // in the same log as the entry's output.
  mkdirSync(SOFTLET, { recursive: true });
  const log = openSync(LOG_FILE, "a");
  // Resolve workspace packages against the staging root while building.
  linkPackages(stage);

  for (const pkg of packages) {
    const stageDir = join(stage, basename(pkg.dir));
    mkdirSync(stageDir, { recursive: true });
    // Each package owns its build; the launcher only sets where the artifact goes.
    const script = pkg.pkg.scripts?.build;
    if (typeof script === "string" && script !== "") {
      try {
        execFileSync("sh", ["-c", script], {
          cwd: pkg.dir,
          env: { ...process.env, OUT_DIR: stageDir, PATH: `${bin}:${process.env.PATH ?? ""}` },
          stdio: ["inherit", log, log]
        });
      } catch (error) {
        console.error(
          `start: build failed in ${basename(pkg.dir)}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`
        );
        closeSync(log);
        rmSync(stage, { recursive: true, force: true });
        linkPackages();
        return false;
      }
    }
    writeArtifactManifest(pkg, stageDir);
    const shell = join(pkg.dir, "shell");
    if (existsSync(shell)) cpSync(shell, join(stageDir, "shell"), { recursive: true });
  }
  closeSync(log);

  // A cell that never built has no artifact root yet; rename needs its parent.
  mkdirSync(outRoot, { recursive: true });
  for (const pkg of packages) {
    const outDir = outDirOf(pkg);
    rmSync(outDir, { recursive: true, force: true });
    renameSync(join(stage, basename(pkg.dir)), outDir);
  }
  rmSync(stage, { recursive: true, force: true });
  linkPackages();
  return true;
}

/** The artifact keeps the package identity but points at the compiled files. */
function writeArtifactManifest(pkg, outDir) {
  const { name, version, main, exports: sourceExports } = pkg.pkg;
  const artifact = { name, version: version ?? "0.0.0", type: "module" };
  const entry = sourceExports?.["."]?.import ?? main;
  if (typeof entry === "string") {
    const target = entry.replace(/^\.?\/?dist\//, "./");
    artifact.main = target;
    artifact.exports = { ".": { import: target, types: target.replace(/\.js$/, ".d.ts") } };
  }
  writeFileSync(join(outDir, "package.json"), `${JSON.stringify(artifact, null, 2)}\n`);
}

/**
 * Point `node_modules/@softlet/*` at one artifact root.
 *
 * The build points them at the staging root first: a package that compiles
 * against a newly added field must see the sibling that was just built, not
 * yesterday's `dist/`. After the swap they point at `dist/` again.
 */
function linkPackages(root = outRoot) {
  // pnpm gives every package its own node_modules/@softlet links, and those
  // are what a package's own tsc resolves. Leaving them on `dist/` would make
  // a build compile against yesterday's declarations.
  const scopes = [join(CELL, "node_modules", "@softlet")];
  for (const pkg of packages) {
    const scope = join(pkg.dir, "node_modules", "@softlet");
    if (existsSync(scope)) scopes.push(scope);
  }
  for (const scope of scopes) {
    mkdirSync(scope, { recursive: true });
    for (const pkg of packages) {
      const link = join(scope, basename(pkg.dir));
      // unlink, not rm: a link whose artifact was deleted is dangling.
      try {
        unlinkSync(link);
      } catch {
        // nothing to replace
      }
      symlinkSync(relative(dirname(link), join(root, basename(pkg.dir))), link, "dir");
    }
  }
}

async function choosePort() {
  // Re-read every generation: the entry pins the port on first boot, and a
  // restart has to come back on the same one.
  const configured = readConfig().port;
  if (configured === undefined || configured === null) return 0;
  const port = Number(configured);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`config.json: port ${String(configured)} is not a port`);
  // A restart hands the port back a moment after the old generation exits.
  for (let attempt = 1; ; attempt += 1) {
    try {
      await new Promise((done, reject) => {
        const probe = createServer();
        probe.once("error", reject);
        probe.listen(port, "127.0.0.1", () => probe.close(() => done(undefined)));
      });
      return port;
    } catch {
      if (attempt >= 20) fail(`port ${port} is already in use`);
      await new Promise((done) => setTimeout(done, 100));
    }
  }
}

/**
 * A run.json outlives crashes, and a pid only means something while the process
 * that wrote it still exists. After a reboot, a namespace change or a reused
 * number the pid can point at an unrelated process, so liveness alone is not
 * enough: on Linux the process must also look like this cell's host. EPERM
 * means the pid is alive but not ours — a cell this launcher started runs as
 * the same user, so that number was reused.
 */
function isCellProcess(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== "linux") return true;
  try {
    if (resolve(readlinkSync(`/proc/${pid}/cwd`)) !== CELL) return false;
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    // `pnpm dev` runs the same host from source, so both spellings count.
    return cmdline.includes(resolve(CELL, manifest.runtime.entry)) || cmdline.includes("cell-host");
  } catch {
    return false;
  }
}

function runningPid() {
  if (!existsSync(RUN_FILE)) return undefined;
  let state;
  try {
    state = JSON.parse(readFileSync(RUN_FILE, "utf8"));
  } catch {
    return undefined;
  }
  if (state?.state !== "starting" && state?.state !== "listening") return undefined;
  if (typeof state.pid !== "number" || state.pid <= 0) return undefined;
  if (isCellProcess(state.pid)) return state.pid;
  // The file outlived the process (`kill -9`, a crash, a reboot): take the cell over.
  console.log(`start: taking over a stale run.json (pid ${state.pid} is gone or belongs to another process)`);
  return undefined;
}

function writeRun(state) {
  mkdirSync(SOFTLET, { recursive: true });
  writeFileSync(RUN_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

/** Keep the last address the software reported, even on the way out. */
function previousRun() {
  try {
    return JSON.parse(readFileSync(RUN_FILE, "utf8"));
  } catch {
    return {};
  }
}

/** One generation: resolves with the code the launcher should exit with. */
function run(port) {
  return new Promise((done) => {
    const entry = resolve(CELL, manifest.runtime.entry);
    if (!existsSync(entry)) fail(`runtime.entry not found: ${manifest.runtime.entry} (run the build with a valid source tree)`);

    mkdirSync(SOFTLET, { recursive: true });
    const log = openSync(LOG_FILE, "a");
    const startedAt = new Date().toISOString();

    function writeState(state, extra = {}) {
      const previous = previousRun();
      // An ephemeral port is only known to the software, so `exited` keeps it.
      const resolvedPort = state.state === "exited" && typeof previous.port === "number" ? previous.port : port === 0 ? null : port;
      writeRun({ ...previous, ...state, port: resolvedPort, ...extra });
    }

    const generation = spawn(process.execPath, [entry], {
      cwd: CELL,
      env: {
        ...process.env,
        SOFTLET_CELL_ROOT: CELL,
        // Only the launcher's child owns `.softlet/run.json`; a host started by
        // hand or by `pnpm dev` must not overwrite the launcher's run state.
        SOFTLET_LAUNCHER: "1",
        // 0 asks the software for an ephemeral port; explicit ports are honoured.
        PORT: String(port)
      },
      stdio: ["inherit", "pipe", "pipe"]
    });
    child = generation;

    const tee = (stream, sink) => {
      stream?.on("data", (chunk) => {
        writeSync(log, chunk);
        sink.write(chunk);
      });
    };
    tee(generation.stdout, process.stdout);
    tee(generation.stderr, process.stderr);

    writeState({ state: "starting", pid: generation.pid ?? null, startedAt });

    generation.on("error", (error) => {
      writeState({ state: "exited", startedAt, endedAt: new Date().toISOString(), error: String(error) });
      closeSync(log);
      fail(`cannot start ${manifest.runtime.entry}: ${error.message}`);
    });

    generation.on("exit", (code, signal) => {
      writeState({ state: "exited", pid: generation.pid ?? null, startedAt, exitCode: code, signal, endedAt: new Date().toISOString() });
      closeSync(log);
      if (child === generation) child = undefined;
      done(code ?? (signal === null ? 0 : 1));
    });
  });
}
