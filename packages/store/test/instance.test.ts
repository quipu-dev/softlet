import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyPatch } from "@softlet/schema";
import { createInstance, listInstances, openInstance } from "../src/index.js";

const home = () => mkdtempSync(join(tmpdir(), "softlet-home-"));

const formPage = {
  blocks: [
    {
      type: "form" as const,
      title: "记一组",
      table: "pushups",
      submitLabel: "保存",
      fields: [{ name: "reps", label: "组数", kind: "number" as const }]
    }
  ]
};

describe("instance directory", () => {
  it("creates a folder per instance and lists it", () => {
    const root = home();
    const meta = createInstance(root, "俯卧撑");
    expect(meta.id).toMatch(/^[a-z0-9-]+$/);
    expect(listInstances(root).map((item) => item.id)).toEqual([meta.id]);
    expect(openInstance(root, meta.id).page().blocks).toEqual([]);
  });

  it("keeps every write as a version", () => {
    const root = home();
    const meta = createInstance(root, "pushups");
    const instance = openInstance(root, meta.id);
    const patched = applyPatch(instance.page(), formPage);
    if (!patched.ok) throw new Error("fixture must apply");

    instance.savePage(patched.page, "first growth");

    expect(instance.page().blocks).toHaveLength(1);
    const versions = instance.versions();
    expect(versions.entries.map((entry) => entry.reason)).toEqual(["create", "first growth"]);
    expect(versions.cursor).toBe(1);
  });
});
