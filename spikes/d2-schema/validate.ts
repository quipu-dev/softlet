/**
 * Mechanical checker for the D2 samples.
 *
 * It grades what can be graded without a renderer: JSON validity, the
 * component whitelist, required wiring (endpoints), required fields, and the
 * semantic links between form / list / chart / total. Anything that needs a
 * real render or a database round trip is out of scope and reported as an
 * observation, not folded into the pass rate.
 *
 * Usage: pnpm tsx spikes/d2-schema/validate.ts [--json]
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Validator } from "@cfworker/json-schema";

const ROOT = new URL(".", import.meta.url).pathname;

const AMIS_ALLOWED = new Set([
  "page", "form", "input-number", "input-text", "input-datetime", "textarea",
  "button", "action", "table", "crud", "chart", "cards", "card", "wrapper",
  "tpl", "divider"
]);
const AMIS_INPUTS = new Set(["input-number", "input-text", "input-datetime", "textarea"]);
const WRITE_EP = "post:/api/instances/{id}/data/pushups";
const READ_EP = "get:/api/instances/{id}/data/pushups?page=1&perPage=20";

type Node = Record<string, unknown>;

type Row = {
  arm: "amis" | "slot";
  id: string;
  parsed: boolean;
  schema: boolean;
  usable: boolean;
  bytes: number;
  units: number;
  problems: string[];
  notes: string[];
};

// AMIS mixes component nodes with chart/table configuration objects that also
// carry a `type` key (`series[].type: "bar"`, `xAxis.type: "category"`, table
// column types). Only container keys are walked, so config blobs are opaque.
const AMIS_CONTAINERS = new Set([
  "body", "items", "actions", "toolbar", "headerToolbar", "footerToolbar",
  "header", "footer", "dialog", "drawer", "tabs"
]);

function walk(value: unknown, visit: (node: Node) => void): void {
  if (Array.isArray(value)) {
    for (const item of value) walk(item, visit);
    return;
  }
  if (value === null || typeof value !== "object") return;

  const node = value as Node;
  if (typeof node.type === "string") visit(node);

  for (const key of Object.keys(node)) {
    if (!AMIS_CONTAINERS.has(key)) continue;
    walk(node[key], visit);
  }
  // `tabs: [{title, body}]` reaches the body through the array walk above.
}

function collect(json: unknown, type: string): Node[] {
  const found: Node[] = [];
  walk(json, (node) => {
    if (node.type === type) found.push(node);
  });
  return found;
}

function allTypes(json: unknown): Set<string> {
  const types = new Set<string>();
  walk(json, (node) => types.add(node.type as string));
  return types;
}

function payloadText(node: Node): string {
  return JSON.stringify(node);
}

function checkAmis(json: unknown, raw: string): { problems: string[]; notes: string[]; units: number } {
  const problems: string[] = [];
  const notes: string[] = [];

  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    return { problems: ["root_not_object"], notes, units: 0 };
  }
  const root = json as Node;
  if (root.type !== "page") problems.push("root_not_page");
  if (!Array.isArray(root.body) || root.body.length === 0) problems.push("page_body_empty");

  const types = allTypes(json);
  for (const type of types) {
    if (!AMIS_ALLOWED.has(type)) problems.push(`outside_whitelist:${type}`);
  }

  const forms = collect(json, "form");
  const inputs = [...AMIS_INPUTS].flatMap((type) => collect(json, type));
  const lists = [...collect(json, "crud"), ...collect(json, "table")];
  const charts = collect(json, "chart");

  for (const form of forms) {
    if (typeof form.api !== "string") problems.push("form_without_api");
  }
  for (const input of inputs) {
    if (typeof input.name !== "string" || typeof input.label !== "string") {
      problems.push(`input_incomplete:${String(input.type)}`);
    }
  }
  for (const chart of charts) {
    if (typeof chart.api !== "string") problems.push("chart_without_api");
    const config = JSON.stringify(chart.config ?? {});
    if (!/xAxis|yAxis/.test(config)) problems.push("chart_config_not_simplified");
  }

  if (!forms.some((form) => form.api === WRITE_EP)) problems.push("no_form_posting_to_table");
  if (!lists.some((node) => payloadText(node).includes(READ_EP))) problems.push("no_list_reading_table");
  if (!charts.some((node) => payloadText(node).includes(READ_EP))) problems.push("no_chart_reading_table");

  const formNames = new Set(
    inputs.map((input) => input.name).filter((name): name is string => typeof name === "string")
  );
  for (const field of ["reps", "at", "note"]) {
    if (!formNames.has(field)) problems.push(`missing_field:${field}`);
  }

  const totalText = JSON.stringify(json);
  if (!/总|total/i.test(totalText)) problems.push("no_total_display");
  if (!/7\s*天|days|range|week|最近/i.test(totalText)) notes.push("range_expression_not_mechanical");

  const totalInsideCrud = lists.some((node) => payloadText(node).includes("${total}"));
  if (!totalInsideCrud && /\$\{total\}/.test(totalText)) {
    notes.push("uses ${total} outside a crud/list scope");
  }
  const chartCoversSevenDays = charts.some((chart) => /7\s*天|days=7|last7|rangeDays|week/i.test(payloadText(chart)));
  if (!chartCoversSevenDays) notes.push("7-day window not expressed in the chart config");

  // The host answers with {status, data:{items,total}}; a chart needs rows.
  // Nothing here is judged wrong in the abstract, only unmapped in the artifact.
  const chartMapsEnvelope = charts.some((chart) =>
    /dataPath|data\.items|dataset|"source"|\$\{items\}/.test(payloadText(chart))
  );
  if (!chartMapsEnvelope) notes.push("chart does not map the API envelope to rows");

  return { problems, notes, units: types.size === 0 ? 0 : countNodes(json) };
}

function countNodes(json: unknown): number {
  let count = 0;
  walk(json, () => {
    count += 1;
  });
  return count;
}

function loadSlotSchema(): object {
  return JSON.parse(readFileSync(join(ROOT, "..", "..", "packages", "schema", "slot.schema.json"), "utf8")) as object;
}

function checkSlot(json: unknown, schema: object): { problems: string[]; notes: string[]; units: number } {
  const problems: string[] = [];
  const notes: string[] = [];

  const validator = new Validator(schema, "2020-12", false);
  const result = validator.validate(json);
  if (!result.valid) {
    for (const error of result.errors.slice(0, 3)) {
      problems.push(`schema:${error.keyword}:${error.instanceLocation}`);
    }
  }

  const root = (json ?? {}) as Node;
  const blocks: Node[] = Array.isArray(root.blocks)
    ? (root.blocks as unknown[]).filter((block): block is Node => block !== null && typeof block === "object")
    : [];
  if (blocks.length === 0) problems.push("no_blocks");
  const byType = (type: string): Node[] => blocks.filter((block) => block.type === type);

  const tables = new Set(blocks.map((block) => block.table));
  if (tables.size > 1) problems.push("table_mismatch");

  const form = byType("form")[0];
  if (form === undefined) {
    problems.push("missing_form");
  } else {
    const fields = (form.fields ?? []) as Node[];
    const kinds = new Map(fields.map((field) => [field.name, field.kind]));
    if (kinds.get("reps") !== "number") problems.push("reps_not_number");
    if (kinds.get("at") !== "datetime") problems.push("at_not_datetime");
  }

  const chart = byType("chart")[0];
  if (chart === undefined) {
    problems.push("missing_chart");
  } else {
    if (chart.xField !== "at" || chart.yField !== "reps") problems.push("chart_axes_wrong");
    if (chart.aggregate !== "sum") problems.push("chart_aggregate_wrong");
    if (chart.rangeDays !== 7) problems.push("chart_range_not_7");
  }

  const stat = byType("stat")[0];
  if (stat === undefined) {
    problems.push("missing_stat");
  } else if (stat.aggregate !== "sum" || stat.field !== "reps") {
    problems.push("stat_aggregate_wrong");
  }

  return { problems, notes, units: blocks.length };
}

function evaluate(arm: "amis" | "slot", id: string, raw: string, schema: object): Row {
  let parsed = true;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    parsed = false;
    json = undefined;
  }

  if (!parsed) {
    return { arm, id, parsed, schema: false, usable: false, bytes: raw.length, units: 0, problems: ["parse_error"], notes: [] };
  }

  const check = arm === "amis" ? checkAmis(json, raw) : checkSlot(json, schema);
  const structural = check.problems.filter((problem) => !problem.startsWith("missing_field") && problem !== "no_total_display" && problem !== "no_form_posting_to_table" && problem !== "no_list_reading_table" && problem !== "no_chart_reading_table" && problem !== "no_form");
  const usable = check.problems.length === 0;

  return {
    arm,
    id,
    parsed,
    schema: structural.length === 0,
    usable,
    bytes: raw.length,
    units: check.units,
    problems: check.problems,
    notes: check.notes
  };
}

function main(): void {
  const schema = loadSlotSchema();
  const rows: Row[] = [];

  for (const arm of ["amis", "slot"] as const) {
    const dir = join(ROOT, "samples", arm);
    for (const file of readdirSync(dir).filter((name) => name.endsWith(".json")).sort()) {
      const raw = readFileSync(join(dir, file), "utf8");
      rows.push(evaluate(arm, file.replace(/\.json$/, ""), raw, schema));
    }
  }

  const summary = (["amis", "slot"] as const).map((arm) => {
    const group = rows.filter((row) => row.arm === arm);
    const mean = (pick: (row: Row) => number): number =>
      Math.round(group.reduce((sum, row) => sum + pick(row), 0) / Math.max(1, group.length));
    const noteCount = (fragment: string): number =>
      group.filter((row) => row.notes.some((note) => note.includes(fragment))).length;

    return {
      arm,
      n: group.length,
      parsed: group.filter((row) => row.parsed).length,
      schema: group.filter((row) => row.schema).length,
      usable: group.filter((row) => row.usable).length,
      meanBytes: mean((row) => row.bytes),
      meanUnits: mean((row) => row.units),
      notes: {
        totalOutsideCrud: noteCount("total} outside"),
        noEnvelopeMapping: noteCount("does not map the API envelope"),
        noSevenDayWindow: noteCount("7-day window")
      }
    };
  });

  const out = { summary, rows };
  writeFileSync(join(ROOT, "stats.json"), `${JSON.stringify(out, null, 2)}\n`);

  const asJson = process.argv.includes("--json");
  if (asJson) {
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  console.log("| arm | n | parsed | structural | usable | mean bytes | mean units |");
  console.log("|---|---:|---:|---:|---:|---:|---:|");
  for (const item of summary) {
    console.log(`| ${item.arm} | ${item.n} | ${item.parsed} | ${item.schema} | ${item.usable} | ${item.meanBytes} | ${item.meanUnits} |`);
  }
  console.log("");
  console.log("| arm | ${total} outside crud | no API->rows mapping | no 7-day window |");
  console.log("|---|---:|---:|---:|");
  for (const item of summary) {
    console.log(`| ${item.arm} | ${item.notes.totalOutsideCrud} | ${item.notes.noEnvelopeMapping} | ${item.notes.noSevenDayWindow} |`);
  }
  console.log("");
  for (const row of rows) {
    if (row.usable) continue;
    console.log(`- ${row.arm}/${row.id}: ${row.problems.join(", ")}${row.notes.length ? ` (${row.notes.join("; ")})` : ""}`);
  }
}

main();
