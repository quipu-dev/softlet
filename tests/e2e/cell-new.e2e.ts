/**
 * The copy path is a contract of its own: a cell created by `cell:new` must
 * build from a clean artifact root and boot in its new folder. `pnpm verify`
 * builds in place, so only this test covers relocation, the copy filter and the
 * first build.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const scratch: string[] = [];

afterEach(() => {
  for (const directory of scratch.splice(0)) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

const delay = (ms: number): Promise<void> => new Promise((wait) => setTimeout(wait, ms));

function readRun(path: string): { state?: string; port?: number } | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as { state?: string; port?: number };
  } catch {
    return undefined;
  }
}

async function waitForExit(child: ChildProcess, ms: number): Promise<boolean> {
  if (child.exitCode !== null) return true;
  return Promise.race([
    new Promise<boolean>((done) => child.once("exit", () => done(true))),
    delay(ms).then(() => child.exitCode !== null)
  ]);
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  const signal = (name: NodeJS.Signals): void => {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, name);
      else child.kill(name);
    } catch {
      child.kill(name);
    }
  };
  signal("SIGTERM");
  if (await waitForExit(child, 3000)) return;
  signal("SIGKILL");
  await waitForExit(child, 2000);
}

describe("cell:new", () => {
  it(
    "creates without dependencies, then an install and the first start bring it up",
    async () => {
      const parent = mkdtempSync(join(tmpdir(), "softlet-cell-new-"));
      scratch.push(parent);
      const target = join(parent, "child");

      const created = spawnSync("pnpm", ["cell:new", target, "--name", "e2e-child", "--no-git"], {
        cwd: ROOT,
        encoding: "utf8",
        timeout: 120_000
      });
      if (created.error !== undefined) throw created.error;
      expect(created.status, `${created.stdout}\n${created.stderr}`).toBe(0);
      expect(created.stdout).toContain("structure ok");

      // Creating is not accepting: no artifact, no run trace, no dependencies.
      expect(existsSync(join(target, "dist"))).toBe(false);
      expect(existsSync(join(target, ".softlet"))).toBe(false);
      expect(existsSync(join(target, "node_modules"))).toBe(false);
      for (const nested of ["packages/kernel/dist", "packages/cell-host/node_modules"]) {
        if (existsSync(join(ROOT, nested))) {
          expect(existsSync(join(target, nested)), nested).toBe(false);
        }
      }

      // The launcher names the step it does not perform.
      const early = spawnSync(process.execPath, ["start.js"], { cwd: target, encoding: "utf8", timeout: 60_000 });
      expect(early.status).not.toBe(0);
      expect(`${early.stdout}${early.stderr}`).toContain("pnpm install");

      // The caller installs from the lockfile, exactly as after a clone.
      const installed = spawnSync("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], {
        cwd: target,
        encoding: "utf8",
        timeout: 180_000
      });
      expect(installed.status, `${installed.stdout}\n${installed.stderr}`).toBe(0);

      const child = spawn(process.execPath, ["start.js"], {
        cwd: target,
        env: {
          ...process.env,
          SOFTLET_CREDENTIALS: join(target, ".no-credentials"),
          SOFTLET_CONFIG_HOME: join(target, ".no-config-home"),
          DEEPSEEK_API_KEY: ""
        },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true
      });
      let output = "";
      child.stdout?.on("data", (chunk) => (output += String(chunk)));
      child.stderr?.on("data", (chunk) => (output += String(chunk)));

      try {
        const runFile = join(target, ".softlet", "run.json");
        const deadline = Date.now() + 90_000;
        let port: number | undefined;
        while (Date.now() < deadline) {
          if (child.exitCode !== null) throw new Error(`start.js exited with ${child.exitCode}\n${output}`);
          const run = readRun(runFile);
          if (run?.state === "listening" && typeof run.port === "number") {
            port = run.port;
            break;
          }
          await delay(100);
        }
        expect(port, output).toBeDefined();
        if (port === undefined) return;

        const health = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as {
          ok?: boolean;
          cell?: string;
        };
        expect(health.ok).toBe(true);
        expect(health.cell).toBe("e2e-child");
        expect(existsSync(join(target, "dist", "cell-host", "main.js"))).toBe(true);
      } finally {
        await stop(child);
      }

      // A broken entry is an external repair case, not a silent failure: the
      // cause must stay in both the run trace and the durable launcher log.
      const manifestPath = join(target, "agent.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        runtime: { entry: string };
      };
      manifest.runtime.entry = "dist/missing-entry.js";
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      rmSync(join(target, ".softlet", "run.log"), { force: true });
      rmSync(join(target, ".softlet", "run.json"), { force: true });
      const broken = spawnSync(process.execPath, ["start.js"], {
        cwd: target,
        encoding: "utf8",
        timeout: 60_000
      });
      expect(broken.status, `${broken.stdout}\n${broken.stderr}`).toBe(1);
      expect(broken.stderr).toContain("runtime.entry not found");
      expect(readFileSync(join(target, ".softlet", "run.log"), "utf8")).toContain("runtime.entry not found");
      expect(JSON.parse(readFileSync(join(target, ".softlet", "run.json"), "utf8"))).toMatchObject({
        state: "exited",
        error: expect.stringContaining("runtime.entry not found")
      });
    },
    180_000
  );
});
