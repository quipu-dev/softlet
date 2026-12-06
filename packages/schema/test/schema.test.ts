import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  applyPatch,
  emptyPage,
  fieldsForTable,
  pageSchema,
  tablesIn,
  validatePage
} from "../src/index.js";

const schemaJson = JSON.parse(
  readFileSync(fileURLToPath(new URL("../slot.schema.json", import.meta.url)), "utf8")
) as unknown;

const validPage = {
  version: 1,
  title: "俯卧撑",
  blocks: [
    {
      type: "form",
      title: "记一组",
      table: "pushups",
      submitLabel: "保存",
      fields: [
        { name: "reps", label: "组数", kind: "number", required: true },
        { name: "at", label: "时间", kind: "datetime" }
      ]
    },
    {
      type: "table",
      title: "最近记录",
      table: "pushups",
      pageSize: 20,
      columns: [
        { name: "reps", label: "组数" },
        { name: "at", label: "时间" }
      ]
    }
  ]
};

describe("slot schema v1", () => {
  it("keeps the committed JSON copy identical to the TS constant", () => {
    expect(schemaJson).toEqual(pageSchema);
  });

  it("accepts a page and rejects unknown block types", () => {
    expect(validatePage(validPage)).toMatchObject({ ok: true });
    const broken = { ...validPage, blocks: [{ type: "carousel", title: "x" }] };
    expect(validatePage(broken).ok).toBe(false);
  });

  it("allows an empty page at rest", () => {
    expect(validatePage(emptyPage("新软件")).ok).toBe(true);
  });

  it("replaces the page and keeps the title when the patch omits it", () => {
    const current = emptyPage("旧标题");
    const result = applyPatch(current, { blocks: validPage.blocks });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.page.title).toBe("旧标题");
      expect(result.page.version).toBe(1);
    }
  });

  it("refuses a patch that would empty the page", () => {
    const result = applyPatch(emptyPage("x"), { blocks: [] });
    expect(result.ok).toBe(false);
  });

  it("derives tables and fields from the page", () => {
    const result = validatePage(validPage);
    if (!result.ok) throw new Error("fixture must be valid");
    expect(tablesIn(result.page)).toEqual(["pushups"]);
    expect(fieldsForTable(result.page, "pushups").map((field) => field.name)).toEqual(["reps", "at"]);
  });
});
