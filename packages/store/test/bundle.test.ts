import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { currentSession } from "@softlet/session";
import { applyPatch } from "@softlet/schema";
import {
  createInstance,
  ensureTable,
  exportInstance,
  importInstance,
  insertRow,
  listRows,
  openInstance
} from "../src/index.js";

const home = () => mkdtempSync(join(tmpdir(), "softlet-bundle-"));

describe("instance bundle", () => {
  it("round-trips page, rows and session records", () => {
    const source = home();
    const meta = createInstance(source, "俯卧撑");
    const instance = openInstance(source, meta.id);

    const patched = applyPatch(instance.page(), {
      title: "俯卧撑打卡",
      blocks: [
        {
          type: "form",
          title: "记一条",
          table: "pushups",
          submitLabel: "保存",
          fields: [{ name: "reps", label: "组数", kind: "number" }]
        }
      ]
    });
    if (!patched.ok) throw new Error("fixture");
    instance.savePage(patched.page, "seed");

    ensureTable(instance.db(), "pushups", [{ name: "reps", kind: "number" }]);
    insertRow(instance.db(), "pushups", { reps: 42 });
    currentSession(instance.dir, instance.id).append("turn/user", { text: "记一组" });

    const bundle = exportInstance(instance);
    expect(bundle.page.title).toBe("俯卧撑打卡");
    expect(bundle.tables[0]?.rows).toEqual([{ reps: 42 }]);
    expect(bundle.session?.records).toHaveLength(1);

    const target = home();
    const imported = importInstance(target, JSON.parse(JSON.stringify(bundle)), { name: "导入的软件" });
    const copy = openInstance(target, imported.id);

    expect(copy.page().title).toBe("俯卧撑打卡");
    expect(listRows(copy.db(), "pushups")[0]).toMatchObject({ reps: 42 });
    const sessionRecords = currentSession(copy.dir, copy.id).records();
    expect(sessionRecords[0]).toMatchObject({ type: "turn/user", data: { text: "记一组" } });
  });

  it("rejects a bundle from another format", () => {
    expect(() => importInstance(home(), { format: "other" })).toThrow(/unsupported bundle format/);
  });
});
