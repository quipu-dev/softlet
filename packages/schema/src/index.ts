import { Validator, type Schema } from "@cfworker/json-schema";
import { pageSchema } from "./slot-schema.js";

export { pageSchema };

export const SLOT_SCHEMA_VERSION = 1;

export type FieldKind = "number" | "text" | "datetime" | "boolean";
export type Aggregate = "sum" | "count" | "avg";

export type FormField = { name: string; label: string; kind: FieldKind; required?: boolean };

export type FormBlock = {
  type: "form";
  title: string;
  table: string;
  submitLabel: string;
  fields: FormField[];
};

export type TableBlock = {
  type: "table";
  title: string;
  table: string;
  pageSize: number;
  columns: { name: string; label: string }[];
};

export type ChartBlock = {
  type: "chart";
  title: string;
  table: string;
  chartType: "bar" | "line";
  xField: string;
  yField: string;
  aggregate: Aggregate;
  rangeDays: number;
};

export type StatBlock = {
  type: "stat";
  title: string;
  table: string;
  aggregate: Aggregate;
  field: string;
  rangeDays: number;
};

export type Block = FormBlock | TableBlock | ChartBlock | StatBlock;

export type SlotPage = {
  version: typeof SLOT_SCHEMA_VERSION;
  title: string;
  blocks: Block[];
};

export type ValidationResult =
  | { ok: true; page: SlotPage }
  | { ok: false; errors: string[] };

const pageValidator = new Validator(pageSchema as unknown as Schema, "2020-12", false);

/** Schema body accepted by the `apply_page_patch` tool: a title and the blocks. */
export const applyPatchSchema = {
  type: "object",
  additionalProperties: false,
  required: ["blocks"],
  properties: {
    title: { type: "string", minLength: 1 },
    blocks: { ...pageSchema.properties.blocks, minItems: 1 }
  },
  $defs: pageSchema.$defs
};

const patchValidator = new Validator(applyPatchSchema as unknown as Schema, "2020-12", false);

export function validatePage(value: unknown): ValidationResult {
  const result = pageValidator.validate(value);
  if (!result.valid) {
    return {
      ok: false,
      errors: result.errors.slice(0, 5).map((error) => `${error.instanceLocation || "/"}: ${error.error}`)
    };
  }
  return { ok: true, page: value as SlotPage };
}

export function emptyPage(title: string): SlotPage {
  return { version: SLOT_SCHEMA_VERSION, title, blocks: [] };
}

export function tablesIn(page: SlotPage): string[] {
  return [...new Set(page.blocks.map((block) => block.table))];
}

/** Field shape the page expects for a table, derived from its form and columns. */
export function fieldsForTable(page: SlotPage, table: string): FormField[] {
  const fields = new Map<string, FormField>();

  for (const block of page.blocks) {
    if (block.type === "form" && block.table === table) {
      for (const field of block.fields) fields.set(field.name, field);
    }
    if (block.type === "table" && block.table === table) {
      for (const column of block.columns) {
        if (!fields.has(column.name)) {
          fields.set(column.name, { name: column.name, label: column.label, kind: "text" });
        }
      }
    }
  }

  return [...fields.values()];
}

export type PagePatch = { title?: string; blocks: Block[] };

export type PatchResult = { ok: true; page: SlotPage } | { ok: false; errors: string[] };

/** Full replacement, per the project rule: no JSON Patch. */
export function applyPatch(current: SlotPage, patch: unknown): PatchResult {
  const result = patchValidator.validate(patch);
  if (!result.valid) {
    return {
      ok: false,
      errors: result.errors.slice(0, 5).map((error) => `${error.instanceLocation || "/"}: ${error.error}`)
    };
  }

  const parsed = patch as PagePatch;
  const candidate = {
    version: SLOT_SCHEMA_VERSION,
    title: parsed.title ?? current.title,
    blocks: parsed.blocks
  };

  const check = validatePage(candidate);
  return check.ok ? { ok: true, page: check.page } : { ok: false, errors: check.errors };
}
