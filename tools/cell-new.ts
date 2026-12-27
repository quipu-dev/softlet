/**
 * Copy this cell into a new one.
 *
 *   pnpm cell:new <target> [--name name] [--drop a,b] [--include a,b] [--no-git]
 *
 * The copy carries what git would ship: tracked files and untracked files that
 * are not ignored. Both derived trees stay behind — `dist/` is rebuilt and
 * `node_modules/` is installed by the caller — so a new cell starts clean,
 * configures its own, and is byte-for-byte what a clone would hand over
 * (ADR-DSX5WM23). The copy takes a new name and an ephemeral port and starts a
 * fresh repository so a broken copy can be read and reverted from outside. No
 * lineage is recorded: the copy is a peer.
 *
 * Creating is not accepting: `cell:new` checks the copy's structure (entry,
 * source packages, identity), leaves `pnpm install` and the first build to the
 * caller, and lets `node start.js` report the missing dependencies if the
 * caller forgets.
 */
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { MANIFEST_FORMAT, isCellId } from "../packages/cell-host/src/models.js";
import { isLocalStateName, isNestedGeneratedPath, topLevelCopySet, type CopySet } from "./copy-set.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Top-level entries dropped from every copy: history, scratch space, artifacts,
 * memory. Only the first path segment counts — a `dist/` inside `node_modules`
 * is that dependency's source, not a build artifact.
 */
const DROPPED = [".git", ".tmp", "tmp", "coverage", "dist", ".softlet", "data", "machines", ".stitcher", ".pytest_cache", "config.json"];

const IGNORE = `node_modules/
dist/
.softlet/
.stitcher/
coverage/
*.tsbuildinfo
tmp/
.tmp/
data/
/config.json

# local machine resources
/machines/

# local secrets
.env
.env.*
!.env.example
`;

type Options = {
  target: string;
  name: string;
  drop: string[];
  /** Ignored paths a reader really wants to carry anyway. */
  include: string[];
  git: boolean;
};

function fail(message: string): never {
  console.error(`cell:new: ${message}`);
  process.exit(1);
}

function parseArgs(argv: string[]): Options {
  const positional: string[] = [];
  let name: string | undefined;
  let drop: string[] = [];
  let include: string[] = [];
  let git = true;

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
    } else if (arg === "--include") {
      const value = argv[++index];
      if (value === undefined || value === "") fail("--include needs a value");
      include = value.split(",").map((entry) => entry.trim()).filter((entry) => entry !== "");
    } else if (arg === "--no-git") {
      git = false;
    } else if (arg.startsWith("--")) {
      fail(`unknown option ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  const target = positional[0];
  if (target === undefined) {
    fail("usage: pnpm cell:new <dir> [--name name] [--drop a,b] [--include a,b] [--no-git]");
  }
  if (positional.length > 1) fail("one target directory at a time");

  const resolved = resolve(target);
  if (resolved === ROOT || resolved.startsWith(ROOT + sep)) fail("target must be outside this cell");
  if (existsSync(resolved) && readdirSync(resolved).length > 0) fail(`${resolved} is not empty`);

  return { target: resolved, name: name ?? basename(resolved), drop, include, git };
}

const options = parseArgs(process.argv.slice(2));
if (options.include.includes("node_modules")) {
  fail("--include node_modules: dependencies are not part of the copy; run `pnpm install` in it");
}
const dropped = new Set([...DROPPED, ...options.drop]);

/** The software is what git ships; dependencies come from the lockfile. */
let copySet: CopySet;
try {
  copySet = topLevelCopySet(ROOT, {
    dropped,
    keep: [],
    ...(options.include.length === 0 ? {} : { include: options.include })
  });
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
if (copySet.source === "fallback") {
  console.warn("cell:new: not a git checkout; copying everything except the dropped entries");
}

function copy(): void {
  cpSync(ROOT, options.target, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (path) => {
      const rel = relative(ROOT, path);
      if (rel === "") return true;
      if (rel.endsWith(".tsbuildinfo")) return false;
      if (isNestedGeneratedPath(rel)) return false;
      const first = rel.split(sep)[0] ?? "";
      // Dependencies are the caller's install step, never carried: a copied
      // hoisted tree is a second physical copy of the store (ADR-DSX5WM23).
      if (first === "node_modules") return false;
      if (copySet.allow === undefined && isLocalStateName(first)) return false;
      return copySet.allow === undefined ? !dropped.has(first) : copySet.allow.has(first);
    }
  });
}

/** A copy is a peer: new id, new label, ephemeral port, no memory. */
function reidentify(): void {
  const manifestPath = join(options.target, "agent.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    format?: string;
    manifestVersion?: number;
    id?: string;
    name?: string;
    runtime?: { entry?: string; port?: number };
    model?: unknown;
  };
  manifest.format = MANIFEST_FORMAT;
  manifest.id = randomUUID();
  delete manifest.manifestVersion;
  manifest.name = options.name;
  // Identity only: the port and model are local config, and a copy does not
  // inherit someone else's machine settings.
  if (manifest.runtime !== undefined) delete manifest.runtime.port;
  delete manifest.model;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  const packagePath = join(options.target, "package.json");
  const pkg = JSON.parse(readFileSync(packagePath, "utf8")) as { name?: string };
  pkg.name = `cell-${String(manifest.id)}`;
  writeFileSync(packagePath, `${JSON.stringify(pkg, null, 2)}\n`);

  ensureIgnore();
}

/**
 * The child inherits the source's ignore rules and gains the entries a cell
 * needs. Overwriting would drop project-specific rules — and the source's
 * rules are part of the software.
 */
function ensureIgnore(): void {
  const file = join(options.target, ".gitignore");
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  const known = new Set(current.split("\n").map((line) => line.trim()));
  const missing = IGNORE.split("\n").filter((line) => line !== "" && !known.has(line.trim()));
  if (missing.length === 0 && current !== "") return;
  const prefix = current === "" || current.endsWith("\n") ? current : `${current}\n`;
  writeFileSync(file, `${prefix}${missing.join("\n")}\n`);
}

/**
 * Milliseconds, not a build: prove the copy is shaped like a cell. `pnpm
 * install`, the first build and the boot belong to the caller; `pnpm verify`
 * runs the full copy → install → clean build → boot path as a regression test.
 */
function verifyStructure(): void {
  const required = ["agent.json", "package.json", "start.js", "packages"];
  const missing = required.filter((entry) => !existsSync(join(options.target, entry)));
  if (missing.length > 0) throw new Error(`copy is missing ${missing.join(", ")}`);

  const manifest = JSON.parse(readFileSync(join(options.target, "agent.json"), "utf8")) as {
    format?: string;
    manifestVersion?: number;
    id?: string;
    name?: string;
    runtime?: { entry?: string; port?: number };
    model?: unknown;
  };
  if (manifest.format !== MANIFEST_FORMAT) throw new Error(`agent.json: format is ${String(manifest.format)}`);
  if (manifest.manifestVersion !== undefined) throw new Error("agent.json: manifestVersion was not removed");
  if (!isCellId(manifest.id)) throw new Error(`agent.json: id is ${String(manifest.id)}, expected lowercase UUID v4`);
  if (manifest.name !== options.name) throw new Error(`agent.json: name is ${String(manifest.name)}`);
  if (typeof manifest.runtime?.entry !== "string" || manifest.runtime.entry === "") {
    throw new Error("agent.json: runtime.entry is missing");
  }
  if (manifest.runtime?.port !== undefined) throw new Error("agent.json: runtime.port was not reset");
  if (manifest.model !== undefined) throw new Error("agent.json: model was not reset");

  const pkg = JSON.parse(readFileSync(join(options.target, "package.json"), "utf8")) as { name?: string };
  if (pkg.name !== `cell-${String(manifest.id)}`) throw new Error(`package.json: name is ${String(pkg.name)}`);

  const packages = readdirSync(join(options.target, "packages"), { withFileTypes: true }).filter(
    (entry) => entry.isDirectory() && existsSync(join(options.target, "packages", entry.name, "package.json"))
  );
  if (packages.length === 0) throw new Error("packages/ has no package");

  const kept = DROPPED.filter((entry) => existsSync(join(options.target, entry)));
  if (kept.length > 0) throw new Error(`copy kept ${kept.join(", ")}`);
  const localState = readdirSync(options.target).filter((entry) => isLocalStateName(entry));
  if (localState.length > 0) throw new Error(`copy kept local state: ${localState.join(", ")}`);

  // A copied folder that is itself a repository becomes a gitlink in the
  // child's first commit: its contents are not in this history and a clone
  // cannot fetch them. Refuse rather than publish that.
  const nested = findNestedRepos(options.target);
  if (nested.length > 0) throw new Error(`copy contains a nested repository: ${nested.join(", ")}`);
}

/** Directories below the copy root that contain their own `.git`. */
function findNestedRepos(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 8) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === "node_modules" || entry.name === "dist") continue;
      const path = join(dir, entry.name);
      if (entry.name === ".git") {
        found.push(relative(root, path));
        continue;
      }
      walk(path, depth + 1);
    }
  };
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === ".git" || entry.name === "node_modules" || entry.name === "dist") continue;
    walk(join(root, entry.name), 0);
  }
  return found;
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

try {
  copy();
  reidentify();
  verifyStructure();
  const git = options.git ? initGit() : false;
  if (!options.git) console.log("cell:new: --no-git; the copy is a plain folder");
  console.log("cell:new: structure ok; run `pnpm install`, then `node start.js`");
  console.log(`\ncell created: ${options.target}`);
  console.log(`  name: ${options.name}  id: ${String(JSON.parse(readFileSync(join(options.target, "agent.json"), "utf8")).id)}  port: ephemeral (written on first start)`);
  console.log(`  git: ${git ? "repository with an initial commit" : "none"}`);
  console.log("  dependencies: not copied; run `pnpm install` in the copy");
  console.log(`  dropped: ${[...dropped].join(", ")}`);
  const skipped = copySet.skipped.filter((entry) => entry !== "node_modules");
  if (skipped.length > 0) console.log(`  skipped (ignored): ${skipped.join(", ")}`);
  console.log("  build: `node start.js` does the first build");
  console.log("  no lineage: this copy is a peer");
} catch (error) {
  rmSync(options.target, { recursive: true, force: true });
  console.error(`cell:new failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
