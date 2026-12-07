/**
 * Detachment acceptance: copy one cell somewhere else and make it live there
 * without the repo, with the repo path masked when bwrap is available.
 *
 *   pnpm cell:detach <cell-dir> [--live] [--keep]
 *
 * The copy is checked for repo references, then sealed core, growth
 * (commit + reject + rollback) and the HTTP surface are exercised inside an
 * environment that has no repo path and no inherited secrets.
 */
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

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
if (!existsSync(join(source, "agent.json")) || !existsSync(join(source, "core", "main.js"))) {
  console.error(`cell:detach: ${source} is not a cell`);
  process.exit(2);
}

const PROBE = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CellStore } from "./core/transaction.js";

const store = new CellStore(process.cwd());
const out = { start: store.currentGeneration(), core: store.verifyCore() };
let candidate = store.begin();
writeFileSync(join(candidate.dir, "app.js"), "window.DETACHED = 'ok';\\n");
out.good = (await store.commit(candidate)).ok;
out.afterGood = store.currentGeneration();
candidate = store.begin();
writeFileSync(join(candidate.dir, "broken.js"), "const = ;\\n");
out.bad = (await store.commit(candidate)).ok;
out.afterBad = store.currentGeneration();
out.rollback = store.rollback();
out.afterRollback = store.currentGeneration();
console.log("PROBE:" + JSON.stringify(out));
`;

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
const port = await freePort();
const bwrap = canBwrap();
let server: ChildProcess | undefined;

try {
  cpSync(source, cell, {
    recursive: true,
    preserveTimestamps: true,
    verbatimSymlinks: true,
    filter: (path) => !path.includes(`${sep}.softlet${sep}check${sep}`) && !path.includes(`${sep}.detach-`)
  });
  mkdirSync(home, { recursive: true });
  mkdirSync(temp, { recursive: true });

  // 1. The copy must not point back at the repo or at anything outside itself.
  const escaped: string[] = [];
  const referenced: string[] = [];
  for (const file of walk(cell)) {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) {
      const resolved = realpathSync(file);
      if (resolved !== cell && !resolved.startsWith(cell + sep)) escaped.push(`${relative(cell, file)} -> ${resolved}`);
      continue;
    }
    if (!stat.isFile() || stat.size > 512 * 1024) continue;
    if (/\.(tgz|png|ico|woff2)$/.test(file)) continue;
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

  const verified = run(["core/cli.js", "verify"], env);
  check(verified.code === 0 && verified.stdout.includes("core ok"), `core verifies in the copy${verified.code === 0 ? "" : `: ${verified.stderr.slice(-200)}`}`);

  const probe = join(cell, ".detach-probe.mjs");
  writeFileSync(probe, PROBE);
  const grown = run([".detach-probe.mjs"], env);
  const result = parseProbe(grown.stdout);
  check(result !== undefined, `growth probe ran${result === undefined ? `: ${grown.stderr.slice(-400)}` : ""}`);
  if (result !== undefined) {
    check(result.core === "ok", "core is intact after the copy");
    check(result.good === true, "a checked generation commits");
    check(result.afterGood === result.start + 1 || result.afterGood > result.start, `current advances (${result.start} -> ${result.afterGood})`);
    check(result.bad === false, "a broken generation is rejected");
    check(result.afterBad === result.afterGood, "a rejected generation leaves current alone");
    check(result.afterRollback === result.start, `rollback returns to ${result.start}`);
  }
  rmSync(probe, { force: true });

  // 3. Boot the copy and read its surface.
  const key = live ? readKey() : undefined;
  server = spawnIn(["core/main.js"], env, {
    PORT: String(port),
    SOFTLET_CREDENTIALS: join(cell, "no-credentials"),
    ...(key === undefined ? {} : { DEEPSEEK_API_KEY: key })
  });
  let output = "";
  server.stdout?.on("data", (chunk) => (output += String(chunk)));
  server.stderr?.on("data", (chunk) => (output += String(chunk)));
  const health = await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/health`).catch(() => undefined);
    return response?.ok === true ? ((await response.json()) as Record<string, unknown>) : undefined;
  }, 15_000);
  check(health?.ok === true, `detached cell boots${health === undefined ? `\n${output.slice(-500)}` : ""}`);
  check(health?.core === "ok", "health reports an intact core");
  check(Number(health?.generation) >= 1, `serving generation ${String(health?.generation)}`);

  const app = await fetch(`http://127.0.0.1:${port}/app/`).catch(() => undefined);
  check(app?.status === 200, "app preview is served");

  if (live) {
    if (key === undefined) {
      problems.push("--live asked for a model turn but no key is configured outside the cell");
    } else {
      const response = await fetch(`http://127.0.0.1:${port}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "把首页的大标题改成「脱离验证」，其它都不要动。" })
      }).catch(() => undefined);
      const text = response === undefined ? "" : await response.text();
      check(text.includes('"type":"transaction"') && text.includes('"status":"committed"'), "a real model turn commits through the transaction");
      const preview = await (await fetch(`http://127.0.0.1:${port}/app/`)).text();
      check(preview.includes("脱离验证"), "the committed generation is what the browser gets");
    }
  }
} finally {
  if (server !== undefined) await stop(server);
  rmSync(stage, { recursive: true, force: true });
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
if (!keep) rmSync(stage, { recursive: true, force: true });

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

function spawnIn(argv: string[], env: Record<string, string>, extra: Record<string, string> = {}): ChildProcess {
  const spec = wrapper(argv);
  return spawn(spec.file, spec.argv, {
    cwd: cell,
    env: { ...env, ...extra },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true
  });
}

function run(argv: string[], env: Record<string, string>): { code: number; stdout: string; stderr: string } {
  const spec = wrapper(argv);
  const result = spawnSync(spec.file, spec.argv, { cwd: cell, env, encoding: "utf8", timeout: 120_000 });
  return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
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
  await new Promise((wait) => setTimeout(wait, 400));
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

function parseProbe(stdout: string): Record<string, unknown> | undefined {
  const line = stdout.split("\n").find((row) => row.startsWith("PROBE:"));
  if (line === undefined) return undefined;
  try {
    return JSON.parse(line.slice("PROBE:".length)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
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

function freePort(): Promise<number> {
  return new Promise((done) => {
    const net = createNetServer();
    net.listen(0, "127.0.0.1", () => {
      const address = net.address();
      const value = typeof address === "object" && address !== null ? address.port : 0;
      net.close(() => done(value));
    });
  });
}

async function waitFor<T>(probe: () => Promise<T | undefined>, timeout: number): Promise<T | undefined> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== undefined) return value;
    await new Promise((wait) => setTimeout(wait, 150));
  }
  return undefined;
}
