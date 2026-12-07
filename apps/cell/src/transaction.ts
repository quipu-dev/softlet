/**
 * Growth transactions: snapshot a candidate generation, check it, switch
 * `app/current` atomically, and keep enough history to roll back.
 *
 * The app is the only thing a turn may change, so `current` is the single
 * source of truth: the host serves `app/current`, tools write into
 * `app/gen/N+1`, and nothing else moves the pointer.
 */
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { createServer as createNetServer } from "node:net";
import { join, resolve } from "node:path";

const KEEP_GENERATIONS = 5;
const KEEP_REJECTED = 3;

export type CheckResult = { name: string; ok: boolean; detail?: string };

export type TransactionRecord = {
  at: string;
  kind: "commit" | "reject" | "rollback";
  generation: number;
  previous?: number;
  checks?: CheckResult[];
  coreHash: string;
  note?: string;
};

export type Candidate = { generation: number; dir: string };

export type CommitOutcome = {
  ok: boolean;
  generation: number;
  previous?: number;
  checks: CheckResult[];
  error?: string;
};

export type CoreStatus = "ok" | "mismatch" | "unrecorded";

type Manifest = {
  name?: string;
  version?: string;
  core?: { version?: string; hash?: string };
  app?: { root?: string };
  check?: { command?: string; timeoutMs?: number };
};

/** Sorted, path-and-content digest of `core/` plus the manifest (minus its own hash). */
export function computeCoreHash(cellRoot: string): string {
  const manifest = readJson(join(cellRoot, "agent.json")) as Record<string, unknown>;
  const core = manifest.core;
  if (core !== null && typeof core === "object" && !Array.isArray(core)) {
    delete (core as Record<string, unknown>).hash;
  }

  const hash = createHash("sha256");
  for (const file of walkFiles(join(cellRoot, "core"))) {
    hash.update("file\0");
    hash.update(file.rel);
    hash.update("\0");
    const stat = lstatSync(file.abs);
    hash.update(stat.isSymbolicLink() ? `link:${readlinkSync(file.abs)}` : readFileSync(file.abs));
    hash.update("\0");
  }
  hash.update("manifest\0");
  hash.update(stableStringify(manifest));
  return `sha256:${hash.digest("hex")}`;
}

export class CellStore {
  readonly root: string;
  readonly appDir: string;

  constructor(cellRoot: string) {
    this.root = resolve(cellRoot);
    const manifest = this.manifest();
    this.appDir = join(this.root, manifest.app?.root ?? "app");
  }

  manifest(): Manifest {
    return readJson(join(this.root, "agent.json")) as Manifest;
  }

  /** `ok` when core and manifest still match the hash recorded at birth. */
  verifyCore(): CoreStatus {
    const statePath = join(this.root, ".softlet", "state.json");
    if (!existsSync(statePath)) return "unrecorded";
    const state = readJson(statePath) as { coreHash?: string };
    const recorded = state.coreHash;
    if (typeof recorded !== "string" || recorded === "") return "unrecorded";
    const current = computeCoreHash(this.root);
    const claimed = this.manifest().core?.hash;
    return current === recorded && claimed === recorded ? "ok" : "mismatch";
  }

  currentGeneration(): number | undefined {
    const pointer = join(this.appDir, "current");
    if (!existsSync(pointer)) return undefined;
    const target = readlinkSync(pointer);
    const match = /(?:^|\/)gen\/(\d+)$/.exec(target.replace(/\/+$/, ""));
    return match === null ? undefined : Number(match[1]);
  }

  currentDir(): string | undefined {
    const generation = this.currentGeneration();
    return generation === undefined ? undefined : this.generationDir(generation);
  }

  generationDir(generation: number): string {
    return join(this.appDir, "gen", String(generation));
  }

  generations(): number[] {
    const dir = join(this.appDir, "gen");
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
      .map((entry) => Number(entry.name))
      .sort((a, b) => a - b);
  }

  /** Create the next candidate as a copy of the generation `current` points at. */
  begin(): Candidate {
    const generation = Math.max(0, ...this.generations(), this.currentGeneration() ?? 0) + 1;
    const dir = this.generationDir(generation);
    rmSync(dir, { recursive: true, force: true });
    const base = this.currentDir();
    if (base === undefined || !existsSync(base)) {
      mkdirSync(dir, { recursive: true });
    } else {
      cpSync(base, dir, { recursive: true });
    }
    return { generation, dir };
  }

  discard(candidate: Candidate): void {
    rmSync(candidate.dir, { recursive: true, force: true });
  }

  /**
   * Check the candidate, then switch `current`. A rejected candidate stays on
   * disk for inspection but never becomes current.
   */
  async commit(
    candidate: Candidate,
    checks: (candidate: Candidate) => Promise<CheckResult[]> = (candidate) => runChecks(this, candidate)
  ): Promise<CommitOutcome> {
    const previous = this.currentGeneration();
    if (!existsSync(candidate.dir)) {
      return { ok: false, generation: candidate.generation, checks: [], error: "candidate_missing" };
    }

    const before = computeCoreHash(this.root);
    let results: CheckResult[];
    try {
      results = await checks(candidate);
    } catch (error) {
      results = [{ name: "check", ok: false, detail: error instanceof Error ? error.message : String(error) }];
    }

    const after = computeCoreHash(this.root);
    if (after !== before) {
      results = [...results, { name: "core", ok: false, detail: "core changed while checking" }];
    } else {
      results = [...results, { name: "core", ok: true }];
    }

    const failed = results.find((result) => !result.ok);
    if (failed !== undefined) {
      this.record({ kind: "reject", generation: candidate.generation, previous, checks: results, note: failed.name });
      this.prune();
      return { ok: false, generation: candidate.generation, checks: results, error: `${failed.name}: ${failed.detail ?? "failed"}` };
    }

    this.switchTo(candidate.generation);
    this.record({ kind: "commit", generation: candidate.generation, previous, checks: results });
    this.prune();
    return { ok: true, generation: candidate.generation, previous, checks: results };
  }

  /** Point `current` at an earlier generation; the default is the one before it. */
  rollback(to?: number): { from: number; to: number } {
    const from = this.currentGeneration();
    if (from === undefined) throw new Error("no_current_generation");
    const target = to ?? this.previousCommitted(from);
    if (target === undefined) throw new Error("no_previous_generation");
    if (!existsSync(this.generationDir(target))) throw new Error(`generation_${target}_missing`);
    this.switchTo(target);
    this.record({ kind: "rollback", generation: target, previous: from });
    return { from, to: target };
  }

  records(limit = 50): TransactionRecord[] {
    const path = join(this.root, ".softlet", "transactions.jsonl");
    if (!existsSync(path)) return [];
    const lines = readFileSync(path, "utf8").split("\n").filter((line) => line.trim() !== "");
    const records: TransactionRecord[] = [];
    for (const line of lines.slice(-limit)) {
      try {
        records.push(JSON.parse(line) as TransactionRecord);
      } catch {
        // a torn last line is not a reason to hide the rest
      }
    }
    return records;
  }

  status(): {
    cell: string;
    current?: number;
    generations: number[];
    core: CoreStatus;
    recent: TransactionRecord[];
  } {
    return {
      cell: this.manifest().name ?? "cell",
      ...(this.currentGeneration() === undefined ? {} : { current: this.currentGeneration() }),
      generations: this.generations(),
      core: this.verifyCore(),
      recent: this.records(10).reverse()
    };
  }

  private previousCommitted(from: number): number | undefined {
    const earlier = this.records(500)
      .filter((record) => record.kind === "commit" && record.generation < from)
      .map((record) => record.generation);
    const candidates = [...new Set(earlier)].sort((a, b) => b - a);
    for (const generation of candidates) {
      if (existsSync(this.generationDir(generation))) return generation;
    }
    return undefined;
  }

  private switchTo(generation: number): void {
    mkdirSync(this.appDir, { recursive: true });
    const temp = join(this.appDir, `.current.${process.pid}.${Date.now()}.tmp`);
    symlinkSync(join("gen", String(generation)), temp, "dir");
    renameSync(temp, join(this.appDir, "current"));
  }

  private record(entry: Omit<TransactionRecord, "at" | "coreHash">): void {
    const dir = join(this.root, ".softlet");
    mkdirSync(dir, { recursive: true });
    const record: TransactionRecord = { at: new Date().toISOString(), coreHash: computeCoreHash(this.root), ...entry };
    appendFileSync(join(dir, "transactions.jsonl"), `${JSON.stringify(record)}\n`);
  }

  /** Keep the pointer's neighbourhood; old candidates are disposable. */
  private prune(): void {
    const current = this.currentGeneration();
    const all = this.generations();
    const keep = new Set<number>();
    if (current !== undefined) keep.add(current);
    const records = this.records(500);
    const committed = records.filter((record) => record.kind === "commit").map((record) => record.generation);
    for (const generation of [...new Set(committed)].sort((a, b) => b - a).slice(0, KEEP_GENERATIONS)) keep.add(generation);
    const rejected = records.filter((record) => record.kind === "reject").map((record) => record.generation);
    for (const generation of [...new Set(rejected)].sort((a, b) => b - a).slice(0, KEEP_REJECTED)) keep.add(generation);
    for (const generation of all) {
      if (keep.has(generation)) continue;
      rmSync(this.generationDir(generation), { recursive: true, force: true });
    }
  }
}

/** The stock checks: layout, syntax, an optional manifest command, then a real boot. */
export async function runChecks(store: CellStore, candidate: Candidate): Promise<CheckResult[]> {
  const results: CheckResult[] = [layoutCheck(candidate.dir), syntaxCheck(candidate.dir)];
  if (results.some((result) => !result.ok)) return results;
  const command = store.manifest().check?.command;
  if (typeof command === "string" && command.trim() !== "") {
    results.push(await commandCheck(store, candidate, command));
  }
  results.push(await bootCheck(store, candidate));
  return results;
}

function layoutCheck(dir: string): CheckResult {
  const index = join(dir, "index.html");
  return existsSync(index) && statSync(index).isFile()
    ? { name: "layout", ok: true }
    : { name: "layout", ok: false, detail: "app/index.html missing" };
}

function syntaxCheck(dir: string): CheckResult {
  for (const file of walkFiles(dir)) {
    if (/\.(m|c)?js$/.test(file.rel)) {
      const result = run("node", ["--check", file.abs], process.cwd(), 20_000);
      if (result.code !== 0) {
        return { name: "syntax", ok: false, detail: `${file.rel}: ${(result.stderr || result.stdout).trim().slice(0, 400)}` };
      }
    } else if (file.rel.endsWith(".json")) {
      try {
        JSON.parse(readFileSync(file.abs, "utf8"));
      } catch (error) {
        return { name: "syntax", ok: false, detail: `${file.rel}: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
  }
  return { name: "syntax", ok: true };
}

async function commandCheck(store: CellStore, candidate: Candidate, command: string): Promise<CheckResult> {
  const timeout = store.manifest().check?.timeoutMs ?? 60_000;
  const result = await new Promise<{ code: number; output: string }>((done) => {
    const child = spawn("bash", ["-c", command], {
      cwd: candidate.dir,
      env: { ...process.env, CELL_APP_DIR: candidate.dir },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += String(chunk)));
    child.stderr.on("data", (chunk) => (output += String(chunk)));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code: code ?? 1, output });
    });
  });
  return result.code === 0
    ? { name: "command", ok: true }
    : { name: "command", ok: false, detail: result.output.trim().slice(-600) || `exit ${result.code}` };
}

/**
 * Boot the candidate against the current core with a disposable copy of the
 * memory: it must answer /health, serve the app, and read the old history.
 */
async function bootCheck(store: CellStore, candidate: Candidate): Promise<CheckResult> {
  const name = `check-${candidate.generation}-${process.pid}-${Date.now()}`;
  const root = join(store.root, ".softlet", "check", name);
  const port = await freePort();
  mkdirSync(root, { recursive: true });

  try {
    cpSync(join(store.root, "core"), join(root, "core"), { recursive: true });
    cpSync(join(store.root, "agent.json"), join(root, "agent.json"));
    for (const dir of ["node_modules", "vendor"]) {
      const from = join(store.root, dir);
      if (existsSync(from)) symlinkSync(from, join(root, dir), "dir");
    }
    symlinkSync(candidate.dir, join(root, "app"), "dir");
    const data = join(root, "data");
    const live = join(store.root, "data");
    if (existsSync(live)) cpSync(live, data, { recursive: true });
    else mkdirSync(data, { recursive: true });

    const child = spawn("node", [join(root, "core", "main.js")], {
      cwd: root,
      env: {
        ...process.env,
        PORT: String(port),
        SOFTLET_HOME: data,
        SOFTLET_APP_ROOT: candidate.dir,
        SOFTLET_CREDENTIALS: join(root, "no-credentials"),
        DEEPSEEK_API_KEY: ""
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += String(chunk)));
    child.stderr.on("data", (chunk) => (output += String(chunk)));

    try {
      const health = await waitFor(async () => {
        const response = await fetch(`http://127.0.0.1:${port}/health`).catch(() => undefined);
        if (response?.ok !== true) return undefined;
        return (await response.json()) as { ok?: boolean; core?: string; cell?: string };
      }, 10_000);
      if (health?.ok !== true) {
        return { name: "health", ok: false, detail: `host did not start\n${output.slice(-600)}` };
      }
      if (health.core === "mismatch") return { name: "health", ok: false, detail: "core hash mismatch" };

      const app = await fetch(`http://127.0.0.1:${port}/app/`).catch(() => undefined);
      if (app?.status !== 200 || !(app.headers.get("content-type") ?? "").includes("text/html")) {
        return { name: "health", ok: false, detail: `app preview failed (${app?.status ?? "no response"})` };
      }

      const history = await fetch(`http://127.0.0.1:${port}/api/history`).catch(() => undefined);
      if (history?.status !== 200) return { name: "memory", ok: false, detail: `history returned ${history?.status ?? "no response"}` };
      const body = (await history.json().catch(() => undefined)) as { messages?: unknown } | undefined;
      if (!Array.isArray(body?.messages)) return { name: "memory", ok: false, detail: "history has no messages array" };

      return { name: "health", ok: true };
    } finally {
      child.kill("SIGTERM");
      await new Promise((wait) => setTimeout(wait, 300));
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  } catch (error) {
    return { name: "health", ok: false, detail: error instanceof Error ? error.message : String(error) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function freePort(): Promise<number> {
  return new Promise((done) => {
    const server = createNetServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => done(port));
    });
  });
}

function run(command: string, args: string[], cwd: string, timeout: number): { code: number; stdout: string; stderr: string } {
  // Only `node --check` is synchronous here; the rest of the pipeline awaits.
  try {
    const stdout = execFileSync(command, args, { cwd, timeout, stdio: ["ignore", "pipe", "pipe"] });
    return { code: 0, stdout: String(stdout), stderr: "" };
  } catch (error) {
    const failure = error as { status?: number; stdout?: Buffer; stderr?: Buffer };
    return { code: failure.status ?? 1, stdout: String(failure.stdout ?? ""), stderr: String(failure.stderr ?? "") };
  }
}

async function waitFor<T>(probe: () => Promise<T | undefined>, timeout: number): Promise<T | undefined> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== undefined) return value;
    await new Promise((wait) => setTimeout(wait, 120));
  }
  return undefined;
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object)
    .filter((key) => object[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(object[key])}`)
    .join(",")}}`;
}

function walkFiles(root: string, prefix = ""): Array<{ rel: string; abs: string }> {
  if (!existsSync(root)) return [];
  const out: Array<{ rel: string; abs: string }> = [];
  for (const name of readdirSync(root).sort()) {
    const abs = join(root, name);
    const rel = prefix === "" ? name : `${prefix}/${name}`;
    const stat = lstatSync(abs);
    if (stat.isDirectory()) out.push(...walkFiles(abs, rel));
    else out.push({ rel, abs });
  }
  return out;
}

export function formatStatus(store: CellStore): string {
  const status = store.status();
  const lines = [
    `cell ${status.cell}`,
    `current ${status.current ?? "none"}  generations ${status.generations.join(",") || "none"}`,
    `core ${status.core}`
  ];
  for (const record of status.recent.slice(0, 5)) {
    lines.push(`  ${record.at} ${record.kind} gen=${record.generation}${record.note === undefined ? "" : ` ${record.note}`}`);
  }
  return lines.join("\n");
}

export function saveCoreHash(store: CellStore): string {
  const hash = computeCoreHash(store.root);
  const manifestPath = join(store.root, "agent.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
  const core = (manifest.core ?? {}) as Record<string, unknown>;
  core.hash = hash;
  manifest.core = core;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  mkdirSync(join(store.root, ".softlet"), { recursive: true });
  writeFileSync(
    join(store.root, ".softlet", "state.json"),
    `${JSON.stringify({ version: 1, coreHash: hash, createdAt: new Date().toISOString() }, null, 2)}\n`
  );
  return hash;
}
