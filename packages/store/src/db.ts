import { DatabaseSync } from "node:sqlite";
import type { FieldKind } from "@softlet/schema";

/**
 * Thin wrapper over Node's built-in SQLite.
 *
 * Two rules keep it safe: table and column names must match the slot schema's
 * identifier pattern before they are interpolated (they cannot be bound), and
 * every value goes through a prepared statement.
 */
const IDENTIFIER = /^[a-z][a-z0-9_]{0,31}$/;

export class StorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorageError";
  }
}

export type ColumnSpec = { name: string; kind: FieldKind };
export type ColumnInfo = { name: string; kind: FieldKind; notNull: boolean };
export type Row = Record<string, unknown> & { id: number };

const AFFINITY: Record<FieldKind, string> = {
  number: "REAL",
  text: "TEXT",
  datetime: "TEXT",
  boolean: "INTEGER"
};

function assertIdentifier(value: string, what: string): void {
  if (!IDENTIFIER.test(value)) {
    throw new StorageError(`invalid ${what}: ${JSON.stringify(value)}`);
  }
}

export function openDatabase(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

export function tableExists(db: DatabaseSync, table: string): boolean {
  assertIdentifier(table, "table name");
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table);
  return row !== undefined;
}

export function describeTable(db: DatabaseSync, table: string): ColumnInfo[] {
  assertIdentifier(table, "table name");
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as {
    name: string;
    type: string;
    notnull: number;
  }[];

  return rows
    .filter((row) => row.name !== "id" && row.name !== "created_at")
    .map((row) => ({ name: row.name, kind: kindOf(row.type), notNull: row.notnull === 1 }));
}

function kindOf(sqlType: string): FieldKind {
  const type = sqlType.toUpperCase();
  if (type.includes("INT") || type.includes("BOOL")) return "boolean";
  if (type.includes("REAL") || type.includes("NUM") || type.includes("DEC")) return "number";
  return "text";
}

/** Create the table if missing and add any missing columns. Never drops or alters. */
export function ensureTable(db: DatabaseSync, table: string, columns: ColumnSpec[]): ColumnInfo[] {
  assertIdentifier(table, "table name");

  if (!tableExists(db, table)) {
    const defs = columns.map((column) => {
      assertIdentifier(column.name, "column name");
      return `${column.name} ${AFFINITY[column.kind] ?? "TEXT"}`;
    });
    defs.push("id INTEGER PRIMARY KEY AUTOINCREMENT", "created_at TEXT NOT NULL");
    db.exec(`CREATE TABLE ${table} (${defs.join(", ")})`);
    return describeTable(db, table);
  }

  const existing = new Set(describeTable(db, table).map((column) => column.name));
  for (const column of columns) {
    assertIdentifier(column.name, "column name");
    if (existing.has(column.name)) continue;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column.name} ${AFFINITY[column.kind] ?? "TEXT"}`);
  }

  return describeTable(db, table);
}

export function insertRow(db: DatabaseSync, table: string, values: Record<string, unknown>): Row {
  assertIdentifier(table, "table name");
  const columns = describeTable(db, table);
  const allowed = new Map(columns.map((column) => [column.name, column.kind]));

  const names: string[] = [];
  const placeholders: string[] = [];
  const args: unknown[] = [];

  for (const [name, raw] of Object.entries(values)) {
    const kind = allowed.get(name);
    if (kind === undefined) continue;
    names.push(name);
    placeholders.push("?");
    args.push(coerce(raw, kind));
  }

  names.push("created_at");
  placeholders.push("?");
  args.push(new Date().toISOString());

  const statement = db.prepare(
    `INSERT INTO ${table} (${names.join(", ")}) VALUES (${placeholders.join(", ")})`
  );
  const info = statement.run(...(args as never[]));
  const inserted = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(info.lastInsertRowid) as Row;
  return inserted;
}

function coerce(value: unknown, kind: FieldKind): unknown {
  if (value === null || value === undefined) return null;
  switch (kind) {
    case "number": {
      const number = typeof value === "number" ? value : Number(value);
      return Number.isFinite(number) ? number : null;
    }
    case "boolean":
      return value === true || value === "true" || value === 1 ? 1 : 0;
    case "datetime":
      return typeof value === "string" ? value : new Date(String(value)).toISOString();
    default:
      return typeof value === "string" ? value : JSON.stringify(value);
  }
}

export type ListOptions = { limit?: number; offset?: number };

export function listRows(db: DatabaseSync, table: string, options: ListOptions = {}): Row[] {
  assertIdentifier(table, "table name");
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 200);
  const offset = Math.max(options.offset ?? 0, 0);

  return db
    .prepare(`SELECT * FROM ${table} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(limit, offset) as Row[];
}

export function countRows(db: DatabaseSync, table: string): number {
  assertIdentifier(table, "table name");
  const row = db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get() as { total: number };
  return Number(row.total);
}
