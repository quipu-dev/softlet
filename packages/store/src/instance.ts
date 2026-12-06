import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { emptyPage, validatePage, type SlotPage } from "@softlet/schema";
import { openDatabase } from "./db.js";

/** Instance ids double as directory names and kernel tenant ids. */
const INSTANCE_ID = /^[a-z0-9][a-z0-9-]{1,63}$/;

export type InstanceMeta = {
  id: string;
  name: string;
  createdAt: string;
  schemaVersion: 1;
};

export type HistoryEntry = { at: string; reason: string };

export class InstanceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InstanceError";
  }
}

export function resolveHome(explicit?: string): string {
  return explicit ?? process.env.SOFTLET_HOME ?? join(process.cwd(), "instances");
}

function assertInstanceId(id: string): void {
  if (!INSTANCE_ID.test(id)) throw new InstanceError(`invalid instance id: ${JSON.stringify(id)}`);
}

function writeAtomic(path: string, content: string): void {
  const temp = `${path}.tmp`;
  writeFileSync(temp, content);
  renameSync(temp, path);
}

export function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return base.length >= 2 ? base : "instance";
}

export function instanceDir(home: string, id: string): string {
  assertInstanceId(id);
  return join(home, "instances", id);
}

export function createInstance(home: string, name: string): InstanceMeta {
  const meta: InstanceMeta = {
    id: `${slugify(name)}-${Math.random().toString(16).slice(2, 8)}`,
    name,
    createdAt: new Date().toISOString(),
    schemaVersion: 1
  };

  const dir = instanceDir(home, meta.id);
  mkdirSync(join(dir, "state"), { recursive: true });
  mkdirSync(join(dir, "history"), { recursive: true });
  writeAtomic(join(dir, "instance.json"), `${JSON.stringify(meta, null, 2)}\n`);
  writeAtomic(join(dir, "app.json"), `${JSON.stringify(emptyPage(name), null, 2)}\n`);
  return meta;
}

export function listInstances(home: string): InstanceMeta[] {
  const root = join(home, "instances");
  if (!existsSync(root)) return [];

  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => readMeta(join(root, entry.name)))
    .filter((meta): meta is InstanceMeta => meta !== undefined)
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

function readMeta(dir: string): InstanceMeta | undefined {
  const file = join(dir, "instance.json");
  if (!existsSync(file)) return undefined;
  try {
    const meta = JSON.parse(readFileSync(file, "utf8")) as InstanceMeta;
    return meta.schemaVersion === 1 ? meta : undefined;
  } catch {
    return undefined;
  }
}

export class Instance {
  readonly home: string;
  readonly dir: string;
  readonly meta: InstanceMeta;
  #db?: DatabaseSync;

  constructor(home: string, id: string) {
    this.home = home;
    this.dir = instanceDir(home, id);
    const meta = readMeta(this.dir);
    if (meta === undefined) throw new InstanceError(`instance not found: ${id}`);
    this.meta = meta;
  }

  get id(): string {
    return this.meta.id;
  }

  get stateDir(): string {
    return join(this.dir, "state");
  }

  page(): SlotPage {
    const raw = readFileSync(join(this.dir, "app.json"), "utf8");
    const parsed = validatePage(JSON.parse(raw));
    if (!parsed.ok) {
      throw new InstanceError(`app.json is not a valid page: ${parsed.errors.join("; ")}`);
    }
    return parsed.page;
  }

  /** Snapshot the current page, then write the new one. Full replacement only. */
  savePage(page: SlotPage, reason: string): SlotPage {
    const current = this.page();
    this.#snapshot(current, reason);
    writeAtomic(join(this.dir, "app.json"), `${JSON.stringify(page, null, 2)}\n`);
    return page;
  }

  history(): HistoryEntry[] {
    const root = join(this.dir, "history");
    if (!existsSync(root)) return [];

    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        const metaFile = join(root, entry.name, "meta.json");
        const meta = existsSync(metaFile)
          ? (JSON.parse(readFileSync(metaFile, "utf8")) as { reason?: string })
          : {};
        return { at: entry.name, reason: meta.reason ?? "unknown" };
      })
      .sort((left, right) => right.at.localeCompare(left.at));
  }

  db(): DatabaseSync {
    this.#db ??= openDatabase(join(this.dir, "data.sqlite"));
    return this.#db;
  }

  close(): void {
    this.#db?.close();
    this.#db = undefined;
  }

  #snapshot(page: SlotPage, reason: string): void {
    const at = new Date().toISOString().replace(/[:.]/g, "-");
    const dir = join(this.dir, "history", at);
    mkdirSync(dir, { recursive: true });
    writeAtomic(join(dir, "app.json"), `${JSON.stringify(page, null, 2)}\n`);
    writeAtomic(join(dir, "meta.json"), `${JSON.stringify({ at, reason }, null, 2)}\n`);
  }
}

export function openInstance(home: string, id: string): Instance {
  return new Instance(home, id);
}
