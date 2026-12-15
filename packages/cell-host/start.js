#!/usr/bin/env node
/**
 * Cell launcher: dependencies → rebuild stale artifacts → run `runtime.entry`.
 *
 * Plain ESM with no imports outside `node:` so a cell whose source is broken
 * can still be repaired from outside. `agent.json` is the only contract read.
 *
 *   node start.js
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
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync
} from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CELL = dirname(fileURLToPath(import.meta.url));
const MANIFEST = join(CELL, "agent.json");
const SOFTLET = join(CELL, ".softlet");
const RUN_FILE = join(SOFTLET, "run.json");
const LOG_FILE = join(SOFTLET, "run.log");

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

const MANIFEST_FORMAT = "01M9WJKG022D2QB71QA3JEESPX";
const manifest = readJson(MANIFEST);
const manifestFormat =
  typeof manifest.format === "string" && manifest.format !== ""
    ? manifest.format
    : manifest.manifestVersion === 2
      ? MANIFEST_FORMAT
      : undefined;
if (manifestFormat !== MANIFEST_FORMAT) {
  fail(`agent.json: manifest format "${String(manifestFormat ?? "")}" is not "${MANIFEST_FORMAT}"`);
}
if (typeof manifest.id !== "string" || manifest.id === "") fail("agent.json: id is required");
if (typeof manifest.name !== "string" || manifest.name === "") fail("agent.json: name is required");
if (typeof manifest.runtime?.entry !== "string" || manifest.runtime.entry === "") {
  fail("agent.json: runtime.entry is required");
}

const sourceRoot = resolve(CELL, manifest.source ?? "packages");
const outRoot = resolve(CELL, manifest.out ?? "dist");
const packages = sortByDependencies(listPackages(sourceRoot));
if (packages.length === 0) fail(`no packages under ${relative(CELL, sourceRoot)}/`);

checkDependencies();
const running = runningPid();
if (running !== undefined) fail(`already running (pid ${running}); see ${relative(CELL, RUN_FILE)}`);
// Links come first so the first build can resolve workspace packages by name.
linkPackages();
if (needsBuild()) build();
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
        closeSync(log);
        fail(`build failed in ${basename(pkg.dir)}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
      }
    }
    writeArtifactManifest(pkg, outDir);
    const shell = join(pkg.dir, "shell");
    if (existsSync(shell)) cpSync(shell, join(outDir, "shell"), { recursive: true });
  }
  closeSync(log);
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
  if (configured === undefined || configured === null) return 0;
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
    return error?.code === "EPERM" ? state.pid : undefined;
  }
}

function writeRun(state) {
  mkdirSync(SOFTLET, { recursive: true });
  writeFileSync(RUN_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

function run(port) {
  const entry = resolve(CELL, manifest.runtime.entry);
  if (!existsSync(entry)) fail(`runtime.entry not found: ${manifest.runtime.entry} (run the build with a valid source tree)`);

  mkdirSync(SOFTLET, { recursive: true });
  const log = openSync(LOG_FILE, "a");
  const startedAt = new Date().toISOString();
  const child = spawn(process.execPath, [entry], {
    cwd: CELL,
    env: {
      ...process.env,
      SOFTLET_CELL_ROOT: CELL,
      // 0 asks the software for an ephemeral port; explicit ports are honoured.
      PORT: String(port)
    },
    stdio: ["inherit", "pipe", "pipe"]
  });

  const tee = (stream, sink) => {
    stream?.on("data", (chunk) => {
      writeSync(log, chunk);
      sink.write(chunk);
    });
  };
  tee(child.stdout, process.stdout);
  tee(child.stderr, process.stderr);

  writeRun({ state: "starting", pid: child.pid ?? null, port: port === 0 ? null : port, startedAt });

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      try {
        child.kill(signal);
      } catch {
        // already gone
      }
    });
  }

  child.on("error", (error) => {
    writeRun({ state: "exited", exitCode: null, signal: null, startedAt, endedAt: new Date().toISOString(), error: String(error) });
    closeSync(log);
    fail(`cannot start ${manifest.runtime.entry}: ${error.message}`);
  });

  child.on("exit", (code, signal) => {
    let listening = null;
    try {
      listening = JSON.parse(readFileSync(RUN_FILE, "utf8")).port ?? null;
    } catch {
      // no run file left
    }
    writeRun({
      state: "exited",
      pid: child.pid ?? null,
      port: listening,
      startedAt,
      exitCode: code,
      signal,
      endedAt: new Date().toISOString()
    });
    closeSync(log);
    process.exit(code ?? (signal === null ? 0 : 1));
  });
}
