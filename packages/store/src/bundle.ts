import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validatePage, type FieldKind, type SlotPage } from "@softlet/schema";
import { createSession, SESSION_FORMAT_VERSION, type SessionRecord } from "@softlet/session";
import { describeTable, dumpRows, ensureTable, insertRow, openDatabase } from "./db.js";
import { createInstance, openInstance, type Instance, type InstanceMeta } from "./instance.js";

export const BUNDLE_FORMAT = "softlet.instance.v1";

export type InstanceBundle = {
  format: typeof BUNDLE_FORMAT;
  exportedAt: string;
  name: string;
  page: SlotPage;
  tables: {
    table: string;
    columns: { name: string; kind: string }[];
    rows: Record<string, unknown>[];
  }[];
  session: { id: string; createdAt: number; records: SessionRecord[] } | null;
};

const INTERNAL = new Set(["id", "created_at", "archived_at"]);

export function exportInstance(instance: Instance): InstanceBundle {
  const page = instance.page();
  const db = instance.db();

  const tables = instance.tables().map((summary) => {
    const rows = dumpRows(db, summary.table).map((row) => {
      const values: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(row)) {
        if (!INTERNAL.has(key)) values[key] = value;
      }
      return values;
    });
    return {
      table: summary.table,
      columns: summary.columns.map((column) => ({ name: column.name, kind: column.kind })),
      rows
    };
  });

  const sessionDir = join(instance.dir, "sessions");
  let session: InstanceBundle["session"] = null;
  try {
    const pointer = join(sessionDir, "current");
    const id = readFileSync(pointer, "utf8").trim();
    const file = join(sessionDir, id, "session.v1.jsonl");
    const lines = readFileSync(file, "utf8").split("\n").filter((line) => line.trim() !== "");
    const header = JSON.parse(lines[0] ?? "{}") as { id?: string; createdAt?: number };
    session = {
      id: id,
      createdAt: header.createdAt ?? Date.now(),
      records: lines.slice(1).map((line) => JSON.parse(line) as SessionRecord)
    };
  } catch {
    session = null;
  }

  return {
    format: BUNDLE_FORMAT,
    exportedAt: new Date().toISOString(),
    name: instance.name,
    page,
    tables,
    session
  };
}

export function importInstance(
  home: string,
  bundle: unknown,
  options: { name?: string } = {}
): InstanceMeta {
  const parsed = parseBundle(bundle);
  const meta = createInstance(home, options.name ?? parsed.name);
  const instance = openInstance(home, meta.id);

  try {
    const page = validatePage({ ...parsed.page, version: 1 });
    if (!page.ok) throw new Error(`invalid page: ${page.errors.join("; ")}`);
    writeFileSync(join(instance.dir, "app.json"), `${JSON.stringify(page.page, null, 2)}\n`);

    const db = openDatabase(join(instance.dir, "data.sqlite"));
    for (const table of parsed.tables) {
      ensureTable(
        db,
        table.table,
        table.columns.map((column) => ({ name: column.name, kind: column.kind as FieldKind }))
      );
      for (const row of table.rows) insertRow(db, table.table, row);
    }

    if (parsed.session !== null && parsed.session.records.length > 0) {
      const session = createSession(instance.dir, instance.id, { id: parsed.session.id });
      for (const record of parsed.session.records) {
        writeFileSync(
          session.path,
          `${JSON.stringify({ ...record, seq: record.seq })}\n`,
          { flag: "a" }
        );
      }
    }

    instance.touch();
    return instance.meta;
  } catch (error) {
    instance.toTrash();
    throw error;
  }
}

function parseBundle(bundle: unknown): InstanceBundle {
  const value = bundle as Partial<InstanceBundle> | undefined;
  if (value?.format !== BUNDLE_FORMAT) throw new Error(`unsupported bundle format: ${String(value?.format)}`);
  if (typeof value.name !== "string" || value.name.trim() === "") throw new Error("bundle has no name");
  if (value.page === undefined || !Array.isArray(value.tables)) throw new Error("bundle is incomplete");
  return {
    format: BUNDLE_FORMAT,
    exportedAt: value.exportedAt ?? new Date().toISOString(),
    name: value.name,
    page: value.page,
    tables: value.tables,
    session: value.session ?? null
  };
}

export { SESSION_FORMAT_VERSION };
