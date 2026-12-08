/**
 * Copy this cell into a new one.
 *
 *   pnpm cell:new <target> [--name name] [--drop a,b] [--no-git] [--smoke]
 *
 * The copy carries sources, docs, tools, tests and installed dependencies; it
 * drops version-control internals, artifacts and memory, takes a new name and an
 * ephemeral port, and starts a fresh repository so a broken copy can be read and
 * reverted from outside. No lineage is recorded: the copy is a peer.
 *
 * Creating is not accepting: `cell:new` checks the copy's structure (entry,
 * source packages, dependency links, identity) and leaves the first build to
 * `node start.js`. `--smoke` asks for the full build-and-boot here instead.
 */
import { cpSync, existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Top-level entries dropped from every copy: history, scratch space, artifacts,
 * memory. Only the first path segment counts — a `dist/` inside `node_modules`
 * is that dependency's source, not a build artifact.
 */
const DROPPED = [".git", ".tmp", "tmp", "coverage", "dist", ".softlet", "data"];

const IGNORE = `node_modules/
dist/
.softlet/
.stitcher/
coverage/
*.tsbuildinfo
tmp/
.tmp/
data/

# local secrets
.env
.env.*
!.env.example
`;

type Options = { target: string; name: string; drop: string[]; git: boolean; smoke: boolean };

function fail(message: string): never {
  console.error(`cell:new: ${message}`);
  process.exit(1);
}

function parseArgs(argv: string[]): Options {
  const positional: string[] = [];
  let name: string | undefined;
  let drop: string[] = [];
  let git = true;
  let smoke = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--name") {
      name = argv[++index];
      if (name === undefined || name === "") fail("--name needs a value");
    } else if (arg === "--drop") {
      const value = argv[++index];
      if (value === undefined || value === "") fail("--drop needs a value");
      drop = value.split(",").map((entry) => entry.trim()).filter((entry) => entry !== "");
    } else if (arg === "--no-git") {
      git = false;
    } else if (arg === "--smoke") {
      smoke = true;
    } else if (arg.startsWith("--")) {
      fail(`unknown option ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  const target = positional[0];
  if (target === undefined) fail("usage: pnpm cell:new <dir> [--name name] [--drop a,b] [--no-git] [--smoke]");
  if (positional.length > 1) fail("one target directory at a time");

  const resolved = resolve(target);
  if (resolved === ROOT || resolved.startsWith(ROOT + sep)) fail("target must be outside this cell");
  if (existsSync(resolved) && readdirSync(resolved).length > 0) fail(`${resolved} is not empty`);

  return { target: resolved, name: name ?? basename(resolved), drop, git, smoke };
}

const options = parseArgs(process.argv.slice(2));
const dropped = new Set([...DROPPED, ...options.drop]);

function copy(): void {
  cpSync(ROOT, options.target, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (path) => {
      const rel = relative(ROOT, path);
      if (rel === "") return true;
      if (dropped.has(rel.split(sep)[0] ?? "")) return false;
      return !rel.endsWith(".tsbuildinfo");
    }
  });
}

/**
 * pnpm records absolute project paths in its cache; a copy that carries them
 * names the parent, so they go. pnpm regenerates both on the next install.
 */
function dropPackageManagerCache(): void {
  for (const name of [".pnpm-workspace-state-v1.json", ".modules.yaml"]) {
    rmSync(join(options.target, "node_modules", name), { force: true });
  }
}

/** A copy is a peer: new name, ephemeral port, no memory. */
function reidentify(): void {
  const manifestPath = join(options.target, "agent.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    name?: string;
    runtime?: { entry?: string; port?: number };
  };
  manifest.name = options.name;
  if (manifest.runtime !== undefined) delete manifest.runtime.port;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  const packagePath = join(options.target, "package.json");
  const pkg = JSON.parse(readFileSync(packagePath, "utf8")) as { name?: string };
  pkg.name = `cell-${options.name}`;
  writeFileSync(packagePath, `${JSON.stringify(pkg, null, 2)}\n`);

  writeFileSync(join(options.target, ".gitignore"), IGNORE);
}

/**
 * Milliseconds, not a build: prove the copy is shaped like a cell. The first
 * build and boot belong to `node start.js` (or `--smoke`); `pnpm verify` runs
 * the full copy → clean build → boot path once as a regression test.
 */
function verifyStructure(): void {
  const required = ["agent.json", "package.json", "start.js", "packages", "node_modules"];
  const missing = required.filter((entry) => !existsSync(join(options.target, entry)));
  if (missing.length > 0) throw new Error(`copy is missing ${missing.join(", ")}`);

  const manifest = JSON.parse(readFileSync(join(options.target, "agent.json"), "utf8")) as {
    manifestVersion?: number;
    name?: string;
    runtime?: { entry?: string; port?: number };
  };
  if (manifest.manifestVersion !== 2) throw new Error("agent.json: manifestVersion is not 2");
  if (manifest.name !== options.name) throw new Error(`agent.json: name is ${String(manifest.name)}`);
  if (typeof manifest.runtime?.entry !== "string" || manifest.runtime.entry === "") {
    throw new Error("agent.json: runtime.entry is missing");
  }
  if (manifest.runtime?.port !== undefined) throw new Error("agent.json: runtime.port was not reset");

  const pkg = JSON.parse(readFileSync(join(options.target, "package.json"), "utf8")) as { name?: string };
  if (pkg.name !== `cell-${options.name}`) throw new Error(`package.json: name is ${String(pkg.name)}`);

  const packages = readdirSync(join(options.target, "packages"), { withFileTypes: true }).filter(
    (entry) => entry.isDirectory() && existsSync(join(options.target, "packages", entry.name, "package.json"))
  );
  if (packages.length === 0) throw new Error("packages/ has no package");

  for (const entry of packages) {
    const link = join(options.target, "node_modules", "@softlet", entry.name);
    let stat;
    try {
      stat = lstatSync(link);
    } catch {
      throw new Error(`dependency link missing: @softlet/${entry.name}`);
    }
    if (!stat.isSymbolicLink()) throw new Error(`dependency is not a link: @softlet/${entry.name}`);
    const target = readlinkSync(link);
    if (isAbsolute(target)) throw new Error(`dependency link points outside the cell: @softlet/${entry.name}`);
    const resolved = resolve(dirname(link), target);
    // pnpm links a workspace package to its source; `node start.js` relinks it
    // to dist/ before building. Both are inside this copy and both are valid.
    const source = join(options.target, "packages", entry.name);
    const artifact = join(options.target, "dist", entry.name);
    if (resolved !== source && resolved !== artifact) {
      throw new Error(`dependency link for @softlet/${entry.name} points at ${target}`);
    }
  }

  const kept = DROPPED.filter((entry) => existsSync(join(options.target, entry)));
  if (kept.length > 0) throw new Error(`copy kept ${kept.join(", ")}`);
}

/**
 * A fresh repository, not a fork: the copy's history starts here. The initial
 * commit is the baseline an outside repair can diff and revert against.
 */
function initGit(): boolean {
  const probe = spawnSync("git", ["--version"], { stdio: "ignore" });
  if (probe.status !== 0) {
    console.warn("cell:new: git not found; the copy is a plain folder");
    return false;
  }
  const identity = ["-c", "user.name=cell", "-c", "user.email=cell@localhost"];
  const run = (argv: string[]): void => {
    const result = spawnSync("git", [...identity, ...argv], { cwd: options.target, stdio: "inherit" });
    if (result.status !== 0) throw new Error(`git ${argv.join(" ")} failed`);
  };
  run(["init", "-b", "main"]);
  run(["add", "-A"]);
  run(["commit", "-m", `cell ${options.name}`]);
  return true;
}

async function smoke(): Promise<void> {
  console.log("cell:new: smoke testing `node start.js`");
  const child = spawn(process.execPath, ["start.js"], {
    cwd: options.target,
    env: {
      ...process.env,
      SOFTLET_CREDENTIALS: join(options.target, "no-credentials"),
      DEEPSEEK_API_KEY: ""
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  child.stdout?.on("data", (chunk) => (output += String(chunk)));
  child.stderr?.on("data", (chunk) => (output += String(chunk)));

  try {
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`start.js exited with ${child.exitCode}\n${output}`);
      const run = readRun();
      if (run?.state === "listening" && typeof run.port === "number") {
        const response = await fetch(`http://127.0.0.1:${run.port}/health`).catch(() => undefined);
        if (response?.ok === true) return;
      }
      await new Promise((wait) => setTimeout(wait, 200));
    }
    throw new Error(`health check timed out\n${output}`);
  } finally {
    child.kill("SIGTERM");
    await new Promise((wait) => setTimeout(wait, 500));
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}

function readRun(): { state?: string; port?: number } | undefined {
  const path = join(options.target, ".softlet", "run.json");
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as { state?: string; port?: number };
  } catch {
    return undefined;
  }
}

try {
  copy();
  dropPackageManagerCache();
  reidentify();
  verifyStructure();
  const git = options.git ? initGit() : false;
  if (!options.git) console.log("cell:new: --no-git; the copy is a plain folder");
  if (options.smoke) await smoke();
  else console.log("cell:new: structure ok; `node start.js` does the first build");
  console.log(`\ncell ${options.smoke ? "ready" : "created"}: ${options.target}`);
  console.log(`  name: ${options.name}  port: ephemeral (${options.smoke ? "see .softlet/run.json" : "written on first start"})`);
  console.log(`  git: ${git ? "repository with an initial commit" : "none"}`);
  console.log(`  dropped: ${[...dropped].join(", ")}`);
  console.log(options.smoke ? "  smoke: built and booted" : "  smoke: skipped (pass --smoke to build and boot now)");
  console.log("  no lineage: this copy is a peer");
} catch (error) {
  rmSync(options.target, { recursive: true, force: true });
  console.error(`cell:new failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
