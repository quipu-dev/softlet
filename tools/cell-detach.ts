/**
 * Detachment acceptance: copy one cell somewhere else and make it live there
 * without the repo, with the repo path masked when bwrap is available.
 *
 *   pnpm cell:detach <cell-dir> [--live] [--keep]
 *
 * The copy is checked for repo references, rebuilt from its own sources, then
 * booted, directly edited and (with --live) driven by a real model — all inside
 * an environment that has no repo path and no inherited secrets.
 *
 * The copy set is the same one `cell:new` uses (ADR-1SNQ5HMZ): tracked files plus
 * untracked non-ignored files plus `node_modules`, with VCS internals and run
 * traces dropped. A detached check should not carry local indexes either.
 */
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { topLevelCopySet, type CopySet } from "./copy-set.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const target = args.find((argument) => !argument.startsWith("--"));
const live = args.includes("--live");
const keep = args.includes("--keep");

if (target === undefined) {
  console.error("usage: pnpm cell:detach <cell-dir> [--live] [--keep]");
  process.exit(2);
}

const source = resolve(target);
if (!existsSync(join(source, "agent.json")) || !existsSync(join(source, "start.js"))) {
  console.error(`cell:detach: ${source} is not a cell`);
  process.exit(2);
}

const problems: string[] = [];
const steps: string[] = [];
function check(condition: boolean, message: string): void {
  if (condition) steps.push(`ok   ${message}`);
  else problems.push(message);
}

const stage = mkdtempSync(join(tmpdir(), "softlet-detach-"));
const cell = join(stage, "cell");
const home = join(cell, ".detach-home");
const temp = join(cell, ".detach-tmp");
const bwrap = canBwrap();
let server: ChildProcess | undefined;

/** VCS internals, run traces and the scratch dirs this tool creates. */
const DROPPED = [".git", ".softlet", ".detach-home", ".detach-tmp"];
let copySet: CopySet;
try {
  copySet = topLevelCopySet(source, { dropped: DROPPED, keep: ["node_modules"] });
} catch (error) {
  console.error(`cell:detach: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
}
if (copySet.source === "fallback") {
  console.warn("cell:detach: source is not a git checkout; copying everything except the dropped entries");
}

try {
  cpSync(source, cell, {
    recursive: true,
    preserveTimestamps: true,
    verbatimSymlinks: true,
    filter: (path) => {
      const rel = relative(source, path);
      if (rel === "") return true;
      const relative_ = rel.split(sep);
      if (relative_.some((segment) => DROPPED.includes(segment) || segment.startsWith(".detach-"))) return false;
      return copySet.allow === undefined ? true : copySet.allow.has(relative_[0] ?? "");
    }
  });
  if (copySet.skipped.length > 0) {
    steps.push(`ok   copy skips ignored: ${copySet.skipped.join(", ")}`);
  }
  // pnpm records absolute project paths in these; the copy names the source
  // machine, and `start.js` regenerates both on the next start.
  for (const name of [".pnpm-workspace-state-v1.json", ".modules.yaml"]) {
    rmSync(join(cell, "node_modules", name), { force: true });
  }
  mkdirSync(home, { recursive: true });
  mkdirSync(temp, { recursive: true });

  // 1. The copy must not point back at the repo or at anything outside itself.
  const escaped: string[] = [];
  const referenced: string[] = [];
  for (const file of walk(cell)) {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) {
      // Dependencies link to `dist/`, which the copy does not ship: a dangling
      // link is expected here as long as it resolves inside the copy.
      let resolved: string;
      try {
        resolved = realpathSync(file);
      } catch {
        resolved = resolve(dirname(file), readlinkSync(file));
      }
      if (resolved !== cell && !resolved.startsWith(cell + sep)) escaped.push(`${relative(cell, file)} -> ${resolved}`);
      continue;
    }
    if (!stat.isFile() || stat.size > 512 * 1024) continue;
    if (/\.(tgz|png|ico|woff2|map)$/.test(file)) continue;
    const text = readFileSync(file, "utf8");
    if (text.includes(REPO) || text.includes(REPO + sep)) referenced.push(relative(cell, file));
  }
  check(escaped.length === 0, `no symlink escapes the cell${escaped.length === 0 ? "" : `: ${escaped.join(", ")}`}`);
  check(referenced.length === 0, `no file names the repo${referenced.length === 0 ? "" : `: ${referenced.join(", ")}`}`);

  // 2. Everything below runs from the copy with a minimal environment, and
  //    with the repo path replaced by an empty mount when bwrap is present.
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    TMPDIR: temp,
    LANG: "C.UTF-8"
  };

  // 3. Artifacts are not shipped: the copy rebuilds them from its own sources.
  rmSync(join(cell, "dist"), { recursive: true, force: true });

  const key = live ? readKey() : undefined;
  server = spawnIn(env, {
    SOFTLET_CREDENTIALS: join(cell, "no-credentials"),
    SOFTLET_CONFIG_HOME: join(cell, "no-config-home"),
    ...(key === undefined ? {} : { DEEPSEEK_API_KEY: key })
  });
  let output = "";
  server.stdout?.on("data", (chunk) => (output += String(chunk)));
  server.stderr?.on("data", (chunk) => (output += String(chunk)));

  const run = await waitFor(() => {
    const state = readRun();
    return state?.state === "listening" && typeof state.port === "number" ? state : undefined;
  }, 120_000);
  check(run !== undefined, `detached cell rebuilds and boots${run === undefined ? `\n${output.slice(-600)}` : ""}`);
  check(existsSync(join(cell, "dist", "cell-host", "main.js")), "the build produced dist/cell-host/main.js");

  const port = run?.port ?? 0;
  const health = (await json(`http://127.0.0.1:${port}/health`)) as Record<string, unknown> | undefined;
  check(health?.ok === true, "health answers");
  check(health?.core === undefined, "health reports no core hash");

  const shell = await fetch(`http://127.0.0.1:${port}/`).catch(() => undefined);
  check(shell?.status === 200, "the shell is served");
  check((shell?.headers.get("content-type") ?? "").includes("text/html"), "the shell is html");

  // The copy is editable from outside: a write into its sources lands on disk,
  // and the next `node start.js` rebuilds it there.
  const probe = join(cell, "packages", "cell-host", "ui", "probe.txt");
  writeFileSync(probe, "direct-edit");
  check(existsSync(probe), "a direct edit lands in the copy");
  rmSync(probe, { force: true });

  if (live) {
    if (key === undefined) {
      problems.push("--live asked for a model turn but no key is configured outside the cell");
    } else {
      const token = `DETACH-${Date.now()}`;
      const response = await fetch(`http://127.0.0.1:${port}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: `写一个文件 docs/detach-probe.md，内容只有一行：${token}。其它什么都不要改。` })
      }).catch(() => undefined);
      const text = response === undefined ? "" : await response.text();
      check(text.includes('"type":"done"') && text.includes('"status":"completed"'), "a real model turn completes");
      const written = join(cell, "docs", "detach-probe.md");
      check(existsSync(written) && readFileSync(written, "utf8").includes(token), "the turn wrote into the copy");
    }
  }
} finally {
  if (server !== undefined) await stop(server);
  if (!keep) rmSync(stage, { recursive: true, force: true });
}

if (problems.length > 0) {
  console.error(`FAIL ${source}`);
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error(`  repo masked: ${bwrap ? "yes" : "no (bwrap unavailable)"}`);
  process.exit(1);
}
for (const step of steps) console.log(`PASS ${step}`);
console.log(`PASS ${source} detached to ${keep ? stage : "a temporary copy"}`);
console.log(`  repo masked: ${bwrap ? "yes" : "no (bwrap unavailable)"}`);

function readRun(): { state?: string; port?: number } | undefined {
  const path = join(cell, ".softlet", "run.json");
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as { state?: string; port?: number };
  } catch {
    return undefined;
  }
}

async function json(url: string): Promise<Record<string, unknown> | undefined> {
  const response = await fetch(url).catch(() => undefined);
  if (response?.ok !== true) return undefined;
  return (await response.json().catch(() => undefined)) as Record<string, unknown> | undefined;
}

function canBwrap(): boolean {
  const result = spawnSync("bwrap", ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "true"], {
    stdio: "ignore",
    timeout: 8_000
  });
  return result.status === 0;
}

function wrapper(argv: string[]): { file: string; argv: string[] } {
  if (!bwrap) return { file: process.execPath, argv };
  return {
    file: "bwrap",
    argv: [
      "--ro-bind", "/", "/",
      "--dev", "/dev",
      "--proc", "/proc",
      "--tmpfs", REPO,
      "--bind", cell, cell,
      "--chdir", cell,
      process.execPath,
      ...argv
    ]
  };
}

function spawnIn(env: Record<string, string>, extra: Record<string, string> = {}): ChildProcess {
  const spec = wrapper(["start.js"]);
  return spawn(spec.file, spec.argv, {
    cwd: cell,
    env: { ...env, ...extra },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true
  });
}

async function stop(child: ChildProcess): Promise<void> {
  const signal = (name: NodeJS.Signals): void => {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, name);
      else child.kill(name);
    } catch {
      child.kill(name);
    }
  };
  if (child.exitCode !== null) return;
  signal("SIGTERM");
  await new Promise((wait) => setTimeout(wait, 500));
  if (child.exitCode === null) signal("SIGKILL");
  child.stdout?.destroy();
  child.stderr?.destroy();
}

function readKey(): string | undefined {
  if (process.env.DEEPSEEK_API_KEY !== undefined && process.env.DEEPSEEK_API_KEY !== "") return process.env.DEEPSEEK_API_KEY;
  const file = join(homedir(), ".config", "softlet", "credentials.env");
  if (!existsSync(file)) return undefined;
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    const line = raw.trim();
    const index = line.indexOf("=");
    if (index > 0 && line.slice(0, index).trim() === "DEEPSEEK_API_KEY") {
      const value = line.slice(index + 1).trim();
      if (value !== "") return value;
    }
  }
  return undefined;
}

function walk(root: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) files.push(...walk(path));
    else files.push(path);
  }
  return files;
}

async function waitFor<T>(probe: () => T | undefined, timeout: number): Promise<T | undefined> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = probe();
    if (value !== undefined) return value;
    await new Promise((wait) => setTimeout(wait, 200));
  }
  return undefined;
}
