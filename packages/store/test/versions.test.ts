import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyPatch } from "@softlet/schema";
import { createInstance, openInstance } from "../src/index.js";

const home = () => mkdtempSync(join(tmpdir(), "softlet-versions-"));

const form = (field: string) => ({
  blocks: [
    {
      type: "form" as const,
      title: "记一条",
      table: "pushups",
      submitLabel: "保存",
      fields: [{ name: field, label: field, kind: "number" as const }]
    }
  ]
});

function grow(instance: ReturnType<typeof openInstance>, field: string, reason: string) {
  const patched = applyPatch(instance.page(), form(field));
  if (!patched.ok) throw new Error("fixture");
  instance.savePage(patched.page, reason);
}

describe("page versions", () => {
  it("starts with one version and appends on every write", () => {
    const root = home();
    const meta = createInstance(root, "pushups");
    const instance = openInstance(root, meta.id);
    expect(instance.versions()).toMatchObject({ cursor: 0, entries: [{ reason: "create" }] });
  });

  it("undoes and redoes by moving the cursor", () => {
    const root = home();
    const meta = createInstance(root, "pushups");
    const instance = openInstance(root, meta.id);

    grow(instance, "reps", "first");
    grow(instance, "sets", "second");
    expect(instance.versions().cursor).toBe(2);

    const undone = instance.undo();
    expect((undone.blocks[0] as { fields: { name: string }[] }).fields[0]?.name).toBe("reps");
    expect(instance.versions().cursor).toBe(1);

    const redone = instance.redo();
    expect((redone.blocks[0] as { fields: { name: string }[] }).fields[0]?.name).toBe("sets");
    expect(instance.versions().cursor).toBe(2);
  });

  it("discards the redo tail when a new write happens after undo", () => {
    const root = home();
    const meta = createInstance(root, "pushups");
    const instance = openInstance(root, meta.id);

    grow(instance, "reps", "first");
    grow(instance, "sets", "second");
    instance.undo();

    grow(instance, "note", "third");
    const versions = instance.versions();
    expect(versions.entries.map((entry) => entry.reason)).toEqual(["create", "first", "third"]);
    expect(versions.cursor).toBe(2);
    expect(() => instance.redo()).toThrow(/no later version/);
  });

  it("checkout replays an exact version and rejects unknown ones", () => {
    const root = home();
    const meta = createInstance(root, "pushups");
    const instance = openInstance(root, meta.id);

    grow(instance, "reps", "first");
    grow(instance, "sets", "second");

    const page = instance.checkout(1);
    expect((page.blocks[0] as { fields: { name: string }[] }).fields[0]?.name).toBe("reps");
    expect(instance.page()).toMatchObject({ title: page.title });
    expect(() => instance.checkout(99)).toThrow(/version not found/);
  });

  it("imports legacy pre-write snapshots as versions", () => {
    const root = home();
    const meta = createInstance(root, "old");
    const instance = openInstance(root, meta.id);

    // Simulate a format-1 instance: history/ snapshots, no versions.json.
    const legacyPage = {
      version: 1,
      title: "旧页面",
      blocks: [
        {
          type: "form",
          title: "旧表单",
          table: "pushups",
          submitLabel: "存",
          fields: [{ name: "reps", label: "组数", kind: "number" }]
        }
      ]
    };
    // Drop the version state created with the instance: this is what a
    // format-1 directory looks like on disk.
    rmSync(join(instance.dir, "state", "versions.json"), { force: true });
    rmSync(join(instance.dir, "versions"), { recursive: true, force: true });

    const stamp = "2026-12-07T00-00-00-000Z";
    mkdirSync(join(instance.dir, "history", stamp), { recursive: true });
    writeFileSync(join(instance.dir, "history", stamp, "app.json"), JSON.stringify(legacyPage));
    writeFileSync(
      join(instance.dir, "history", stamp, "snapshot.json"),
      JSON.stringify({ at: stamp, reason: "apply_page_patch", title: "旧页面", blocks: 1, tables: { pushups: ["reps"] } })
    );

    const migrated = openInstance(root, meta.id).versions();
    expect(migrated.entries[0]).toMatchObject({ reason: "apply_page_patch", title: "旧页面" });
    expect(migrated.entries.at(-1)?.reason).toBe("current");
    expect(migrated.cursor).toBe(migrated.entries.length - 1);
  });
});
