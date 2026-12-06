import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyPatch } from "@softlet/schema";
import { createInstance, openInstance } from "../src/index.js";

const home = () => mkdtempSync(join(tmpdir(), "softlet-history-"));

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

describe("page history", () => {
  it("snapshots the page shape before each write", () => {
    const root = home();
    const meta = createInstance(root, "pushups");
    const instance = openInstance(root, meta.id);

    const first = applyPatch(instance.page(), form("reps"));
    if (!first.ok) throw new Error("fixture");
    instance.savePage(first.page, "first");

    const second = applyPatch(instance.page(), form("sets"));
    if (!second.ok) throw new Error("fixture");
    instance.savePage(second.page, "second");

    const history = instance.history();
    expect(history).toHaveLength(2);
    // A snapshot records the page as it was BEFORE the write it is named after.
    expect(history[0]?.reason).toBe("second");
    expect(history[0]?.tables.pushups).toEqual(["reps"]);
    expect(history[1]?.reason).toBe("first");
    expect(history[1]?.blocks).toBe(0);
  });

  it("restores a snapshot as a new revision", () => {
    const root = home();
    const meta = createInstance(root, "pushups");
    const instance = openInstance(root, meta.id);

    const first = applyPatch(instance.page(), form("reps"));
    if (!first.ok) throw new Error("fixture");
    instance.savePage(first.page, "first");

    const second = applyPatch(instance.page(), form("sets"));
    if (!second.ok) throw new Error("fixture");
    instance.savePage(second.page, "second");

    const target = instance.history().find((entry) => entry.reason === "second");
    if (target === undefined) throw new Error("no first snapshot");

    const restored = instance.restore(target.at);
    expect((restored.blocks[0] as { fields: { name: string }[] }).fields[0]?.name).toBe("reps");

    // The restore itself is recorded, so it can be undone.
    expect(instance.history()[0]?.reason).toBe(`restore ${target.at}`);
  });

  it("refuses snapshot ids that are not plain timestamps", () => {
    const root = home();
    const meta = createInstance(root, "pushups");
    const instance = openInstance(root, meta.id);
    expect(() => instance.restore("../../etc/passwd")).toThrow(/invalid snapshot id/);
  });
});
