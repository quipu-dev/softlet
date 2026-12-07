#!/usr/bin/env node
/**
 * Cell launcher: dependencies → rebuild stale artifacts → run `runtime.entry`.
 *
 * Plain ESM with no imports outside `node:` so a cell whose source is broken
 * can still be repaired from outside. `agent.json` is the only contract read.
 *
 *   node start.js                 # build if stale, then run
 *   node start.js --watch         # ... and rebuild + restart on source changes
 *   node start.js --build-only    # build, then exit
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
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  watch,
  writeFileSync,
  writeSync
} from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const CELL = dirname(fileURLToPath(import.meta.url));
const MANIFEST = join(CELL, "agent.json");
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

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return fail(`${relative(CELL, path)}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const manifest = readJson(MANIFEST);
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
  if (flag !== "--watch" && flag !== "--build-only") fail(`unknown option ${flag}`);
}
const watchMode = flags.has("--watch");
const buildOnly = flags.has("--build-only");

checkDependencies();
const running = runningPid();
if (running !== undefined) fail(`already running (pid ${running}); see ${relative(CELL, RUN_FILE)}`);
// Links come first so the first build can resolve workspace packages by name.
linkPackages();
rotateLog();
if (buildOnly) process.exit(build() ? 0 : 1);
if (needsBuild() && !build()) process.exit(1);
run(await choosePort());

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
  // A build failure is the most likely reason a cell will not start; it belongs
  // in the same log as the entry's output.
  mkdirSync(SOFTLET, { recursive: true });
  const log = openSync(LOG_FILE, "a");
  for (const pkg of packages) {
    const outDir = outDirOf(pkg);
    rmSync(outDir, { recursive: true, force: true });
    mkdirSync(outDir, { recursive: true });
    // Each package owns its build; the launcher only sets where the artifact goes.
    const script = pkg.pkg.scripts?.build;
    if (typeof script === "string" && script !== "") {
      try {
        execFileSync("sh", ["-c", script], {
          cwd: pkg.dir,
          env: { ...process.env, OUT_DIR: outDir, PATH: `${bin}:${process.env.PATH ?? ""}` },
          stdio: ["inherit", log, log]
        });
      } catch (error) {
        console.error(
          `start: build failed in ${basename(pkg.dir)}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`
        );
        closeSync(log);
        return false;
      }
    }
    writeArtifactManifest(pkg, outDir);
    const shell = join(pkg.dir, "shell");
    if (existsSync(shell)) cpSync(shell, join(outDir, "shell"), { recursive: true });
  }
  closeSync(log);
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

function linkPackages() {
  const scope = join(CELL, "node_modules", "@softlet");
  mkdirSync(scope, { recursive: true });
  for (const pkg of packages) {
    const link = join(scope, basename(pkg.dir));
    // unlink, not rm: a link whose artifact was deleted is dangling.
    try {
      unlinkSync(link);
    } catch {
      // nothing to replace
    }
    symlinkSync(relative(dirname(link), outDirOf(pkg)), link, "dir");
  }
}

async function choosePort() {
  const configured = manifest.runtime.port;
  // A watched cell restarts, and the browser tab must keep talking to the same
  // address, so pin the first free port instead of asking for a new one each time.
  if (configured === undefined || configured === null) return watchMode ? await freePort() : 0;
  const port = Number(configured);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`agent.json: runtime.port ${String(configured)} is not a port`);
  await new Promise((done, reject) => {
    const probe = createServer();
    probe.once("error", (error) => reject(error));
    probe.listen(port, "127.0.0.1", () => probe.close(() => done(undefined)));
  }).catch(() => fail(`port ${port} is already in use`));
  return port;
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
  if (typeof state.pid !== "number") return undefined;
  try {
    process.kill(state.pid, 0);
    return state.pid;
  } catch (error) {
    if (error?.code === "EPERM") return state.pid;
    // The file outlived the process (`kill -9`, a crash): take the cell over.
    console.log(`start: taking over a stale run.json (pid ${state.pid} is gone)`);
    return undefined;
  }
}

function writeRun(state) {
  mkdirSync(SOFTLET, { recursive: true });
  writeFileSync(RUN_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

function freePort() {
  return new Promise((done) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => done(port));
    });
  });
}

function debounce(fn, ms) {
  let timer;
  return () => {
    clearTimeout(timer);
    timer = setTimeout(fn, ms);
  };
}

function run(port) {
  const entry = resolve(CELL, manifest.runtime.entry);
  if (!existsSync(entry)) fail(`runtime.entry not found: ${manifest.runtime.entry} (run the build with a valid source tree)`);

  mkdirSync(SOFTLET, { recursive: true });
  const log = openSync(LOG_FILE, "a");
  const exits = [];
  let restarts = 0;
  let child;
  let restarting = false;
  let stopping = false;

  function writeState(state, extra = {}) {
    writeRun({ ...state, port: port === 0 ? null : port, restarts, ...extra });
  }

  function tee(stream, sink) {
    stream?.on("data", (chunk) => {
      writeSync(log, chunk);
      sink.write(chunk);
    });
  }

  function start() {
    const startedAt = new Date().toISOString();
    const me = spawn(process.execPath, [entry], {
      cwd: CELL,
      env: {
        ...process.env,
        SOFTLET_CELL_ROOT: CELL,
        // 0 asks the software for an ephemeral port; explicit ports are honoured.
        PORT: String(port)
      },
      stdio: ["inherit", "pipe", "pipe"]
    });
    child = me;
    tee(me.stdout, process.stdout);
    tee(me.stderr, process.stderr);
    writeState({ state: "starting", pid: me.pid ?? null, startedAt });

    me.on("error", (error) => {
      writeState({ state: "exited", startedAt, endedAt: new Date().toISOString(), error: String(error) });
      closeSync(log);
      fail(`cannot start ${manifest.runtime.entry}: ${error.message}`);
    });

    me.on("exit", (code, signal) => {
      writeState({ state: "exited", pid: me.pid ?? null, startedAt, exitCode: code, signal, endedAt: new Date().toISOString() });
      if (stopping) {
        closeSync(log);
        process.exit(code ?? (signal === null ? 0 : 1));
      }
      // A restart already owns bringing the child back; do not race it.
      if (restarting) return;
      if (!watchMode) {
        closeSync(log);
        process.exit(code ?? (signal === null ? 0 : 1));
      }
      // A watched cell comes back by itself; a loop of deaths is a real error.
      const now = Date.now();
      exits.push(now);
      while (exits.length > 0 && now - (exits[0] ?? 0) > 10_000) exits.shift();
      if (exits.length > 5) {
        console.error("start: the cell keeps exiting; stopping");
        closeSync(log);
        process.exit(1);
      }
      setTimeout(() => void restart("exit"), 300);
    });
  }

  function stop() {
    // Capture the process: by the time the deadline fires, `child` may be the next one.
    const me = child;
    return new Promise((done) => {
      if (me === undefined || me.exitCode !== null) return done();
      const deadline = setTimeout(() => {
        try {
          me.kill("SIGKILL");
        } catch {
          // already gone
        }
      }, 3000);
      deadline.unref();
      me.once("exit", () => {
        clearTimeout(deadline);
        done();
      });
      me.kill("SIGTERM");
    });
  }

  async function restart(reason) {
    if (restarting || stopping) return;
    restarting = true;
    if (reason === "source") {
      console.log("start: source changed, rebuilding");
      if (!build()) {
        console.warn("start: build failed; the running cell keeps its artifact");
        restarting = false;
        return;
      }
      linkPackages();
    }
    restarts += 1;
    rotateLog();
    await stop();
    restarting = false;
    console.log(`start: restart ${restarts} (${reason})`);
    start();
  }

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      stopping = true;
      try {
        child?.kill(signal);
      } catch {
        // already gone
      }
    });
  }

  start();

  if (watchMode) {
    const onChange = debounce(() => void restart("source"), 250);
    watch(sourceRoot, { recursive: true }, (_event, path) => {
      if (typeof path !== "string") return;
      // Sources and the package manifest rebuild; build output and dependencies do not.
      if (path.split(sep).some((segment) => segment === "dist" || segment === "node_modules" || segment.startsWith("."))) return;
      onChange();
    });
    watch(MANIFEST, () => onChange());
    console.log(`start: watching ${relative(CELL, sourceRoot)}/*/src (restarts on change)`);
  }
}
