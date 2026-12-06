import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { emptyPage, fieldsForTable, tablesIn, validatePage, type SlotPage } from "@softlet/schema";
import { countRows, describeTable, ensureTable, openDatabase } from "./db.js";

/** Instance ids double as directory names and kernel tenant ids. */
const INSTANCE_ID = /^[a-z0-9][a-z0-9-]{1,63}$/;

/** Instance format, frozen at M4. Missing on disk means 0 (pre-M4). */
export const INSTANCE_FORMAT_VERSION = 1;

export type InstanceMeta = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  schemaVersion: 1;
  formatVersion: number;
  lastActivityAt?: string;
};

export type HistoryEntry = {
  at: string;
  reason: string;
  title: string;
  blocks: number;
  tables: Record<string, string[]>;
};

export type TableSummary = { table: string; columns: { name: string; kind: string }[]; rows: number };

export class InstanceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InstanceError";
  }
}

export function resolveHome(explicit?: string): string {
  return explicit ?? process.env.SOFTLET_HOME ?? join(process.cwd(), "instances");
}

export function assertInstanceId(id: string): void {
  if (!INSTANCE_ID.test(id)) throw new InstanceError(`invalid instance id: ${JSON.stringify(id)}`);
}

export function writeAtomic(path: string, content: string): void {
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
  const now = new Date().toISOString();
  const meta: InstanceMeta = {
    id: `${slugify(name)}-${Math.random().toString(16).slice(2, 8)}`,
    name,
    createdAt: now,
    updatedAt: now,
    schemaVersion: 1,
    formatVersion: INSTANCE_FORMAT_VERSION,
    lastActivityAt: now
  };

  const dir = instanceDir(home, meta.id);
  mkdirSync(join(dir, "state"), { recursive: true });
  mkdirSync(join(dir, "history"), { recursive: true });
  mkdirSync(join(dir, "sessions"), { recursive: true });
  writeAtomic(join(dir, "instance.json"), `${JSON.stringify(meta, null, 2)}\n`);
  writeAtomic(join(dir, "app.json"), `${JSON.stringify(emptyPage(name), null, 2)}\n`);
  return meta;
}

export function listInstances(home: string): InstanceMeta[] {
  const root = join(home, "instances");
  if (!existsSync(root)) return [];

  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => readMeta(join(root, entry.name)))
    .filter((meta): meta is InstanceMeta => meta !== undefined)
    .sort((left, right) => (right.lastActivityAt ?? right.createdAt).localeCompare(left.lastActivityAt ?? left.createdAt));
}

function readMeta(dir: string): InstanceMeta | undefined {
  const file = join(dir, "instance.json");
  if (!existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<InstanceMeta>;
    if (typeof raw.id !== "string" || typeof raw.name !== "string") return undefined;
    return {
      id: raw.id,
      name: raw.name,
      createdAt: raw.createdAt ?? new Date(0).toISOString(),
      updatedAt: raw.updatedAt ?? raw.createdAt ?? new Date(0).toISOString(),
      schemaVersion: 1,
      formatVersion: typeof raw.formatVersion === "number" ? raw.formatVersion : 0,
      ...(raw.lastActivityAt === undefined ? {} : { lastActivityAt: raw.lastActivityAt })
    };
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

  get name(): string {
    return this.meta.name;
  }

  page(): SlotPage {
    const raw = readFileSync(join(this.dir, "app.json"), "utf8");
    const parsed = validatePage(JSON.parse(raw));
    if (!parsed.ok) {
      throw new InstanceError(`app.json is not a valid page: ${parsed.errors.join("; ")}`);
    }
    return parsed.page;
  }

  /** Snapshot the current page and its table shape, then write the new page. */
  savePage(page: SlotPage, reason: string): SlotPage {
    this.#snapshot(this.page(), reason);
    writeAtomic(join(this.dir, "app.json"), `${JSON.stringify(page, null, 2)}\n`);
    this.touch();
    return page;
  }

  /** Restores a snapshot as a new revision, so the restore itself is undoable. */
  restore(at: string): SlotPage {
    const snapshot = this.#readSnapshot(at);
    this.#snapshot(this.page(), `restore ${at}`);
    writeAtomic(join(this.dir, "app.json"), `${JSON.stringify(snapshot, null, 2)}\n`);
    this.touch();
    return snapshot;
  }

  history(): HistoryEntry[] {
    const root = join(this.dir, "history");
    if (!existsSync(root)) return [];

    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        const metaFile = join(root, entry.name, "snapshot.json");
        const meta = existsSync(metaFile)
          ? (JSON.parse(readFileSync(metaFile, "utf8")) as Partial<HistoryEntry>)
          : {};
        return {
          at: entry.name,
          reason: meta.reason ?? "unknown",
          title: meta.title ?? "",
          blocks: meta.blocks ?? 0,
          tables: meta.tables ?? {}
        };
      })
      .sort((left, right) => right.at.localeCompare(left.at));
  }

  tables(): TableSummary[] {
    const page = this.page();
    const db = this.db();
    return tablesIn(page).map((table) => {
      const existing = describeTable(db, table);
      const columns =
        existing.length > 0
          ? existing.map((column) => ({ name: column.name, kind: column.kind }))
          : fieldsForTable(page, table).map((field) => ({ name: field.name, kind: field.kind }));
      return {
        table,
        columns,
        rows: existing.length > 0 ? countRows(db, table) : 0
      };
    });
  }

  /** Ensures every table referenced by the page exists with the page's fields. */
  ensureTables(): void {
    const page = this.page();
    const db = this.db();
    for (const table of tablesIn(page)) {
      const fields = fieldsForTable(page, table);
      ensureTable(
        db,
        table,
        fields.map((field) => ({ name: field.name, kind: field.kind }))
      );
    }
  }

  touch(): void {
    const now = new Date().toISOString();
    const meta: InstanceMeta = { ...this.meta, updatedAt: now, lastActivityAt: now };
    Object.assign(this.meta, meta);
    writeAtomic(join(this.dir, "instance.json"), `${JSON.stringify(meta, null, 2)}\n`);
  }

  rename(name: string): InstanceMeta {
    const meta: InstanceMeta = { ...this.meta, name, updatedAt: new Date().toISOString() };
    Object.assign(this.meta, meta);
    writeAtomic(join(this.dir, "instance.json"), `${JSON.stringify(meta, null, 2)}\n`);
    return meta;
  }

  db(): DatabaseSync {
    this.#db ??= openDatabase(join(this.dir, "data.sqlite"));
    return this.#db;
  }

  close(): void {
    // node:sqlite has no separate close here; keep the handle until process exit.
    this.#db = undefined;
  }

  /** Moves the instance directory into the home's trash folder. */
  toTrash(): string {
    const trash = join(this.home, ".trash");
    mkdirSync(trash, { recursive: true });
    const target = join(trash, `${this.id}-${Date.now().toString(36)}`);
    renameSync(this.dir, target);
    return target;
  }

  #snapshot(page: SlotPage, reason: string): void {
    const at = uniqueStamp(join(this.dir, "history"), new Date().toISOString().replace(/[:.]/g, "-"));
    const dir = join(this.dir, "history", at);
    mkdirSync(dir, { recursive: true });

    const tables: Record<string, string[]> = {};
    for (const table of tablesIn(page)) {
      tables[table] = fieldsForTable(page, table).map((field) => field.name);
    }

    writeAtomic(join(dir, "app.json"), `${JSON.stringify(page, null, 2)}\n`);
    writeAtomic(
      join(dir, "snapshot.json"),
      `${JSON.stringify(
        { at, reason, title: page.title, blocks: page.blocks.length, tables },
        null,
        2
      )}\n`
    );
  }

  #readSnapshot(at: string): SlotPage {
    if (!/^[0-9T-]+Z?$/.test(at) && !/^[0-9TZ-]+$/.test(at)) {
      throw new InstanceError(`invalid snapshot id: ${JSON.stringify(at)}`);
    }
    const file = join(this.dir, "history", at, "app.json");
    if (!existsSync(file)) throw new InstanceError(`snapshot not found: ${at}`);
    const parsed = validatePage(JSON.parse(readFileSync(file, "utf8")));
    if (!parsed.ok) throw new InstanceError(`snapshot is not a valid page: ${parsed.errors.join("; ")}`);
    return parsed.page;
  }
}

export function openInstance(home: string, id: string): Instance {
  return new Instance(home, id);
}

/** Removes an empty instance directory after a failed import, best effort. */
export function discardInstanceDir(home: string, id: string): void {
  try {
    rmdirSync(instanceDir(home, id));
  } catch {
    // Non-empty directories are left for the operator.
  }
}

/** Two writes in the same millisecond must not overwrite one snapshot. */
function uniqueStamp(root: string, base: string): string {
  let candidate = base;
  let suffix = 1;
  while (existsSync(join(root, candidate))) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}
