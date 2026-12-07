/**
 * Scaffold one cell outside the repo.
 *
 * The cell is a folder that runs on its own: prebuilt runtime packages in
 * `vendor/`, a compiled `core/main.js`, an editable `app/` with no build step,
 * and an `agent.json` manifest. The repo is not referenced after scaffolding.
 *
 *   pnpm cell:new /path/to/my-cell [--name my-cell] [--port 4319]
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES = ["kernel", "planner", "session"] as const;
const FILES = ["LICENSE", "NOTICE", "PROVENANCE.md", "README.md", "slot.schema.json"];

type Options = { target: string; name: string; port: number };

function fail(message: string): never {
  console.error(`cell:new: ${message}`);
  process.exit(1);
}

function parseArgs(argv: string[]): Options {
  const positional: string[] = [];
  let name: string | undefined;
  let port = 4319;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--name") {
      name = argv[++index];
      if (name === undefined || name === "") fail("--name needs a value");
    } else if (arg === "--port") {
      const value = Number(argv[++index]);
      if (!Number.isInteger(value) || value < 0 || value > 65535) fail("--port must be an integer");
      port = value;
    } else if (arg.startsWith("--")) {
      fail(`unknown option ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  const target = positional[0];
  if (target === undefined) fail("usage: pnpm cell:new <dir> [--name name] [--port 4319]");
  if (positional.length > 1) fail("one target directory at a time");

  const resolved = resolve(target);
  if (resolved === ROOT || resolved.startsWith(ROOT + sep)) {
    fail("target must be outside the repo");
  }
  if (existsSync(resolved) && readdirSync(resolved).length > 0) {
    fail(`${resolved} is not empty`);
  }

  return { target: resolved, name: name ?? basename(resolved), port };
}

function ensureBuilt(): void {
  // Always rebuild the runtime packages: a stale dist would be packaged into
  // the cell while the repo's source has already moved on.
  execFileSync(
    "pnpm",
    ["--filter", "@softlet/kernel", "--filter", "@softlet/planner", "--filter", "@softlet/session", "build"],
    { cwd: ROOT, stdio: "inherit" }
  );
}

function tarballName(name: string): string {
  return `${name.replace("@", "").replace("/", "-")}-0.0.0.tgz`;
}

function packPackage(name: string, stageRoot: string, outDir: string): string {
  const source = join(ROOT, "packages", name);
  const stage = join(stageRoot, name, "package");
  mkdirSync(stage, { recursive: true });

  const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8")) as {
    name: string;
    version: string;
    dependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    scripts?: Record<string, string>;
  };
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"] as const) {
    const deps = manifest[field];
    if (deps === undefined) continue;
    for (const [dep, spec] of Object.entries(deps)) {
      if (spec.startsWith("workspace:")) deps[dep] = "0.0.0";
    }
  }
  delete manifest.devDependencies;
  delete manifest.scripts;
  writeFileSync(join(stage, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  cpSync(join(source, "dist"), join(stage, "dist"), {
    recursive: true,
    filter: (path) => !path.includes(`${sep}__tests__${sep}`) && !path.endsWith(".map")
  });
  for (const file of FILES) {
    const from = join(source, file);
    if (existsSync(from) && statSync(from).isFile()) cpSync(from, join(stage, file));
  }

  const tarball = join(outDir, tarballName(manifest.name));
  execFileSync("tar", ["czf", tarball, "-C", join(stageRoot, name), "package"]);
  return tarballName(manifest.name);
}

function compileHost(target: string): void {
  mkdirSync(join(target, "core"), { recursive: true });
  const sources = readdirSync(join(ROOT, "apps/cell/src"))
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .map((file) => join(ROOT, "apps/cell/src", file));
  execFileSync(
    "pnpm",
    [
      "exec", "tsc",
      ...sources,
      "--rootDir", join(ROOT, "apps/cell/src"),
      "--outDir", join(target, "core"),
      "--module", "NodeNext",
      "--moduleResolution", "NodeNext",
      "--target", "ES2022",
      "--lib", "ES2022",
      "--types", "node",
      "--skipLibCheck",
      "--strict",
      "--declaration", "false",
      "--sourceMap", "false"
    ],
    { cwd: ROOT, stdio: "inherit" }
  );
}

function writeManifest(target: string, name: string, port: number): void {
  const template = readFileSync(join(ROOT, "apps/cell/agent.json"), "utf8");
  const manifest = template.replaceAll("__NAME__", name).replaceAll("__PORT__", String(port));
  writeFileSync(join(target, "agent.json"), manifest);
}

function writePackageJson(target: string, name: string, tarballs: string[]): void {
  const dependencies: Record<string, string> = {};
  for (const tarball of tarballs) dependencies[`@softlet/${tarball.split("-")[1]}`] = `file:vendor/${tarball}`;
  const pkg = {
    name: `cell-${name}`,
    private: true,
    version: "0.1.0",
    type: "module",
    scripts: {
      start: "node core/main.js",
      status: "node core/cli.js status",
      log: "node core/cli.js log",
      rollback: "node core/cli.js rollback"
    },
    dependencies
  };
  writeFileSync(join(target, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);

  const overrides = Object.entries(dependencies)
    .map(([dep, spec]) => `  "${dep}": "${spec}"`)
    .join("\n");
  writeFileSync(join(target, "pnpm-workspace.yaml"), `overrides:\n${overrides}\n`);
}

async function freePort(): Promise<number> {
  return new Promise((resolvePort) => {
    const server = createNetServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

async function smoke(target: string): Promise<void> {
  const port = await freePort();
  const child = spawn("node", ["core/main.js"], {
    cwd: target,
    env: {
      ...process.env,
      PORT: String(port),
      SOFTLET_HOME: join(target, "data"),
      SOFTLET_CREDENTIALS: join(target, "no-credentials"),
      DEEPSEEK_API_KEY: ""
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  child.stdout?.on("data", (chunk) => (output += String(chunk)));
  child.stderr?.on("data", (chunk) => (output += String(chunk)));

  const deadline = Date.now() + 15_000;
  try {
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/health`);
        if (response.ok) {
          const health = (await response.json()) as { ok?: boolean; cell?: string };
          if (health.ok === true) return;
        }
      } catch {
        // not listening yet
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 150));
    }
    throw new Error(`health check timed out\n${output}`);
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolveWait) => setTimeout(resolveWait, 300));
    if (!child.killed) child.kill("SIGKILL");
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  ensureBuilt();

  const target = options.target;
  const stageRoot = join(tmpdir(), `softlet-cell-${process.pid}-${Date.now()}`);
  try {
    mkdirSync(join(target, "vendor"), { recursive: true });
    mkdirSync(join(target, "data"), { recursive: true });

    const tarballs = PACKAGES.map((name) => packPackage(name, stageRoot, join(target, "vendor")));
    compileHost(target);
    const appTarget = join(target, "app");
    mkdirSync(join(appTarget, "gen", "1"), { recursive: true });
    cpSync(join(ROOT, "apps/cell/app"), join(appTarget, "gen", "1"), { recursive: true });
    symlinkSync(join("gen", "1"), join(appTarget, "current"), "dir");
    cpSync(join(ROOT, "apps/cell/shell"), join(target, "core", "shell"), { recursive: true });
    cpSync(join(ROOT, "apps/cell/AGENTS.md"), join(target, "AGENTS.md"));
    writeManifest(target, options.name, options.port);
    writePackageJson(target, options.name, tarballs);

    console.log(`cell:new: installing dependencies in ${relative(process.cwd(), target) || "."}`);
    execFileSync("pnpm", ["install"], { cwd: target, stdio: "inherit" });

    // The manifest and vendor are complete now; record the hash the cell verifies at boot.
    execFileSync("node", [join("core", "cli.js"), "seal"], { cwd: target, stdio: "inherit" });

    console.log("cell:new: smoke testing");
    await smoke(target);

    console.log(`\ncell ready: ${target}`);
    console.log(`  cd ${target} && pnpm start`);
    console.log(`  open http://127.0.0.1:${options.port}`);
    console.log("  key: export DEEPSEEK_API_KEY=... (never inside the cell)");
  } catch (error) {
    rmSync(target, { recursive: true, force: true });
    throw error;
  } finally {
    rmSync(stageRoot, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(`cell:new failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
