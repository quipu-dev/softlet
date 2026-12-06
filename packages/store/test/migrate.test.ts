import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createInstance, describeTable, migrateInstance, openInstance } from "../src/index.js";

const home = () => mkdtempSync(join(tmpdir(), "softlet-migrate-"));

describe("instance migration", () => {
  it("adds the archive column, sessions dir and format version, with a backup", () => {
    const root = home();
    const meta = createInstance(root, "old");
    const instance = openInstance(root, meta.id);
    instance.db().exec("CREATE TABLE legacy (id INTEGER PRIMARY KEY, created_at TEXT NOT NULL, note TEXT)");

    // Simulate a pre-M4 instance: no formatVersion, no sessions dir.
    const file = join(instance.dir, "instance.json");
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    delete raw.formatVersion;
    writeFileSync(file, JSON.stringify(raw, null, 2));

    const migrated = migrateInstance(openInstance(root, meta.id));
    expect(migrated.from).toBe(0);
    expect(migrated.to).toBe(1);
    expect(migrated.backup).toBeDefined();
    expect(existsSync(migrated.backup as string)).toBe(true);

    const again = migrateInstance(openInstance(root, meta.id));
    expect(again.changes).toEqual([]);

    const columns = describeTable(instance.db(), "legacy").map((column) => column.name);
    expect(columns).toContain("note");
    expect(
      (instance.db().prepare("PRAGMA table_info(legacy)").all() as { name: string }[]).map((c) => c.name)
    ).toContain("archived_at");

    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ formatVersion: 1 });
  });
});
