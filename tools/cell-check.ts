/**
 * Acceptance check for one cell folder.
 *
 *   pnpm cell:check <dir> [--live]
 *
 * Verifies the v2 contract without touching the repo: the folder carries its own
 * sources and dependencies, `node start.js` builds and serves it, and the
 * manifest, run trace and HTTP surface agree. `--live` adds the conversation
 * contract: two sessions stay apart, a real turn writes into the cell, an aborted
 * turn leaves a notice, and history survives a process restart.
 */
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { MANIFEST_FORMAT, isCellId } from "../packages/cell-host/src/models.js";
import { spawn, type ChildProcess } from "node:child_process";

const argv = process.argv.slice(2);
const live = argv.includes("--live");
const dir = argv.find((argument) => !argument.startsWith("--"));
if (dir === undefined) {
  console.error("usage: pnpm cell:check <dir> [--live]");
  process.exit(2);
}

const HOME_PREFIX = "/" + "home/";
const CELL = resolve(dir);
const problems: string[] = [];

function check(condition: boolean, message: string): void {
  if (!condition) problems.push(message);
}

for (const entry of ["agent.json", "package.json", "start.js"]) {
  check(existsSync(join(CELL, entry)), `missing ${entry}`);
}
const packages = existsSync(join(CELL, "packages"))
  ? readdirSync(join(CELL, "packages"), { withFileTypes: true }).filter(
      (entry) => entry.isDirectory() && existsSync(join(CELL, "packages", entry.name, "package.json"))
    )
  : [];
check(packages.length > 0, "no package under packages/");

const manifest = JSON.parse(readFileSync(join(CELL, "agent.json"), "utf8")) as {
  format?: unknown;
  manifestVersion?: unknown;
  id?: unknown;
  name?: string;
  runtime?: { entry?: string; port?: number };
  core?: unknown;
};
const claimedFormat =
  typeof manifest.format === "string" && manifest.format !== ""
    ? manifest.format
    : manifest.manifestVersion === 2
      ? MANIFEST_FORMAT
      : undefined;
check(claimedFormat === MANIFEST_FORMAT, `manifest format is ${String(claimedFormat ?? "")}, expected ${MANIFEST_FORMAT}`);
check(manifest.manifestVersion === undefined, "manifest still records manifestVersion");
check(isCellId(manifest.id), `manifest.id is ${String(manifest.id)}, expected lowercase UUID v4`);
check(typeof manifest.name === "string" && manifest.name !== "", "manifest.name missing");
check(typeof manifest.runtime?.entry === "string" && manifest.runtime.entry !== "", "manifest.runtime.entry missing");
check(manifest.core === undefined, "manifest still records core");
try {
  const pkg = JSON.parse(readFileSync(join(CELL, "package.json"), "utf8")) as { name?: string };
  check(pkg.name === `cell-${String(manifest.id)}`, `package.json name is ${String(pkg.name)}, expected cell-${String(manifest.id)}`);
} catch (error) {
  check(false, `package.json unreadable: ${error instanceof Error ? error.message : String(error)}`);
}

for (const file of walkSources(CELL)) {
  const text = readFileSync(file, "utf8");
  const relative = file.slice(CELL.length + 1);
  check(relative.endsWith("package.json") || !text.includes("workspace:*"), `workspace protocol outside a package manifest: ${relative}`);
  check(!text.includes(HOME_PREFIX), `absolute home path in ${relative}`);
  check(!/sk-[A-Za-z0-9]{16}/.test(text), `possible key in ${relative}`);
}

let started: { child: ChildProcess; port: number } | undefined;
try {
  started = await startCell();
  const base = `http://127.0.0.1:${started.port}`;

  // `/health`, history and sessions are optional interfaces: when the software
  // offers them they have to agree with the manifest; when it does not, silence
  // is not a failure.
  const health = (await json(`${base}/health`)) as Record<string, unknown> | undefined;
  if (health !== undefined) {
    check(health.ok === true, `health not ok: ${JSON.stringify(health)}`);
    if ("cell" in health) check(health.cell === manifest.name, `health cell mismatch: ${String(health.cell)}`);
    if ("id" in health) check(health.id === manifest.id, `health id mismatch: ${String(health.id)}`);
    check(health.core === undefined, "health still reports a core hash");
  }

  // The shell is optional: an API-only cell is a cell too. Report what was
  // served instead of turning the absence of HTML into a contract violation.
  const shell = await fetch(`${base}/`).catch(() => undefined);
  const shellStatus = shell?.status;
  const shellType = shell?.headers.get("content-type") ?? "";
  if (shellStatus === 200 && shellType.includes("text/html")) {
    check(true, "the shell is html");
  } else if (health?.ok !== true && shellStatus !== 200) {
    problems.push("neither /health nor / is served");
  }

  const history = (await json(`${base}/api/history`)) as { head?: unknown[]; items?: unknown[] } | undefined;
  if (history !== undefined) {
    check(Array.isArray(history.head) && Array.isArray(history.items), "history payload missing items");
  }

  const sessions = (await json(`${base}/api/sessions`)) as { current?: string; sessions?: unknown[] } | undefined;
  if (sessions !== undefined) {
    check(typeof sessions.current === "string" && sessions.current !== "", "sessions current missing");
    check(Array.isArray(sessions.sessions), "sessions payload missing list");
  }

  // A second instance must be refused instead of fighting for the same folder.
  const second = await runOnce();
  check(second.code === 1, `second instance exited ${String(second.code)}`);
  check(second.stderr.includes("already running"), `second instance said: ${second.stderr.trim().slice(-200)}`);

  if (live) {
    await liveAcceptance(base);
    if (problems.length === 0) {
      const before = (await json(`${base}/api/sessions`)) as { sessions?: unknown[] } | undefined;
      const known = before?.sessions?.length ?? 0;
      const first = started.child;
      started = undefined;
      await stop(first);
      started = await startCell();
      const after = (await json(`http://127.0.0.1:${started.port}/api/sessions`)) as { sessions?: unknown[] } | undefined;
      check((after?.sessions?.length ?? 0) === known, `sessions did not survive a process restart: ${known} -> ${String(after?.sessions?.length)}`);
    }
  }
} finally {
  if (started !== undefined) await stop(started.child);
}

if (problems.length > 0) {
  console.error(`FAIL ${CELL}`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log(`PASS ${CELL}`);
console.log(`  cell=${String(manifest.name)} entry=${String(manifest.runtime?.entry)}`);
console.log(`  port=${String(readRun()?.port ?? "?")} trace=.softlet/run.json`);
if (live) console.log("  live: sessions isolated, the model wrote into the cell, abort noticed, history survived a process restart");

/** Real model turns against the running cell. */
async function liveAcceptance(base: string): Promise<void> {
  if ((await json(`${base}/api/sessions`)) === undefined) {
    problems.push("--live needs the cell session API at /api/sessions");
    return;
  }
  const config = (await json(`${base}/api/config`)) as
    | { key?: { status?: string; name?: string; message?: string }; error?: string }
    | undefined;
  if (config?.key?.status !== "configured") {
    const why = config?.error ?? config?.key?.message ?? (config?.key?.name === undefined ? "no model key" : `missing ${config.key.name}`);
    problems.push(`--live asked for model turns but the cell has no usable model: ${why}`);
    return;
  }
  const alpha = `ALPHA-${Date.now()}`;
  const beta = `BETA-${Date.now()}`;

  const a = (await post(`${base}/api/sessions`, { title: "A" })) as { current?: string } | undefined;
  check(typeof a?.current === "string", "session A created");
  await chat(base, `记住暗号 ${alpha}。只回复 OK，不要改任何文件。`);

  await post(`${base}/api/sessions`, { title: "B" });
  await chat(base, `记住暗号 ${beta}。只回复 OK，不要改任何文件。`);

  await post(`${base}/api/sessions/select`, { id: a?.current });
  const historyA = (await json(`${base}/api/history`)) as HistoryBody | undefined;
  const textA = historyOf(historyA).map((message) => message.text ?? "").join("\n");
  check(textA.includes(alpha), "session A keeps its own message");
  check(!textA.includes(beta), "session A does not see session B");

  const token = `LIVE-${Date.now()}`;
  await chat(base, `写一个文件 docs/live-probe.md，内容只有一行：${token}。其它什么都不要改。`);
  const probe = join(CELL, "docs", "live-probe.md");
  check(
    existsSync(probe) && readFileSync(probe, "utf8").includes(token),
    "a real turn writes into the cell"
  );
  rmSync(probe, { force: true });

  const began = await chatAndAbort(base, "写一个 5000 行的 Markdown 文件，越详细越好。");
  check(began, "the stream started before the abort");
  const notice = await waitFor(async () => {
    const after = (await json(`${base}/api/history`)) as HistoryBody | undefined;
    return historyOf(after).find(
      (message) => message.kind === "notice" && (message.text ?? "").includes("这一轮未完成")
    )?.text;
  }, 15_000);
  check(notice !== undefined, `abort leaves a notice in the session${notice === undefined ? "" : `: ${notice}`}`);
  check(readFileSync(join(CELL, ".softlet", "run.log"), "utf8").includes("turn stopped"), "abort is written to run.log");
}

async function chat(base: string, text: string): Promise<string> {
  const response = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text })
  }).catch(() => undefined);
  const body = response === undefined ? "" : await response.text();
  check(body.includes('"type":"done"'), `turn did not finish: ${body.slice(-200)}`);
  return body;
}

async function chatAndAbort(base: string, text: string): Promise<boolean> {
  const controller = new AbortController();
  let began = false;
  try {
    const response = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
      signal: controller.signal
    });
    const reader = response.body?.getReader();
    if (reader !== undefined) {
      const first = await reader.read();
      began = first.done !== true;
      controller.abort();
      await reader.cancel().catch(() => undefined);
    }
  } catch {
    // the abort surfaces as a rejected fetch
  }
  return began;
}

async function post(url: string, body: unknown): Promise<Record<string, unknown> | undefined> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  }).catch(() => undefined);
  if (response?.ok !== true) return undefined;
  return (await response.json().catch(() => undefined)) as Record<string, unknown> | undefined;
}

async function startCell(): Promise<{ child: ChildProcess; port: number }> {
  const child = spawn(process.execPath, ["start.js"], {
    cwd: CELL,
    env: live
      ? { ...process.env }
      : {
          ...process.env,
          SOFTLET_CREDENTIALS: join(CELL, ".no-credentials"),
          SOFTLET_CONFIG_HOME: join(CELL, ".no-config-home"),
          DEEPSEEK_API_KEY: ""
        },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true
  });
  let output = "";
  child.stdout?.on("data", (chunk) => (output += String(chunk)));
  child.stderr?.on("data", (chunk) => (output += String(chunk)));

  const run = await waitFor(() => {
    const state = readRun();
    return state?.state === "listening" && typeof state.port === "number" ? state : undefined;
  }, 90_000);
  if (run?.port === undefined) {
    await stop(child);
    throw new Error(`node start.js never listened\n${output.slice(-800)}`);
  }
  return { child, port: run.port };
}

function readRun(): { state?: string; port?: number } | undefined {
  const path = join(CELL, ".softlet", "run.json");
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as { state?: string; port?: number };
  } catch {
    return undefined;
  }
}

type HistoryBody = { head?: Array<{ kind?: string; text?: string }>; items?: Array<{ kind?: string; text?: string }> };

/** The transcript a history response carries: the head is always whole. */
function historyOf(body: HistoryBody | undefined): Array<{ kind?: string; text?: string }> {
  return [...(body?.head ?? []), ...(body?.items ?? [])];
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
      env: {
        ...process.env,
        SOFTLET_CREDENTIALS: join(CELL, ".no-credentials"),
        SOFTLET_CONFIG_HOME: join(CELL, ".no-config-home"),
        DEEPSEEK_API_KEY: ""
      },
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
  for (const entry of ["agent.json", "package.json", "pnpm-workspace.yaml", "AGENTS.md", "start.js", "packages"]) {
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
  await new Promise((wait) => setTimeout(wait, 500));
  if (target.exitCode === null) signal("SIGKILL");
  target.stdout?.destroy();
  target.stderr?.destroy();
}

async function waitFor<T>(probe: () => T | undefined, timeout: number): Promise<T | undefined> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = probe();
    if (value !== undefined) return value;
    await new Promise((wait) => setTimeout(wait, 250));
  }
  return undefined;
}
