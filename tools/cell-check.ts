/**
 * Acceptance check for one cell folder.
 *
 *   pnpm cell:check <dir>
 *
 * Verifies the v2 contract without touching the repo: the folder carries its own
 * sources and dependencies, `node start.js` builds and serves it, and the
 * manifest, run trace and HTTP surface agree. It does not judge whether the
 * software inside is any good.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";

const dir = process.argv[2];
if (dir === undefined) {
  console.error("usage: pnpm cell:check <dir>");
  process.exit(2);
}

const HOME_PREFIX = "/" + "home/";
const CELL = resolve(dir);
const problems: string[] = [];

function check(condition: boolean, message: string): void {
  if (!condition) problems.push(message);
}

for (const entry of ["agent.json", "package.json", "start.js", "AGENTS.md", "app/index.html"]) {
  check(existsSync(join(CELL, entry)), `missing ${entry}`);
}
for (const name of ["kernel", "planner", "session", "cell-host"]) {
  check(existsSync(join(CELL, "packages", name, "src")), `missing packages/${name}/src`);
}

const manifest = JSON.parse(readFileSync(join(CELL, "agent.json"), "utf8")) as {
  manifestVersion?: number;
  name?: string;
  runtime?: { entry?: string; port?: number };
  core?: unknown;
};
check(manifest.manifestVersion === 2, `manifestVersion is ${String(manifest.manifestVersion)}, expected 2`);
check(typeof manifest.name === "string" && manifest.name !== "", "manifest.name missing");
check(typeof manifest.runtime?.entry === "string" && manifest.runtime.entry !== "", "manifest.runtime.entry missing");
check(manifest.core === undefined, "manifest still records core");

// Sources travel; build output and installed dependencies do not name the repo.
for (const file of walkSources(CELL)) {
  const text = readFileSync(file, "utf8");
  const relative = file.slice(CELL.length + 1);
  check(relative.endsWith("package.json") || !text.includes("workspace:*"), `workspace protocol outside a package manifest: ${relative}`);
  check(!text.includes(HOME_PREFIX), `absolute home path in ${relative}`);
  check(!/sk-[A-Za-z0-9]{16}/.test(text), `possible key in ${relative}`);
}

const child = spawn(process.execPath, ["start.js"], {
  cwd: CELL,
  env: {
    ...process.env,
    SOFTLET_CREDENTIALS: join(CELL, ".no-credentials"),
    DEEPSEEK_API_KEY: ""
  },
  stdio: ["ignore", "pipe", "pipe"],
  detached: true
});
let output = "";
child.stdout?.on("data", (chunk) => (output += String(chunk)));
child.stderr?.on("data", (chunk) => (output += String(chunk)));

try {
  const run = await waitFor(() => {
    const state = readRun();
    return state?.state === "listening" && typeof state.port === "number" ? state : undefined;
  }, 90_000);
  check(run !== undefined, `node start.js never listened\n${output.slice(-800)}`);

  const port = run?.port;
  if (port !== undefined) {
    const base = `http://127.0.0.1:${port}`;
    const health = await json(`${base}/health`);
    check(health?.ok === true, `health not ok: ${JSON.stringify(health)}`);
    check(health?.cell === manifest.name, `health cell mismatch: ${String(health?.cell)}`);
    check(health?.core === undefined, "health still reports a core hash");

    const index = await fetch(`${base}/`).catch(() => undefined);
    check(index?.status === 200, "index.html not served");
    check((index?.headers.get("content-type") ?? "").includes("text/html"), "index is not html");

    const app = await fetch(`${base}/app/`).catch(() => undefined);
    check(app?.status === 200, "app preview not served");

    const history = (await json(`${base}/api/history`)) as { messages?: unknown[] } | undefined;
    check(Array.isArray(history?.messages), "history payload missing messages");

    const sessions = (await json(`${base}/api/sessions`)) as { current?: string; sessions?: unknown[] } | undefined;
    check(typeof sessions?.current === "string" && sessions.current !== "", "sessions current missing");
    check(Array.isArray(sessions?.sessions), "sessions payload missing list");

    // A second instance must be refused instead of fighting for the same folder.
    const second = await runOnce();
    check(second.code === 1, `second instance exited ${String(second.code)}`);
    check(second.stderr.includes("already running"), `second instance said: ${second.stderr.trim().slice(-200)}`);
  }
} finally {
  await stop(child);
}

if (problems.length > 0) {
  console.error(`FAIL ${CELL}`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log(`PASS ${CELL}`);
console.log(`  cell=${String(manifest.name)} entry=${String(manifest.runtime?.entry)}`);
console.log(`  port=${String(readRun()?.port ?? "?")} trace=.softlet/run.json`);

function readRun(): { state?: string; port?: number } | undefined {
  const path = join(CELL, ".softlet", "run.json");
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

function runOnce(): Promise<{ code: number | null; stderr: string }> {
  return new Promise((done) => {
    const runChild = spawn(process.execPath, ["start.js"], {
      cwd: CELL,
      env: { ...process.env, SOFTLET_CREDENTIALS: join(CELL, ".no-credentials"), DEEPSEEK_API_KEY: "" },
      stdio: ["ignore", "ignore", "pipe"]
    });
    let stderr = "";
    runChild.stderr?.on("data", (chunk) => (stderr += String(chunk)));
    runChild.on("exit", (code) => done({ code, stderr }));
  });
}

function walkSources(root: string): string[] {
  const files: string[] = [];
  const skip = new Set(["node_modules", "dist", "data", ".softlet"]);
  const walk = (path: string): void => {
    if (path.slice(root.length + 1).split(/[\\/]/).some((segment) => skip.has(segment))) return;
    const stat = statSync(path);
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path)) walk(join(path, entry));
      return;
    }
    if (/\.(tgz|png|ico|woff2|map|tsbuildinfo)$/.test(path)) return;
    if (stat.size > 512 * 1024) return;
    files.push(path);
  };
  for (const entry of ["agent.json", "package.json", "pnpm-workspace.yaml", "AGENTS.md", "start.js", "app", "packages"]) {
    const path = join(root, entry);
    if (existsSync(path)) walk(path);
  }
  return files;
}

async function stop(target: ChildProcess): Promise<void> {
  const signal = (name: NodeJS.Signals): void => {
    try {
      if (target.pid !== undefined) process.kill(-target.pid, name);
      else target.kill(name);
    } catch {
      target.kill(name);
    }
  };
  if (target.exitCode !== null) return;
  signal("SIGTERM");
  await new Promise((wait) => setTimeout(wait, 400));
  if (target.exitCode === null) signal("SIGKILL");
  target.stdout?.destroy();
  target.stderr?.destroy();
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
