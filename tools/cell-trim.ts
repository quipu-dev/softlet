/**
 * Trim one full cell out of this repository.
 *
 *   pnpm cell:trim <target> [--name name] [--drop a,b]
 *
 * The copy carries the sources, the docs and the installed dependencies; it
 * drops version-control internals, scratch space and memory, takes a new name
 * and an ephemeral port, then proves it starts with `node start.js`. No lineage
 * is recorded: the copy is a peer, not a descendant.
 */
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Top-level entries dropped from every copy: history, scratch space, artifacts,
 * memory. Only the first path segment counts — a `dist/` inside `node_modules`
 * is that dependency's source, not a build artifact.
 */
const DROPPED = [".git", ".tmp", "tmp", "coverage", "spikes", "instances", ".softlet", "dist"];

const options = parseArgs(process.argv.slice(2));
const dropped = new Set([...DROPPED, ...options.drop]);

type Options = { target: string; name: string; drop: string[] };

function fail(message: string): never {
  console.error(`cell:trim: ${message}`);
  process.exit(1);
}

function parseArgs(argv: string[]): Options {
  const positional: string[] = [];
  let name: string | undefined;
  let drop: string[] = [];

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
    } else if (arg.startsWith("--")) {
      fail(`unknown option ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  const target = positional[0];
  if (target === undefined) fail("usage: pnpm cell:trim <dir> [--name name] [--drop a,b]");
  if (positional.length > 1) fail("one target directory at a time");

  const resolved = resolve(target);
  if (resolved === ROOT || resolved.startsWith(ROOT + sep)) fail("target must be outside the repo");
  if (existsSync(resolved) && readdirSync(resolved).length > 0) fail(`${resolved} is not empty`);

  return { target: resolved, name: name ?? basename(resolved), drop };
}

function copy(dropped: Set<string>): void {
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
}

async function smoke(): Promise<void> {
  console.log("cell:trim: smoke testing `node start.js`");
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
  copy(dropped);
  reidentify();
  await smoke();
  console.log(`\ncell ready: ${options.target}`);
  console.log(`  name: ${options.name}  port: ephemeral (see .softlet/run.json)`);
  console.log("  cd <cell> && node start.js");
  console.log(`  dropped: ${[...dropped].join(", ")}`);
  console.log("  no lineage: this copy is a peer");
} catch (error) {
  rmSync(options.target, { recursive: true, force: true });
  console.error(`cell:trim failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
