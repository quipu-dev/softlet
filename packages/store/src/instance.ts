import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { emptyPage, fieldsForTable, tablesIn, validatePage, type SlotPage } from "@softlet/schema";
import { countRows, describeTable, ensureTable, openDatabase } from "./db.js";

/** Instance ids double as directory names and kernel tenant ids. */
const INSTANCE_ID = /^[a-z0-9][a-z0-9-]{1,63}$/;

/**
 * Instance format.
 *  0 -> pre-M4 layout (no sessions/, no archived_at)
 *  1 -> M4 layout
 *  2 -> linear page versions with a cursor (multi-step undo)
 */
export const INSTANCE_FORMAT_VERSION = 2;

export type InstanceMeta = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  schemaVersion: 1;
  formatVersion: number;
  lastActivityAt?: string;
};

/** One page version. `seq` is stable; `at` is its directory name. */
export type VersionEntry = {
  seq: number;
  at: string;
  reason: string;
  title: string;
  blocks: number;
  tables: Record<string, string[]>;
};

export type VersionState = {
  nextSeq: number;
  cursor: number;
  entries: VersionEntry[];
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

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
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
  mkdirSync(join(dir, "versions"), { recursive: true });
  mkdirSync(join(dir, "sessions"), { recursive: true });

  const page = emptyPage(name);
  const at = `0-${stamp()}`;
  mkdirSync(join(dir, "versions", at), { recursive: true });
  writeAtomic(join(dir, "versions", at, "app.json"), `${JSON.stringify(page, null, 2)}\n`);
  writeAtomic(
    join(dir, "versions", at, "meta.json"),
    `${JSON.stringify({ seq: 0, at, reason: "create", title: page.title, blocks: 0, tables: {} }, null, 2)}\n`
  );
  writeAtomic(
    join(dir, "state", "versions.json"),
    `${JSON.stringify(
      {
        nextSeq: 1,
        cursor: 0,
        entries: [{ seq: 0, at, reason: "create", title: page.title, blocks: 0, tables: {} }]
      },
      null,
      2
    )}\n`
  );

  writeAtomic(join(dir, "instance.json"), `${JSON.stringify(meta, null, 2)}\n`);
  writeAtomic(join(dir, "app.json"), `${JSON.stringify(page, null, 2)}\n`);
  return meta;
}

export function listInstances(home: string): InstanceMeta[] {
  const root = join(home, "instances");
  if (!existsSync(root)) return [];

  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => readMeta(join(root, entry.name)))
    .filter((meta): meta is InstanceMeta => meta !== undefined)
    .sort((left, right) =>
      (right.lastActivityAt ?? right.createdAt).localeCompare(left.lastActivityAt ?? left.createdAt)
    );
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

  /**
   * Appends the page as a new version and moves the cursor to it. If the cursor
   * was in the past (after undo), the redo tail is discarded first: history is
   * linear, not a tree.
   */
  savePage(page: SlotPage, reason: string): SlotPage {
    const state = this.#versionState();

    if (state.cursor < state.entries.length - 1) {
      for (const entry of state.entries.slice(state.cursor + 1)) {
        rmSync(join(this.dir, "versions", entry.at), { recursive: true, force: true });
      }
      state.entries = state.entries.slice(0, state.cursor + 1);
    }

    const seq = state.nextSeq;
    const at = `${seq}-${stamp()}`;
    const dir = join(this.dir, "versions", at);
    mkdirSync(dir, { recursive: true });
    writeAtomic(join(dir, "app.json"), `${JSON.stringify(page, null, 2)}\n`);
    const meta = { seq, at, reason, title: page.title, blocks: page.blocks.length, tables: tablesOf(page) };
    writeAtomic(join(dir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);

    state.nextSeq = seq + 1;
    state.entries.push(meta);
    state.cursor = state.entries.length - 1;
    this.#writeVersionState(state);

    writeAtomic(join(this.dir, "app.json"), `${JSON.stringify(page, null, 2)}\n`);
    this.touch();
    return page;
  }

  /** Jumps to an existing version. Returns the page that is now current. */
  checkout(seq: number): SlotPage {
    const state = this.#versionState();
    const index = state.entries.findIndex((entry) => entry.seq === seq);
    if (index < 0) throw new InstanceError(`version not found: ${seq}`);

    const entry = state.entries[index];
    if (entry === undefined) throw new InstanceError(`version not found: ${seq}`);
    const page = this.#readVersionPage(entry);

    state.cursor = index;
    this.#writeVersionState(state);
    writeAtomic(join(this.dir, "app.json"), `${JSON.stringify(page, null, 2)}\n`);
    this.touch();
    return page;
  }

  undo(): SlotPage {
    const state = this.#versionState();
    if (state.cursor <= 0) throw new InstanceError("no earlier version");
    const target = state.entries[state.cursor - 1];
    if (target === undefined) throw new InstanceError("no earlier version");
    return this.checkout(target.seq);
  }

  redo(): SlotPage {
    const state = this.#versionState();
    if (state.cursor >= state.entries.length - 1) throw new InstanceError("no later version");
    const target = state.entries[state.cursor + 1];
    if (target === undefined) throw new InstanceError("no later version");
    return this.checkout(target.seq);
  }

  versions(): VersionState {
    return structuredClone(this.#versionState());
  }

  tables(): TableSummary[] {
    const page = this.page();
    const db = this.db();
    return tablesIn(page).map((table) => {
      const existing = describeTable(db, table);
      // SQLite affinity cannot tell datetime from text, so the page's declared
      // field kind wins whenever it has one.
      const declared = new Map(fieldsForTable(page, table).map((field) => [field.name, field.kind]));
      const columns =
        existing.length > 0
          ? existing.map((column) => ({
              name: column.name,
              kind: declared.get(column.name) ?? column.kind
            }))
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

  #versionState(): VersionState {
    // Read from disk every time: the host is the only writer, but a stale cache
    // silently diverges whenever anything (tests, an import, a manual fix)
    // touches the instance directory between calls.
    const file = join(this.stateDir, "versions.json");
    if (existsSync(file)) {
      return JSON.parse(readFileSync(file, "utf8")) as VersionState;
    }

    // Old instances (format 0/1) keep pre-write snapshots in history/. Turn that
    // into a linear version list ending with the current page, once.
    const state = this.#buildVersionsFromLegacy();
    this.#writeVersionState(state);
    return state;
  }

  #buildVersionsFromLegacy(): VersionState {
    const entries: VersionEntry[] = [];
    const historyRoot = join(this.dir, "history");

    if (existsSync(historyRoot)) {
      const stamps = readdirSync(historyRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();

      for (const oldStamp of stamps) {
        const source = join(historyRoot, oldStamp, "app.json");
        if (!existsSync(source)) continue;

        const page = JSON.parse(readFileSync(source, "utf8")) as SlotPage;
        const oldMeta = readMetaFile(join(historyRoot, oldStamp, "snapshot.json"));
        const seq = entries.length;
        const at = `${seq}-${oldStamp}`;
        const dir = join(this.dir, "versions", at);
        mkdirSync(dir, { recursive: true });
        writeAtomic(join(dir, "app.json"), `${JSON.stringify(page, null, 2)}\n`);
        const meta = {
          seq,
          at,
          reason: oldMeta.reason ?? "imported",
          title: oldMeta.title ?? page.title,
          blocks: oldMeta.blocks ?? page.blocks.length,
          tables: oldMeta.tables ?? tablesOf(page)
        };
        writeAtomic(join(dir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
        entries.push(meta);
      }
    }

    const page = this.page();
    const seq = entries.length;
    const at = `${seq}-${stamp()}`;
    const dir = join(this.dir, "versions", at);
    mkdirSync(dir, { recursive: true });
    writeAtomic(join(dir, "app.json"), `${JSON.stringify(page, null, 2)}\n`);
    const meta = { seq, at, reason: "current", title: page.title, blocks: page.blocks.length, tables: tablesOf(page) };
    writeAtomic(join(dir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
    entries.push(meta);

    mkdirSync(join(this.dir, "versions"), { recursive: true });
    return { nextSeq: entries.length, cursor: entries.length - 1, entries };
  }

  #writeVersionState(state: VersionState): void {
    const copy: VersionState = {
      nextSeq: state.nextSeq,
      cursor: state.cursor,
      entries: state.entries.map((entry) => ({ ...entry }))
    };
    writeAtomic(join(this.stateDir, "versions.json"), `${JSON.stringify(copy, null, 2)}\n`);
  }

  #readVersionPage(entry: VersionEntry): SlotPage {
    const file = join(this.dir, "versions", entry.at, "app.json");
    if (!existsSync(file)) throw new InstanceError(`version file missing: ${entry.at}`);
    const parsed = validatePage(JSON.parse(readFileSync(file, "utf8")));
    if (!parsed.ok) {
      throw new InstanceError(`version is not a valid page: ${parsed.errors.join("; ")}`);
    }
    return parsed.page;
  }
}

function readMetaFile(file: string): Partial<VersionEntry> {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Partial<VersionEntry>;
  } catch {
    return {};
  }
}

function tablesOf(page: SlotPage): Record<string, string[]> {
  const tables: Record<string, string[]> = {};
  for (const table of tablesIn(page)) {
    tables[table] = fieldsForTable(page, table).map((field) => field.name);
  }
  return tables;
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
