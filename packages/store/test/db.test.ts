import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  archiveRow,
  countRows,
  describeTable,
  ensureTable,
  insertRow,
  listRows,
  openDatabase,
  StorageError,
  tableExists,
  unarchiveRow,
  updateRow
} from "../src/index.js";

function freshDb() {
  return openDatabase(join(mkdtempSync(join(tmpdir(), "softlet-db-")), "data.sqlite"));
}

describe("sqlite adapter", () => {
  it("creates a table from column specs and inserts a row", () => {
    const db = freshDb();
    ensureTable(db, "pushups", [
      { name: "reps", kind: "number" },
      { name: "at", kind: "datetime" }
    ]);

    const row = insertRow(db, "pushups", { reps: 20, at: "2026-12-07T00:00:00.000Z" });
    expect(row.reps).toBe(20);
    expect(row.at).toBe("2026-12-07T00:00:00.000Z");
    expect(countRows(db, "pushups")).toBe(1);
  });

  it("adds missing columns and never drops data", () => {
    const db = freshDb();
    ensureTable(db, "pushups", [{ name: "reps", kind: "number" }]);
    insertRow(db, "pushups", { reps: 10 });

    ensureTable(db, "pushups", [
      { name: "reps", kind: "number" },
      { name: "note", kind: "text" }
    ]);

    const columns = describeTable(db, "pushups").map((column) => column.name);
    expect(columns).toEqual(["reps", "note"]);
    expect(countRows(db, "pushups")).toBe(1);
    expect(listRows(db, "pushups")[0]).toMatchObject({ reps: 10, note: null });
  });

  it("rejects identifiers that are not slot-safe", () => {
    const db = freshDb();
    expect(() => ensureTable(db, "pushups; drop table x", [])).toThrow(StorageError);
    expect(tableExists(db, "pushups")).toBe(false);
  });

  it("updates a row and hides archived rows from lists", () => {
    const db = freshDb();
    ensureTable(db, "pushups", [
      { name: "reps", kind: "number" },
      { name: "note", kind: "text" }
    ]);
    const row = insertRow(db, "pushups", { reps: 10, note: "first" });

    const updated = updateRow(db, "pushups", row.id, { reps: 12 });
    expect(updated).toMatchObject({ reps: 12, note: "first" });

    expect(archiveRow(db, "pushups", row.id)).toBe(true);
    expect(listRows(db, "pushups")).toHaveLength(0);
    expect(countRows(db, "pushups")).toBe(0);
    expect(listRows(db, "pushups", { includeArchived: true })).toHaveLength(1);
    expect(unarchiveRow(db, "pushups", row.id)).toBe(true);
    expect(listRows(db, "pushups")).toHaveLength(1);
  });

  it("refuses to update unknown columns", () => {
    const db = freshDb();
    ensureTable(db, "notes", [{ name: "text", kind: "text" }]);
    const row = insertRow(db, "notes", { text: "a" });
    expect(() => updateRow(db, "notes", row.id, { nope: 1 })).toThrow(StorageError);
  });

  it("coerces values by column kind", () => {
    const db = freshDb();
    ensureTable(db, "notes", [
      { name: "done", kind: "boolean" },
      { name: "count", kind: "number" }
    ]);

    const row = insertRow(db, "notes", { done: true, count: "3" });
    expect(row.done).toBe(1);
    expect(row.count).toBe(3);
  });
});
