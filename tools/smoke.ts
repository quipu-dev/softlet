/**
 * Boots this cell through its only gesture (`node start.js`) and walks the HTTP
 * surface the shell uses. Run with `pnpm smoke`.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const home = mkdtempSync(join(tmpdir(), "softlet-smoke-"));
const runFile = join(ROOT, ".softlet", "run.json");

rmSync(runFile, { force: true });
const child: ChildProcess = spawn(process.execPath, ["start.js"], {
  cwd: ROOT,
  env: {
    ...process.env,
    SOFTLET_HOME: home,
    SOFTLET_CREDENTIALS: join(home, "no-credentials"),
    DEEPSEEK_API_KEY: ""
  },
  stdio: ["ignore", "pipe", "pipe"]
});
let output = "";
child.stdout?.on("data", (chunk) => (output += String(chunk)));
child.stderr?.on("data", (chunk) => (output += String(chunk)));

try {
  const port = await waitForPort();
  const base = `http://127.0.0.1:${port}`;

  const health = (await (await fetch(`${base}/health`)).json()) as { ok?: boolean; cell?: string };
  if (health.ok !== true) throw new Error(`health failed: ${JSON.stringify(health)}`);

  const config = (await (await fetch(`${base}/api/config`)).json()) as { name?: string; tools?: unknown[] };
  if (typeof config.name !== "string") throw new Error("config has no name");

  const ui = await fetch(`${base}/`);
  if (ui.status !== 200 || !(ui.headers.get("content-type") ?? "").includes("text/html")) {
    throw new Error(`shell not served: ${ui.status}`);
  }

  const history = (await (await fetch(`${base}/api/history`)).json()) as { messages?: unknown[] };
  if (!Array.isArray(history.messages)) throw new Error("history has no messages");

  const first = (await post(`${base}/api/sessions`, { title: "smoke" })) as { current?: string };
  if (typeof first.current !== "string") throw new Error("session was not created");
  const second = (await post(`${base}/api/sessions`, { title: "smoke-2" })) as { current?: string };
  if (typeof second.current !== "string") throw new Error("second session was not created");

  const selected = (await post(`${base}/api/sessions/select`, { id: first.current })) as { current?: string };
  if (selected.current !== first.current) throw new Error("session was not selected");

  const sessions = (await (await fetch(`${base}/api/sessions`)).json()) as { sessions?: unknown[] };
  if (!Array.isArray(sessions.sessions) || sessions.sessions.length < 2) throw new Error("sessions list is short");

  // The current session cannot be deleted; the other one can.
  await post(`${base}/api/sessions/delete`, { id: second.current });

  console.log(`smoke ok: ${health.cell} port=${port} tools=${(config.tools ?? []).length}`);
  console.log(`ui: ${ui.status} ${ui.headers.get("content-type")}`);
} finally {
  child.kill("SIGTERM");
  await new Promise((wait) => setTimeout(wait, 500));
  if (child.exitCode === null) child.kill("SIGKILL");
  rmSync(home, { recursive: true, force: true });
  rmSync(runFile, { force: true });
}

async function post(url: string, body: unknown): Promise<unknown> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!response.ok) throw new Error(`POST ${url} -> ${response.status}`);
  return response.json();
}

async function waitForPort(): Promise<number> {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`start.js exited ${child.exitCode}\n${output}`);
    if (existsSync(runFile)) {
      try {
        const state = JSON.parse(readFileSync(runFile, "utf8")) as { state?: string; port?: number };
        if (state.state === "listening" && typeof state.port === "number") return state.port;
      } catch {
        // still writing
      }
    }
    await new Promise((wait) => setTimeout(wait, 150));
  }
  throw new Error(`cell never listened\n${output}`);
}
