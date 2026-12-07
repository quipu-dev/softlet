/**
 * Acceptance check for one cell folder.
 *
 *   pnpm cell:check <dir>
 *
 * Verifies the v1 contract without touching the repo: the files exist, the
 * generated manifest has no workspace links, absolute repo paths or secrets,
 * and the cell boots and answers /health, / and /api/history on its own.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { join, resolve } from "node:path";
import { execFileSync, spawn } from "node:child_process";

const dir = process.argv[2];
if (dir === undefined) {
  console.error("usage: pnpm cell:check <dir>");
  process.exit(2);
}
const HOME_PREFIX = "/" + "home/";
const cell = resolve(dir);
const problems: string[] = [];

function check(condition: boolean, message: string): void {
  if (!condition) problems.push(message);
}

for (const entry of [
  "agent.json",
  "package.json",
  "core/main.js",
  "core/runner.js",
  "core/cli.js",
  "core/shell/index.html",
  "core/shell/shell.js",
  "app/gen/1/index.html",
  "app/current",
  ".softlet/state.json",
  "AGENTS.md"
]) {
  check(existsSync(join(cell, entry)), `missing ${entry}`);
}

const pointer = join(cell, "app", "current");
check(existsSync(pointer) && lstatSync(pointer).isSymbolicLink(), "app/current is not a symlink");


const textFiles: string[] = [];
function walk(path: string): void {
  if (!existsSync(path)) return;
  const stat = statSync(path);
  if (stat.isDirectory()) {
    for (const entry of readdirSync(path)) walk(join(path, entry));
    return;
  }
  if (/\.(tgz|png|ico|woff2)$/.test(path)) return;
  if (stat.size > 512 * 1024) return;
  textFiles.push(path);
}
for (const entry of ["agent.json", "package.json", "pnpm-workspace.yaml", "AGENTS.md", "app", "core"]) walk(join(cell, entry));

for (const file of textFiles) {
  const text = readFileSync(file, "utf8");
  check(!text.includes("workspace:*"), `workspace protocol in ${file}`);
  check(!text.includes(HOME_PREFIX), `absolute home path in ${file}`);
  check(!/sk-[A-Za-z0-9]{16}/.test(text), `possible key in ${file}`);
  check(!text.includes("DEEPSEEK_API_KEY="), `credential assignment in ${file}`);
}

const manifest = JSON.parse(readFileSync(join(cell, "agent.json"), "utf8")) as {
  name?: string;
  runtime?: { port?: number };
  core?: { hash?: string };
};
check(typeof manifest.name === "string" && manifest.name !== "", "manifest.name missing");
check(typeof manifest.core?.hash === "string" && manifest.core.hash.startsWith("sha256:"), "manifest core.hash missing");

try {
  const verified = execFileSync("node", ["core/cli.js", "verify"], { cwd: cell, encoding: "utf8" });
  check(verified.includes("core ok"), `core verify said: ${verified.trim()}`);
} catch (error) {
  const output = error instanceof Error ? error.message : String(error);
  check(false, `core hash does not verify: ${output.slice(-300)}`);
}

function freePort(): Promise<number> {
  return new Promise((done) => {
    const server = createNetServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => done(port));
    });
  });
}

async function boot(): Promise<void> {
  const port = await freePort();
  const dataDir = join(cell, `.check-${process.pid}`);
  mkdirSync(dataDir, { recursive: true });
  const child = spawn("node", ["core/main.js"], {
    cwd: cell,
    env: {
      ...process.env,
      PORT: String(port),
      SOFTLET_HOME: dataDir,
      SOFTLET_CREDENTIALS: join(cell, ".no-credentials"),
      DEEPSEEK_API_KEY: ""
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  child.stdout?.on("data", (chunk) => (output += String(chunk)));
  child.stderr?.on("data", (chunk) => (output += String(chunk)));
  try {
    let health: { ok?: boolean; cell?: string } | undefined;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      if (child.exitCode !== null) break;
      try {
        const response = await fetch(`http://127.0.0.1:${port}/health`);
        if (response.ok) health = (await response.json()) as { ok?: boolean; cell?: string };
        if (health?.ok === true) break;
      } catch {
        // still starting
      }
      await new Promise((wait) => setTimeout(wait, 150));
    }
    check(health?.ok === true, `health failed (exit ${child.exitCode})\n${output.slice(-800)}`);
    check(health?.cell === manifest.name, `health cell mismatch: ${String(health?.cell)}`);

    const index = await fetch(`http://127.0.0.1:${port}/`).catch(() => undefined);
    check(index?.status === 200, "index.html not served");
    const type = index?.headers.get("content-type") ?? "";
    check(type.includes("text/html"), `index content-type ${type}`);

    const app = await fetch(`http://127.0.0.1:${port}/app/`).catch(() => undefined);
    check(app?.status === 200, "app preview not served");
    const appType = app?.headers.get("content-type") ?? "";
    check(appType.includes("text/html"), `app content-type ${appType}`);

    const history = await fetch(`http://127.0.0.1:${port}/api/history`).catch(() => undefined);
    check(history?.status === 200, "history endpoint failed");
    const body = history === undefined ? undefined : ((await history.json()) as { messages?: unknown[] });
    check(Array.isArray(body?.messages), "history payload missing messages");

    const transactions = await fetch(`http://127.0.0.1:${port}/api/transactions`).catch(() => undefined);
    check(transactions?.status === 200, "transactions endpoint failed");
    const ledger = transactions === undefined ? undefined : ((await transactions.json()) as { current?: number; records?: unknown[] });
    check(ledger?.current === 1, `transactions current ${String(ledger?.current)}`);
    check(Array.isArray(ledger?.records), "transactions payload missing records");
  } finally {
    child.kill("SIGTERM");
    await new Promise((wait) => setTimeout(wait, 300));
    if (child.exitCode === null) child.kill("SIGKILL");
    rmSync(dataDir, { recursive: true, force: true });
  }
}

await boot();

if (problems.length > 0) {
  console.error(`FAIL ${cell}`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log(`PASS ${cell}`);
console.log(`  cell=${manifest.name} files=${textFiles.length} scanned`);
