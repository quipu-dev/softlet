/**
 * Compares the one-shot AMIS samples with their single repair attempt.
 *
 * Repair is where AMIS stops being free: chart row-mapping and the `${total}`
 * scope need components/adaptors that the whitelist did not allow, so a repair
 * is also a decision to widen the surface.
 *
 * Usage: pnpm tsx spikes/d2-schema/repair-check.ts
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL(".", import.meta.url).pathname;
const ALLOWED = new Set([
  "page", "form", "input-number", "input-text", "input-datetime", "textarea",
  "button", "action", "table", "crud", "chart", "cards", "card", "wrapper",
  "tpl", "divider"
]);
const CONTAINERS = new Set([
  "body", "items", "actions", "toolbar", "headerToolbar", "footerToolbar",
  "header", "footer", "dialog", "drawer", "tabs"
]);

function componentTypes(value: unknown, found: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) componentTypes(item, found);
    return found;
  }
  if (value === null || typeof value !== "object") return found;

  const node = value as Record<string, unknown>;
  if (typeof node.type === "string") found.push(node.type);
  for (const key of Object.keys(node)) {
    if (CONTAINERS.has(key)) componentTypes(node[key], found);
  }
  return found;
}

type Row = {
  id: string;
  parsed: boolean;
  outsideWhitelist: string[];
  mapsRows: boolean;
  totalScoped: boolean;
  bytesBefore: number;
  bytesAfter: number;
  deltaPct: number;
};

const rows: Row[] = [];

for (const file of readdirSync(join(ROOT, "samples", "amis")).filter((name) => name.endsWith(".json")).sort()) {
  const id = file.replace(/\.json$/, "");
  const before = readFileSync(join(ROOT, "samples", "amis", file), "utf8");
  const repairPath = join(ROOT, "samples", "repair", `amis-${id}.json`);
  if (!existsSync(repairPath)) {
    rows.push({
      id, parsed: false, outsideWhitelist: [], mapsRows: false, totalScoped: false,
      bytesBefore: before.length, bytesAfter: 0, deltaPct: 0
    });
    continue;
  }

  const after = readFileSync(repairPath, "utf8");
  let parsed = true;
  let json: unknown;
  try {
    json = JSON.parse(after);
  } catch {
    parsed = false;
  }

  const text = JSON.stringify(json ?? {});
  const types = parsed ? componentTypes(json) : [];
  const outside = [...new Set(types.filter((type) => !ALLOWED.has(type)))];
  const mapsRows = /adaptor|dataPath|data\.items|"source"|dataset/i.test(text);
  const totalScoped = /service/i.test(text) || /crud[\s\S]*\$\{total\}/.test(text);

  rows.push({
    id,
    parsed,
    outsideWhitelist: outside,
    mapsRows,
    totalScoped,
    bytesBefore: before.length,
    bytesAfter: after.length,
    deltaPct: Math.round(((after.length - before.length) / before.length) * 100)
  });
}

console.log("| sample | parsed | new outside-whitelist | rows mapped | total scoped | bytes before -> after | delta |");
console.log("|---|---:|---|---:|---:|---|---:|");
for (const row of rows) {
  const outside = row.outsideWhitelist.length > 0 ? row.outsideWhitelist.join(", ") : "-";
  console.log(
    `| ${row.id} | ${row.parsed ? "yes" : "no"} | ${outside} | ${row.mapsRows ? "yes" : "no"} | ${row.totalScoped ? "yes" : "no"} | ${row.bytesBefore} -> ${row.bytesAfter} | ${row.deltaPct >= 0 ? "+" : ""}${row.deltaPct}% |`
  );
}

const done = rows.filter((row) => row.bytesAfter > 0);
const mean = (pick: (row: Row) => number): number =>
  Math.round(done.reduce((sum, row) => sum + pick(row), 0) / Math.max(1, done.length));

console.log("");
console.log(`repairs: ${done.length}/${rows.length}`);
console.log(`rows mapped after repair: ${done.filter((row) => row.mapsRows).length}/${done.length}`);
console.log(`total scoped after repair: ${done.filter((row) => row.totalScoped).length}/${done.length}`);
console.log(`still clean against the whitelist: ${done.filter((row) => row.outsideWhitelist.length === 0).length}/${done.length}`);
console.log(`mean size change: ${mean((row) => row.deltaPct)}%`);
