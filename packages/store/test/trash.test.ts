import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createInstance, listTrash, openInstance, purgeTrash, restoreTrash } from "../src/index.js";

const home = () => mkdtempSync(join(tmpdir(), "softlet-trash-"));

describe("instance trash", () => {
  it("permanently deletes one entry and leaves the rest", () => {
    const root = home();
    const first = createInstance(root, "留着的");
    const second = createInstance(root, "删掉的");
    openInstance(root, first.id).toTrash();
    openInstance(root, second.id).toTrash();

    const entries = listTrash(root);
    expect(entries).toHaveLength(2);
    const doomed = entries.find((entry) => entry.meta.id === second.id);
    if (doomed === undefined) throw new Error("fixture");

    purgeTrash(root, doomed.name);

    expect(listTrash(root).map((entry) => entry.meta.id)).toEqual([first.id]);
    expect(existsSync(join(root, ".trash", doomed.name))).toBe(false);
    expect(() => restoreTrash(root, doomed.name)).toThrow(/not found/);
  });

  it("rejects names outside the trash directory and unknown entries", () => {
    const root = home();
    createInstance(root, "靶子");

    expect(() => purgeTrash(root, "../instances")).toThrow(/invalid trash entry/);
    expect(() => purgeTrash(root, "missing-entry")).toThrow(/not found/);
  });
});
