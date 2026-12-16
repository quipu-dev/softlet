/**
 * User-initiated process restart on the real boot layer and launcher:
 *
 * - `POST /api/restart` takes no options: anything else is a 400.
 * - It answers 202, asks the serving host to interrupt every active turn
 *   (`prepareRestart`), and exits 75.
 * - The launcher rebuilds what moved and starts a new process on the same
 *   port: a new pid, a new `bootId`, same listener.
 * - A child that keeps exiting 75 immediately is stopped by the launcher's
 *   window bound instead of looping forever.
 *
 * The fixture is the same tiny two-package cell as the hot-reload e2e, with a
 * host that implements `prepareRestart` and records that it was called.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..", "..");
const BOOT = join(ROOT, "dist", "cell-host", "main.js");
const scratch: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    try {
      child.kill("SIGTERM");
    } catch {
      // already gone
    }
  }
  await delay(150);
  for (const directory of scratch.splice(0)) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

const delay = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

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

async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  return (await response.json()) as T;
}

async function waitFor<T>(read: () => Promise<T | undefined>, deadlineMs = 20_000): Promise<T> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    try {
      const value = await read();
      if (value !== undefined) return value;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) throw new Error("timed out waiting for the cell");
    await delay(100);
  }
}

function hostSource(): string {
  return `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
export function createHost(shared, boot) {
  shared.toolNames = ["apply"];
  const send = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const record = (entry) => {
    shared._proof ??= [];
    shared._proof.push(entry);
    writeFileSync(join(process.cwd(), ".softlet", "restart-proof.json"), JSON.stringify(shared._proof));
  };
  return {
    handle: async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/health") {
        return send(res, 200, { pid: process.pid, bootId: boot.bootId, generation: shared.generation, revision: shared.revision });
      }
      if (url.pathname === "/start-turn") {
        const controller = new AbortController();
        shared.turns.set("s1", { controller, turnId: "t1", startedAt: Date.now(), generation: shared.generation });
        controller.signal.addEventListener("abort", () => {
          shared.aborted = (shared.aborted ?? 0) + 1;
          shared.turns.delete("s1");
        });
        return send(res, 200, { ok: true });
      }
      return send(res, 404, { error: "not_found" });
    },
    async prepareRestart() {
      const active = [...shared.turns.entries()];
      for (const [, turn] of active) {
        turn.restart = true;
        turn.controller.abort();
      }
      record({
        pid: process.pid,
        bootId: boot.bootId,
        interrupted: active.length,
        marked: active.every(([, turn]) => turn.restart === true)
      });
      return active.length;
    }
  };
}
`;
}

function makeCell(port: number): string {
  if (!existsSync(BOOT)) throw new Error("dist/cell-host/main.js is missing; run pnpm build first");
  const parent = join(ROOT, "tmp");
  mkdirSync(parent, { recursive: true });
  const cell = mkdtempSync(join(parent, "restart-e2e-"));
  scratch.push(cell);
  mkdirSync(join(cell, "node_modules"), { recursive: true });
  writeFileSync(
    join(cell, "agent.json"),
    `${JSON.stringify(
      {
        format: "01M9WJKG022D2QB71QA3JEESPX",
        id: "55555555-5555-4555-8555-555555555555",
        name: "restart-e2e",
        runtime: { entry: "dist/cell-host/main.js" }
      },
      null,
      2
    )}\n`
  );
  writeFileSync(join(cell, "config.json"), `${JSON.stringify({ port }, null, 2)}\n`);
  cpSync(join(ROOT, "start.js"), join(cell, "start.js"));

  const host = join(cell, "packages", "cell-host");
  mkdirSync(host, { recursive: true });
  writeFileSync(
    join(host, "package.json"),
    `${JSON.stringify(
      {
        name: "@softlet/cell-host",
        version: "0.1.0",
        type: "module",
        main: "./main.js",
        exports: { ".": { import: "./main.js" } },
        scripts: { build: "node build.mjs" }
      },
      null,
      2
    )}\n`
  );
  writeFileSync(join(host, "host.mjs"), hostSource());
  cpSync(BOOT, join(host, "main.mjs"));
  writeFileSync(
    join(host, "build.mjs"),
    `import { copyFileSync } from "node:fs";
copyFileSync("host.mjs", \`\${process.env.OUT_DIR}/host.js\`);
copyFileSync("main.mjs", \`\${process.env.OUT_DIR}/main.js\`);
`
  );
  return cell;
}

describe("user restart", () => {
  it("takes no options, interrupts active turns, and the launcher starts a new process on the same port", async () => {
    const port = await freePort();
    const cell = makeCell(port);
    const child = spawn(process.execPath, ["start.js"], {
      cwd: cell,
      env: { ...process.env, SOFTLET_LAUNCHER: "1" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    children.push(child);
    let output = "";
    child.stdout?.on("data", (chunk) => (output += String(chunk)));
    child.stderr?.on("data", (chunk) => (output += String(chunk)));

    const base = `http://127.0.0.1:${port}`;
    const first = await waitFor(async () => {
      const health = await getJson<{ pid: number; bootId: string }>(`${base}/health`);
      return health.pid !== undefined ? health : undefined;
    });

    // Options from the old restart API are refused, not silently ignored.
    const withOptions = await fetch(`${base}/api/restart`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ resume: "force" })
    });
    expect(withOptions.status).toBe(400);
    expect(((await withOptions.json()) as { error: string }).error).toBe("restart_takes_no_options");
    const badJson = await fetch(`${base}/api/restart`, { method: "POST", body: "{" });
    expect(badJson.status).toBe(400);

    await getJson(`${base}/start-turn`);
    const requested = await fetch(`${base}/api/restart`, { method: "POST" });
    expect(requested.status).toBe(202);
    expect(await requested.json()).toMatchObject({ ok: true, restarting: true, interrupted: 1 });

    const second = await waitFor(async () => {
      const health = await getJson<{ pid: number; bootId: string }>(`${base}/health`);
      return health.pid !== first.pid ? health : undefined;
    });
    expect(second.pid).not.toBe(first.pid);
    expect(second.bootId).not.toBe(first.bootId);

    // The serving host was asked first; the turn was marked and aborted.
    const proof = JSON.parse(readFileSync(join(cell, ".softlet", "restart-proof.json"), "utf8")) as Array<{
      pid: number;
      interrupted: number;
      marked: boolean;
    }>;
    expect(proof).toEqual([{ pid: first.pid, bootId: first.bootId, interrupted: 1, marked: true }]);
    expect(output).toContain("restart requested");
    expect(output).toContain("start: restart requested; starting a new process");
  });

  it("stops a process that keeps asking for a restart", async () => {
    const port = await freePort();
    const cell = makeCell(port);
    writeFileSync(join(cell, "packages", "cell-host", "main.mjs"), "process.exit(75);\n");
    const child = spawn(process.execPath, ["start.js"], {
      cwd: cell,
      env: { ...process.env, SOFTLET_LAUNCHER: "1" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    children.push(child);
    let output = "";
    child.stdout?.on("data", (chunk) => (output += String(chunk)));
    child.stderr?.on("data", (chunk) => (output += String(chunk)));
    const exitCode = await Promise.race([
      new Promise<number | null>((done) => child.once("exit", (code) => done(code))),
      delay(30_000).then(() => "timeout" as const)
    ]);
    expect(exitCode).toBe(1);
    expect(output).toContain("restart loop");
  });
});
