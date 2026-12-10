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
    SOFTLET_CONFIG_HOME: home,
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

  const config = (await (await fetch(`${base}/api/config`)).json()) as {
    name?: string;
    profile?: { model?: string; baseURL?: string; reasoning?: string };
    key?: { status?: string; source?: string };
  };
  if (typeof config.name !== "string") throw new Error("config has no name");
  if (typeof config.profile?.model !== "string") throw new Error("config has no model profile");
  if (typeof config.profile?.baseURL !== "string") throw new Error("config has no model base URL");
  if (config.key?.status !== "missing" && config.key?.status !== "configured") {
    throw new Error("config has an invalid key state");
  }

  const catalog = (await (await fetch(`${base}/api/catalog`)).json()) as { providers?: unknown[] };
  if (!Array.isArray(catalog.providers)) throw new Error("catalog has no providers array");

  // No pin: following the machine default (none here) is a no-op that must work.
  const follow = await fetch(`${base}/api/model`, { method: "DELETE" });
  if (!follow.ok) throw new Error(`follow default failed: ${follow.status}`);
  // No models.json in the isolated home: writing a default must be refused.
  const defaults = await fetch(`${base}/api/defaults`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider: "official", model: "deepseek-flash" })
  });
  if (defaults.status !== 400) throw new Error(`defaults without a catalog should be 400, got ${defaults.status}`);

  const contract = (await (await fetch(`${base}/api/contract`)).json()) as {
    protocol?: number;
    endpoints?: Array<{ method?: string; path?: string }>;
    concurrency?: { turns?: string; autoResume?: string };
  };
  if (contract.protocol !== 1) throw new Error(`contract protocol is ${String(contract.protocol)}`);
  if (contract.concurrency?.turns !== "per-session") throw new Error("contract does not describe per-session turns");
  if (contract.concurrency?.autoResume !== "all") throw new Error("contract does not describe all-session auto-resume");
  if (!contract.endpoints?.some((endpoint) => endpoint.method === "POST" && endpoint.path === "/api/chat")) {
    throw new Error("contract has no chat endpoint");
  }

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

  // Stopping is explicit and only meaningful while a turn runs.
  const stop = await fetch(`${base}/api/stop`, { method: "POST" });
  if (stop.status !== 409) throw new Error(`stop while idle should be 409, got ${stop.status}`);

  // The agent decides when a rebuild becomes visible; the page watches this.
  const before = (await (await fetch(`${base}/health`)).json()) as { revision?: number };
  const applied = (await post(`${base}/api/apply`, {})) as { ok?: boolean; revision?: number; log?: string };
  if (applied.ok !== true) throw new Error(`apply failed: ${String(applied.log).slice(-300)}`);
  if (typeof before.revision !== "number" || applied.revision !== before.revision + 1) {
    throw new Error(`revision did not advance: ${String(before.revision)} -> ${String(applied.revision)}`);
  }
  const after = await fetch(`${base}/`);
  if (after.status !== 200) throw new Error(`shell gone after apply: ${after.status}`);

  // The profile is validated before it is written; an invalid body must not
  // touch config.json.
  const invalid = await fetch(`${base}/api/model`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ profile: { ...config.profile, baseURL: "" } })
  });
  if (invalid.status !== 400) throw new Error(`invalid model profile should be 400, got ${invalid.status}`);

  const test = (await (
    await fetch(`${base}/api/model/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profile: config.profile })
    })
  ).json()) as { ok?: boolean; error?: string };
  if (test.ok !== false || test.error !== "no_api_key") {
    throw new Error(`model test without a key should report no_api_key: ${JSON.stringify(test)}`);
  }

  console.log(`smoke ok: ${health.cell} port=${port} model=${config.profile.model} revision=${String(applied.revision)}`);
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
