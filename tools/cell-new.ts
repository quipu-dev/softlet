/**
 * Scaffold one cell outside the repo.
 *
 * A cell is a folder that runs with `node start.js`: `packages/` holds the
 * runtime sources, `dist/` is rebuilt from them, `app/` is the editable
 * software, and `node_modules/` travels with the folder. The repo is not
 * referenced after scaffolding.
 *
 *   pnpm cell:new /path/to/my-cell [--name my-cell] [--port 4319]
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATE = join(ROOT, "apps", "cell");
const RUNTIME_PACKAGES = ["kernel", "planner", "session"] as const;

type Options = { target: string; name: string; port?: number };

function fail(message: string): never {
  console.error(`cell:new: ${message}`);
  process.exit(1);
}

function parseArgs(argv: string[]): Options {
  const positional: string[] = [];
  let name: string | undefined;
  let port: number | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--name") {
      name = argv[++index];
      if (name === undefined || name === "") fail("--name needs a value");
    } else if (arg === "--port") {
      const value = Number(argv[++index]);
      if (!Number.isInteger(value) || value < 1 || value > 65535) fail("--port must be an integer between 1 and 65535");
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
  if (resolved === ROOT || resolved.startsWith(ROOT + sep)) fail("target must be outside the repo");
  if (existsSync(resolved) && readdirSync(resolved).length > 0) fail(`${resolved} is not empty`);

  return { target: resolved, name: name ?? basename(resolved), ...(port === undefined ? {} : { port }) };
}

function readRepoManifest(): { version: string; typesVersion: string } {
  const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    devDependencies?: Record<string, string>;
  };
  return {
    version: "0.1.0",
    typesVersion: manifest.devDependencies?.["@types/node"] ?? "^24.0.0"
  };
}

/** Source trees travel; build output and installed deps do not. */
function copySources(from: string, to: string): void {
  cpSync(from, to, {
    recursive: true,
    filter: (path) => {
      const name = basename(path);
      if (name === "node_modules" || name === "dist") return false;
      if (name.endsWith(".tsbuildinfo")) return false;
      return !path.includes(`${sep}.git${sep}`);
    }
  });
}

/** Each package owns its build command; the launcher only supplies `OUT_DIR`. */
function writeBuildScript(packageDir: string, config: string): void {
  const path = join(packageDir, "package.json");
  const manifest = JSON.parse(readFileSync(path, "utf8")) as {
    scripts?: Record<string, string>;
  };
  manifest.scripts = { ...(manifest.scripts ?? {}), build: `tsc -p ${config} --outDir "\${OUT_DIR:-dist}"` };
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

function writeCellTsconfig(packageDir: string): void {
  writeFileSync(
    join(packageDir, "tsconfig.cell.json"),
    `${JSON.stringify(
      {
        extends: "./tsconfig.json",
        exclude: ["src/**/*.test.ts", "src/**/*.test.tsx", "src/**/__tests__/**", "test/**"]
      },
      null,
      2
    )}\n`
  );
}

function writeCellHostPackage(target: string): void {
  const dir = join(target, "packages", "cell-host");
  mkdirSync(dir, { recursive: true });
  cpSync(join(TEMPLATE, "src"), join(dir, "src"), { recursive: true });
  cpSync(join(TEMPLATE, "shell"), join(dir, "shell"), { recursive: true });
  cpSync(join(TEMPLATE, "package.json"), join(dir, "package.json"));
  writeBuildScript(dir, "tsconfig.cell.json");
  writeFileSync(
    join(dir, "tsconfig.json"),
    `${JSON.stringify(
      {
        extends: "../../tsconfig.base.json",
        compilerOptions: { rootDir: "src", outDir: "dist", declaration: false, declarationMap: false, sourceMap: false },
        include: ["src/**/*.ts"]
      },
      null,
      2
    )}\n`
  );
}

function writeManifest(options: Options): void {
  const manifest = JSON.parse(readFileSync(join(TEMPLATE, "agent.json"), "utf8")) as {
    name: string;
    runtime: { entry: string; port?: number };
  };
  manifest.name = options.name;
  if (options.port !== undefined) manifest.runtime.port = options.port;
  writeFileSync(join(options.target, "agent.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

function writeRootPackage(options: Options): void {
  const repo = readRepoManifest();
  const dependencies: Record<string, string> = {};
  for (const name of ["cell-host", ...RUNTIME_PACKAGES]) dependencies[`@softlet/${name}`] = "workspace:*";

  writeFileSync(
    join(options.target, "package.json"),
    `${JSON.stringify(
      {
        name: `cell-${options.name}`,
        private: true,
        version: repo.version,
        type: "module",
        scripts: {
          start: "node start.js",
          status: "node dist/cell-host/cli.js status",
          replay: "node dist/cell-host/cli.js replay"
        },
        dependencies,
        devDependencies: { "@types/node": repo.typesVersion, typescript: "~5.9.3" }
      },
      null,
      2
    )}\n`
  );
  // Flat, real directories: the compiled code in `dist/` must resolve the same
  // dependencies a copied folder carries, without a store to link against.
  writeFileSync(join(options.target, "pnpm-workspace.yaml"), "packages:\n  - packages/*\nnodeLinker: hoisted\n");
}

function install(target: string): void {
  console.log("cell:new: installing dependencies");
  execFileSync("pnpm", ["install"], { cwd: target, stdio: "inherit" });
}

/** Run the real gesture: `node start.js`, then read the address it recorded. */
async function smoke(target: string): Promise<void> {
  console.log("cell:new: smoke testing `node start.js`");
  const child = spawn(process.execPath, ["start.js"], {
    cwd: target,
    env: {
      ...process.env,
      SOFTLET_CREDENTIALS: join(target, "no-credentials"),
      DEEPSEEK_API_KEY: ""
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  child.stdout?.on("data", (chunk) => (output += String(chunk)));
  child.stderr?.on("data", (chunk) => (output += String(chunk)));

  try {
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`start.js exited with ${child.exitCode}\n${output}`);
      const run = readRun(target);
      if (run?.state === "listening" && typeof run.port === "number") {
        const response = await fetch(`http://127.0.0.1:${run.port}/health`).catch(() => undefined);
        if (response?.ok === true) {
          const health = (await response.json()) as { ok?: boolean; cell?: string };
          if (health.ok === true) return;
        }
      }
      await new Promise((wait) => setTimeout(wait, 200));
    }
    throw new Error(`health check timed out\n${output}`);
  } finally {
    child.kill("SIGTERM");
    await new Promise((wait) => setTimeout(wait, 400));
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}

function readRun(target: string): { state?: string; port?: number } | undefined {
  const path = join(target, ".softlet", "run.json");
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as { state?: string; port?: number };
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const target = options.target;

  try {
    mkdirSync(join(target, "packages"), { recursive: true });
    mkdirSync(join(target, "data"), { recursive: true });

    for (const name of RUNTIME_PACKAGES) {
      const dest = join(target, "packages", name);
      copySources(join(ROOT, "packages", name), dest);
      writeCellTsconfig(dest);
      writeBuildScript(dest, "tsconfig.cell.json");
    }

    writeCellHostPackage(target);
    writeCellTsconfig(join(target, "packages", "cell-host"));
    cpSync(join(TEMPLATE, "app"), join(target, "app"), { recursive: true });
    cpSync(join(TEMPLATE, "start.js"), join(target, "start.js"));
    cpSync(join(ROOT, "tsconfig.base.json"), join(target, "tsconfig.base.json"));
    cpSync(join(TEMPLATE, "AGENTS.md"), join(target, "AGENTS.md"));
    writeManifest(options);
    writeRootPackage(options);

    install(target);
    await smoke(target);

    console.log(`\ncell ready: ${target}`);
    console.log("  cd <cell> && node start.js");
    console.log("  address: .softlet/run.json");
    console.log("  key: export DEEPSEEK_API_KEY=... (never inside the cell)");
  } catch (error) {
    rmSync(target, { recursive: true, force: true });
    throw error;
  }
}

main().catch((error: unknown) => {
  console.error(`cell:new failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
