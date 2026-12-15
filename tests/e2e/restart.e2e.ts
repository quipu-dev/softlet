/**
 * The restart contract: `POST /api/restart` asks the launcher for a new
 * generation, and the launcher keeps the same port. A software that keeps
 * asking to restart is a loop, not a restart.
 *
 * The fixture is a two-file cell: one package whose `build` copies the entry
 * into the artifact root, and an entry that serves `/health`, `/api/restart`
 * and `/api/quit`. No compiler, no real shell — this test is about the
 * launcher's loop, not about building TypeScript.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..", "..");
const scratch: string[] = [];

afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const delay = (ms: number): Promise<void> => new Promise((wait) => setTimeout(wait, ms));

/** A port nothing else holds; the probe closes before the cell starts. */
async function freePort(): Promise<number> {
  return new Promise((done, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => done(port));
    });
  });
}

type Run = { state?: string; pid?: number; port?: number; exitCode?: number };

function readRun(file: string): Run | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Run;
  } catch {
    return undefined;
  }
}

/** The serving entry: reports its pid, and exits 75 when asked to restart. */
const SERVING_ENTRY = `
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.env.SOFTLET_CELL_ROOT ?? process.cwd();
const server = createServer((request, response) => {
  if (request.url === "/health") {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ ok: true, pid: process.pid }));
    return;
  }
  if (request.url === "/api/restart") {
    response.end("{}");
    setTimeout(() => process.exit(75), 20);
    return;
  }
  if (request.url === "/api/quit") {
    response.end("{}");
    setTimeout(() => process.exit(0), 20);
    return;
  }
  response.statusCode = 404;
  response.end();
});

server.listen(Number(process.env.PORT ?? 0), "127.0.0.1", () => {
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  mkdirSync(join(root, ".softlet"), { recursive: true });
  writeFileSync(join(root, ".softlet", "run.json"), JSON.stringify({ state: "listening", pid: process.pid, port }));
});
`;

/** A software that immediately asks for another generation, forever. */
const LOOPING_ENTRY = `process.exit(75);\n`;

function makeCell(entry: string, port: number): string {
  const parent = join(ROOT, "tmp");
  mkdirSync(parent, { recursive: true });
  const cell = mkdtempSync(join(parent, "restart-e2e-"));
  scratch.push(cell);
  const pkg = join(cell, "packages", "fake");
  mkdirSync(pkg, { recursive: true });
  mkdirSync(join(cell, "node_modules"), { recursive: true });
  writeFileSync(
    join(cell, "agent.json"),
    `${JSON.stringify(
      {
        format: "01M9WJKG022D2QB71QA3JEESPX",
        id: "22222222-2222-4222-8222-222222222222",
        name: "restart-e2e",
        runtime: { entry: "dist/fake/main.mjs" }
      },
      null,
      2
    )}\n`
  );
  writeFileSync(join(cell, "config.json"), `${JSON.stringify({ port }, null, 2)}\n`);
  writeFileSync(
    join(pkg, "package.json"),
    `${JSON.stringify(
      { name: "@restart-e2e/fake", version: "0.0.0", type: "module", scripts: { build: 'cp main.mjs "$OUT_DIR/"' } },
      null,
      2
    )}\n`
  );
  writeFileSync(join(pkg, "main.mjs"), entry);
  writeFileSync(join(cell, "start.js"), readFileSync(join(ROOT, "start.js")));
  return cell;
}

async function waitForRun(cell: string, match: (run: Run) => boolean, ms: number): Promise<Run | undefined> {
  const file = join(cell, ".softlet", "run.json");
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const run = readRun(file);
    if (run !== undefined && match(run)) return run;
    await delay(50);
  }
  return undefined;
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  try {
    if (child.pid !== undefined) process.kill(-child.pid, "SIGTERM");
    else child.kill("SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
  const deadline = Date.now() + 3000;
  while (child.exitCode === null && Date.now() < deadline) await delay(50);
  if (child.exitCode !== null) return;
  try {
    if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

async function health(port: number): Promise<{ ok: boolean; pid: number }> {
  const response = await fetch(`http://127.0.0.1:${port}/health`, { cache: "no-store" });
  return (await response.json()) as { ok: boolean; pid: number };
}

describe("restart", () => {
  it(
    "comes back on the same port with a new pid after POST /api/restart",
    async () => {
      const port = await freePort();
      const cell = makeCell(SERVING_ENTRY, port);
      const child = spawn(process.execPath, ["start.js"], {
        cwd: cell,
        env: {
          ...process.env,
          SOFTLET_CONFIG_HOME: join(cell, "no-config-home"),
          DEEPSEEK_API_KEY: ""
        },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true
      });
      let output = "";
      child.stdout?.on("data", (chunk) => (output += String(chunk)));
      child.stderr?.on("data", (chunk) => (output += String(chunk)));

      try {
        const first = await waitForRun(cell, (run) => run.state === "listening" && typeof run.pid === "number", 20_000);
        expect(first, output).toBeDefined();
        if (first === undefined) return;
        expect(first.port).toBe(port);
        const before = await health(port);
        expect(before.pid).toBe(first.pid);

        const asked = await fetch(`http://127.0.0.1:${port}/api/restart`, { method: "POST" });
        expect(asked.ok).toBe(true);

        const second = await waitForRun(
          cell,
          (run) => run.state === "listening" && run.pid !== first.pid,
          20_000
        );
        expect(second, output).toBeDefined();
        if (second === undefined) return;
        expect(second.port).toBe(port);
        const after = await health(port);
        expect(after.pid).toBe(second.pid);
        expect(after.ok).toBe(true);
        expect(output).toContain("restart requested, rebuilding");

        await fetch(`http://127.0.0.1:${port}/api/quit`, { method: "POST" });
        const deadline = Date.now() + 5000;
        while (child.exitCode === null && Date.now() < deadline) await delay(50);
        expect(child.exitCode).toBe(0);
      } finally {
        await stop(child);
      }
    },
    60_000
  );

  it(
    "gives up when the software keeps asking to restart",
    async () => {
      const port = await freePort();
      const cell = makeCell(LOOPING_ENTRY, port);
      const child = spawn(process.execPath, ["start.js"], {
        cwd: cell,
        env: {
          ...process.env,
          SOFTLET_CONFIG_HOME: join(cell, "no-config-home"),
          DEEPSEEK_API_KEY: ""
        },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true
      });
      let output = "";
      child.stdout?.on("data", (chunk) => (output += String(chunk)));
      child.stderr?.on("data", (chunk) => (output += String(chunk)));

      try {
        const deadline = Date.now() + 30_000;
        while (child.exitCode === null && Date.now() < deadline) await delay(50);
        expect(child.exitCode, output).not.toBeNull();
        expect(child.exitCode).toBe(1);
        expect(output).toContain("restart loop");
        expect(existsSync(join(cell, "dist", "fake", "main.mjs"))).toBe(true);
      } finally {
        await stop(child);
      }
    },
    45_000
  );
});
