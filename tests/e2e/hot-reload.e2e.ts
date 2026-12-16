/**
 * Hot replacement contract on the real boot layer:
 *
 * - `POST /api/apply` rebuilds, snapshots the artifact root and replaces the
 *   serving host.js generation in the same process (same pid, same listener).
 * - State on the shared object survives; new routes and new `@softlet/*`
 *   library code are loaded from the new snapshot instead of the ESM cache.
 * - A failed build or a failed import leaves the previous generation serving.
 * - Active turns are handed off: old controllers abort and the new generation
 *   receives `resumeAfterReload`.
 * - Rebinding the listening port is a live operation.
 *
 * The fixture is a two-package cell whose build scripts only copy two small
 * JS files; the boot entry is the repository's own `dist/cell-host/main.js`.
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
  const body = (await response.json()) as T;
  return body;
}

async function waitFor<T>(read: () => Promise<T | undefined>, deadlineMs = 15_000): Promise<T> {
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

function hostSource(version: string): string {
  return `
import { VERSION as LIB_VERSION } from "@softlet/lib";
const VERSION = ${JSON.stringify(version)};

export function createHost(shared, boot) {
  shared._log ??= [];
  shared.toolNames = ["apply"];
  const send = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  shared.adoptTurns = async (refs) => {
    shared._log.push({ version: VERSION, lib: LIB_VERSION, refs });
  };
  return {
    handle: async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/health") {
        return send(res, 200, {
          version: VERSION,
          lib: LIB_VERSION,
          pid: process.pid,
          generation: shared.generation,
          revision: shared.revision
        });
      }
      if (url.pathname === "/inc") {
        shared.count = (shared.count ?? 0) + 1;
        return send(res, 200, { count: shared.count });
      }
      if (url.pathname === "/state") {
        return send(res, 200, {
          count: shared.count ?? 0,
          aborted: shared.aborted ?? 0,
          log: shared._log,
          tools: shared.toolNames,
          generation: shared.generation,
          revision: shared.revision
        });
      }
      if (url.pathname === "/generations") {
        return send(res, 200, { generations: boot.generations?.() ?? [] });
      }
      if (url.pathname === "/rollback") {
        const raw = url.searchParams.get("generation");
        const result = await boot.rollback?.(raw === null ? undefined : Number(raw));
        return send(res, result?.ok === true ? 200 : 409, result ?? { ok: false });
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
      if (url.pathname === "/api/apply") {
        const result = await boot.apply();
        if (result.ok && result.reloaded === true) {
          const active = [...shared.turns.entries()].map(([session, turn]) => ({
            session,
            turnId: turn.turnId
          }));
          for (const ref of active) {
            const turn = shared.turns.get(ref.session);
            if (turn === undefined || turn.turnId !== ref.turnId) continue;
            setTimeout(() => turn.controller.abort(), 0);
          }
          if (active.length > 0) void shared.adoptTurns?.(active);
        }
        return send(res, result.ok ? 200 : 500, result);
      }
      if (url.pathname === "/rebind") {
        const port = Number(url.searchParams.get("port"));
        try {
          const actual = await boot.rebindPort(port);
          return send(res, 200, { port: actual });
        } catch (error) {
          return send(res, 409, { error: String(error) });
        }
      }
      return send(res, 404, { error: "not_found" });
    }
  };
}
`;
}

function libSource(version: string): string {
  return `export const VERSION = ${JSON.stringify(version)};\n`;
}

function makeCell(port: number): string {
  if (!existsSync(BOOT)) throw new Error("dist/cell-host/main.js is missing; run pnpm build first");
  const parent = join(ROOT, "tmp");
  mkdirSync(parent, { recursive: true });
  const cell = mkdtempSync(join(parent, "hot-reload-e2e-"));
  scratch.push(cell);
  mkdirSync(join(cell, "node_modules"), { recursive: true });
  writeFileSync(
    join(cell, "agent.json"),
    `${JSON.stringify(
      {
        format: "01M9WJKG022D2QB71QA3JEESPX",
        id: "33333333-3333-4333-8333-333333333333",
        name: "hot-reload-e2e",
        runtime: { entry: "dist/cell-host/main.js" }
      },
      null,
      2
    )}\n`
  );
  writeFileSync(join(cell, "config.json"), `${JSON.stringify({ port }, null, 2)}\n`);
  cpSync(join(ROOT, "start.js"), join(cell, "start.js"));

  const lib = join(cell, "packages", "lib");
  mkdirSync(lib, { recursive: true });
  writeFileSync(
    join(lib, "package.json"),
    `${JSON.stringify(
      {
        name: "@softlet/lib",
        version: "0.0.0",
        type: "module",
        main: "./index.js",
        exports: { ".": { import: "./index.js" } },
        scripts: { build: 'cp lib.mjs "$OUT_DIR/index.js"' }
      },
      null,
      2
    )}\n`
  );
  writeFileSync(join(lib, "lib.mjs"), libSource("lib-v1"));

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
        dependencies: { "@softlet/lib": "workspace:*" },
        scripts: { build: "node build.mjs" }
      },
      null,
      2
    )}\n`
  );
  writeFileSync(join(host, "host.mjs"), hostSource("v1"));
  cpSync(BOOT, join(host, "main.mjs"));
  writeFileSync(
    join(host, "build.mjs"),
    `import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
const source = readFileSync("host.mjs", "utf8");
if (source.includes("BUILD_FAIL")) {
  console.error("forced build failure");
  process.exit(1);
}
copyFileSync("host.mjs", \`\${process.env.OUT_DIR}/host.js\`);
copyFileSync("main.mjs", \`\${process.env.OUT_DIR}/main.js\`);
writeFileSync(process.env.TSBUILDINFO, "cached");
`
  );
  return cell;
}

describe("hot replacement", () => {
  it("swaps generations in place, survives failed builds and hands off active turns", async () => {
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
      const health = await getJson<{ version: string; pid: number }>(`${base}/health`);
      return health;
    });
    expect(first.version).toBe("v1");
    expect((await getJson<{ lib: string }>(`${base}/health`)).lib).toBe("lib-v1");

    // State lives on the shared object and survives a generation swap.
    expect((await getJson<{ count: number }>(`${base}/inc`)).count).toBe(1);

    // New host code and new @softlet library code both arrive from the snapshot.
    writeFileSync(join(cell, "packages", "lib", "lib.mjs"), libSource("lib-v2"));
    writeFileSync(join(cell, "packages", "cell-host", "host.mjs"), hostSource("v2"));
    const applied = await getJson<{ ok: boolean; revision: number; generation: number; reloaded: boolean }>(
      `${base}/api/apply`,
      { method: "POST" }
    );
    expect(applied).toMatchObject({ ok: true, revision: 1, reloaded: true });
    expect((applied as { bootChanged?: boolean }).bootChanged).toBeUndefined();
    const second = await getJson<{ version: string; lib: string; pid: number; generation: number; revision: number }>(
      `${base}/health`
    );
    expect(second.version).toBe("v2");
    expect(second.lib).toBe("lib-v2");
    expect(second.pid).toBe(first.pid);
    expect(second.generation).toBe(2);
    expect(second.revision).toBe(1);
    expect((await getJson<{ count: number }>(`${base}/inc`)).count).toBe(2);

    // A broken build leaves the previous generation serving.
    writeFileSync(join(cell, "packages", "cell-host", "host.mjs"), "export function createHost( {");
    const failed = await fetch(`${base}/api/apply`, { method: "POST" });
    expect(failed.status).toBe(500);
    const failedBody = (await failed.json()) as { ok: boolean; log: string };
    expect(failedBody.ok).toBe(false);
    expect(failedBody.log).not.toBe("");
    expect((await getJson<{ version: string; revision: number }>(`${base}/health`)).version).toBe("v2");
    expect((await getJson<{ revision: number }>(`${base}/health`)).revision).toBe(1);

    // A failed import (syntax-valid but throws at module init) also keeps v2.
    writeFileSync(
      join(cell, "packages", "cell-host", "host.mjs"),
      'throw new Error("boom at import");\nexport function createHost() { return { handle: async () => {} }; }\n'
    );
    const failedImport = await fetch(`${base}/api/apply`, { method: "POST" });
    expect(failedImport.status).toBe(500);
    expect((await getJson<{ version: string }>(`${base}/health`)).version).toBe("v2");

    // A createHost that throws after writing shared state leaves the serving
    // generation's state untouched: the staged writes are never committed.
    writeFileSync(
      join(cell, "packages", "cell-host", "host.mjs"),
      `export function createHost(shared) {
  shared.toolNames = ["polluted"];
  shared.adoptTurns = async () => {};
  throw new Error("mid-init");
}
`
    );
    const midInit = await fetch(`${base}/api/apply`, { method: "POST" });
    expect(midInit.status).toBe(500);
    expect((await getJson<{ version: string }>(`${base}/health`)).version).toBe("v2");
    expect((await getJson<{ tools: string[] }>(`${base}/state`)).tools).toEqual(["apply"]);

    // An active turn is handed off: its controller aborts and the new
    // generation gets resumeAfterReload with the same session/turn.
    await getJson(`${base}/start-turn`);
    writeFileSync(join(cell, "packages", "cell-host", "host.mjs"), hostSource("v3"));
    const handed = await getJson<{ ok: boolean }>(`${base}/api/apply`, { method: "POST" });
    expect(handed.ok).toBe(true);
    await waitFor(async () => {
      const state = await getJson<{ aborted: number; log: Array<{ version: string; refs: unknown[] }> }>(
        `${base}/state`
      );
      return state.aborted === 1 && state.log.length === 1 ? state : undefined;
    });
    const state = await getJson<{
      aborted: number;
      log: Array<{ version: string; lib: string; refs: Array<{ session: string; turnId: string }> }>;
    }>(`${base}/state`);
    expect(state.log[0]).toEqual({
      version: "v3",
      lib: "lib-v2",
      refs: [{ session: "s1", turnId: "t1" }]
    });

    // Port changes are hot too: the same process listens on the new port.
    const nextPort = await freePort();
    const rebound = await getJson<{ port: number }>(`${base}/rebind?port=${nextPort}`);
    expect(rebound.port).toBe(nextPort);
    const moved = await getJson<{ version: string; pid: number }>(`http://127.0.0.1:${nextPort}/health`);
    expect(moved.version).toBe("v3");
    expect(moved.pid).toBe(first.pid);

    // A changed boot layer is built and snapshotted, but the running process
    // keeps its old boot layer: the result says so instead of pretending.
    const bootFile = join(cell, "packages", "cell-host", "main.mjs");
    writeFileSync(bootFile, `${readFileSync(bootFile, "utf8")}\n// boot-layer edit\n`);
    const booted = await getJson<{ ok: boolean; reloaded: boolean; bootChanged?: boolean; log: string }>(
      `http://127.0.0.1:${nextPort}/api/apply`,
      { method: "POST" }
    );
    expect(booted).toMatchObject({ ok: true, reloaded: true, bootChanged: true });
    expect(booted.log).toContain("boot layer changed");
    expect((await getJson<{ pid: number }>(`http://127.0.0.1:${nextPort}/health`)).pid).toBe(first.pid);
    expect(output).toContain("hot-reloaded generation");
  });

  it("keeps an unchanged build, pushes updates from the boot layer, retires and rolls back", async () => {
    const port = await freePort();
    const cell = makeCell(port);
    const child = spawn(process.execPath, ["start.js"], {
      cwd: cell,
      env: { ...process.env, SOFTLET_LAUNCHER: "1" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    children.push(child);
    const base = `http://127.0.0.1:${port}`;
    await waitFor(async () => await getJson<{ version: string }>(`${base}/health`));

    type Generations = {
      generations: Array<{ sequence: number; status: string; requests: number; turns: number }>;
    };
    type ApplyBody = {
      ok: boolean;
      revision: number;
      generation?: number;
      reloaded?: boolean;
      unchanged?: boolean;
      rolledBackTo?: number;
    };

    // An apply whose artifacts did not change swaps nothing.
    const noop = await getJson<ApplyBody>(`${base}/api/apply`, { method: "POST" });
    expect(noop).toMatchObject({ ok: true, unchanged: true, reloaded: false, revision: 0 });
    expect((await getJson<Generations>(`${base}/generations`)).generations).toHaveLength(1);

    // The update stream is owned by the boot layer and pushes the moment the
    // revision moves.
    const streamAbort = new AbortController();
    const events = await fetch(`${base}/api/events`, { signal: streamAbort.signal });
    expect(events.status).toBe(200);
    const reader = events.body?.getReader();
    if (reader === undefined) throw new Error("no event stream body");
    const decoder = new TextDecoder();
    let streamText = "";
    const pump = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          streamText += decoder.decode(value, { stream: true });
        }
      } catch {
        // aborted at the end of the test
      }
    })();
    await waitFor(async () => (streamText.includes('"type":"ready"') ? true : undefined));

    // A turn holds its generation alive: the replaced one stays retiring until
    // the handoff removes the turn, then it is released.
    await getJson(`${base}/start-turn`);
    writeFileSync(join(cell, "packages", "lib", "lib.mjs"), libSource("lib-v2"));
    writeFileSync(join(cell, "packages", "cell-host", "host.mjs"), hostSource("v2"));
    const second = await getJson<ApplyBody>(`${base}/api/apply`, { method: "POST" });
    expect(second).toMatchObject({ ok: true, reloaded: true, revision: 1 });
    await waitFor(async () => (streamText.includes('"type":"update"') ? true : undefined));
    const retired = await waitFor(async () => {
      const body = await getJson<Generations>(`${base}/generations`);
      const old = body.generations.find((generation) => generation.sequence === 1);
      return old?.status === "retired" ? body : undefined;
    });
    expect(retired.generations.filter((generation) => generation.status === "serving")).toHaveLength(1);

    // Another build replaces the serving generation; rollback restores the
    // retained one through a fresh snapshot (its module URLs are new).
    writeFileSync(join(cell, "packages", "cell-host", "host.mjs"), hostSource("v3"));
    const third = await getJson<ApplyBody>(`${base}/api/apply`, { method: "POST" });
    expect(third).toMatchObject({ ok: true, reloaded: true, revision: 2 });
    expect((await getJson<{ version: string }>(`${base}/health`)).version).toBe("v3");
    const back = await getJson<ApplyBody>(`${base}/rollback`);
    expect(back).toMatchObject({ ok: true, reloaded: true, revision: 3, rolledBackTo: second.generation });
    expect((await getJson<{ version: string }>(`${base}/health`)).version).toBe("v2");
    const oldest = await getJson<ApplyBody>(`${base}/rollback?generation=1`);
    expect(oldest).toMatchObject({ ok: true, reloaded: true, revision: 4, rolledBackTo: 1 });
    expect((await getJson<{ version: string }>(`${base}/health`)).version).toBe("v1");

    streamAbort.abort();
    await pump;
  });

  it("keeps the staging tree and the incremental cache across a failed build", async () => {
    const port = await freePort();
    const cell = makeCell(port);
    const child = spawn(process.execPath, ["start.js"], {
      cwd: cell,
      env: { ...process.env, SOFTLET_LAUNCHER: "1" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    children.push(child);
    const base = `http://127.0.0.1:${port}`;
    await waitFor(async () => await getJson<{ version: string }>(`${base}/health`));
    const cacheFile = join(cell, ".softlet", "cache", "cell-host.tsbuildinfo");
    expect(readFileSync(cacheFile, "utf8")).toBe("cached");
    const stageFile = join(cell, ".softlet", "stage", "cell-host", "host.js");
    expect(existsSync(stageFile)).toBe(true);

    // A failing build returns its log and keeps both the staging tree and the
    // incremental cache, so the next apply is still an incremental one.
    writeFileSync(join(cell, "packages", "cell-host", "host.mjs"), "// BUILD_FAIL\nexport {};\n");
    const failed = await fetch(`${base}/api/apply`, { method: "POST" });
    expect(failed.status).toBe(500);
    const failedBody = (await failed.json()) as { ok: boolean; log: string };
    expect(failedBody.ok).toBe(false);
    expect(failedBody.log).toContain("forced build failure");
    expect(readFileSync(cacheFile, "utf8")).toBe("cached");
    expect(existsSync(stageFile)).toBe(true);
    expect((await getJson<{ version: string; revision: number }>(`${base}/health`)).version).toBe("v1");

    writeFileSync(join(cell, "packages", "cell-host", "host.mjs"), hostSource("v2"));
    const applied = await getJson<{ ok: boolean; reloaded: boolean; revision: number }>(`${base}/api/apply`, {
      method: "POST"
    });
    expect(applied).toMatchObject({ ok: true, reloaded: true, revision: 1 });
    expect((await getJson<{ version: string }>(`${base}/health`)).version).toBe("v2");
  });
});
