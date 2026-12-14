/**
 * ADR identity check.
 *
 * An ADR is named by a ULID; every reference is `ADR-` plus the last eight
 * characters of that ULID. Numbers were positions in a per-tree counter, so
 * the same decision had a different number in every tree and a ported file
 * cited whatever happened to sit at that number. A ULID names the decision
 * itself, so a reference keeps its meaning across trees; this check is what
 * makes "the reference resolves" true instead of hoped for.
 *
 *   pnpm adr:check            # the tree you are in
 *   pnpm adr:check <root>     # a sibling cell, before or after a port
 *
 * Errors exit 1; a duplicate title is a warning (the same subject decided
 * twice in one tree is a signal, not a broken reference).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ULID_FILE = /^[0-9A-HJKMNP-TV-Z]{26}\.md$/;
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const REF = /ADR-([0-9A-HJKMNP-TV-Z]{8})(?![0-9A-HJKMNP-TV-Z])/g;
const OLD_REF = /ADR-(\d{4})(?![0-9A-HJKMNP-TV-Z])/g;
const OLD_LINK = /\]\(\d{4}-[a-z0-9-]+\.md\)/g;
const ANY_REF = /ADR-([0-9A-Za-z]+)/g;

const root = process.argv[2] ?? process.cwd();
const errors: string[] = [];
const warnings: string[] = [];
const adrDir = join(root, "docs/adr");

function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "data") continue;
    if (entry.name === ".git" || entry.name === ".softlet" || entry.name === ".tmp" || entry.name === "tmp") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else out.push(path);
  }
}

function decodeTime(name: string): number {
  let value = 0;
  for (const char of name.slice(0, 10)) value = value * 32 + CROCKFORD.indexOf(char);
  return value;
}

const files: string[] = [];
walk(root, files);
const rel = (path: string): string => relative(root, path).split(sep).join("/");

const adrFiles = readdirSync(adrDir).filter((name) => name.endsWith(".md") && name !== "README.md");
const ulids = new Set<string>();
for (const name of adrFiles) {
  if (!ULID_FILE.test(name)) {
    errors.push(`docs/adr/${name}: file name is not a ULID (26 Crockford base32 chars)`);
    continue;
  }
  const id = name.slice(0, 26);
  ulids.add(id);
  const text = readFileSync(join(adrDir, name), "utf8");
  const status = text.match(/^- 状态：(.*)$/m)?.[1]?.trim() ?? "";
  const date = text.match(/^- 日期：(\d{4}-\d{2}-\d{2})$/m)?.[1] ?? "";
  const title = text.match(/^# (.+)$/m)?.[1]?.trim() ?? "";
  if (!title || /^ADR-\d{4}/.test(title)) errors.push(`docs/adr/${name}: missing or stale H1 title`);
  if (!/^(已接受|已废弃|已取代)/.test(status)) errors.push(`docs/adr/${name}: missing or unknown 状态`);
  if (!date) errors.push(`docs/adr/${name}: missing - 日期：`);
  else {
    const named = new Date(decodeTime(id)).toISOString().slice(0, 10);
    if (named !== date) errors.push(`docs/adr/${name}: name says ${named} but 日期 says ${date}`);
  }
}

const titles = new Map<string, string>();
for (const name of adrFiles) {
  const id = name.slice(0, 26);
  if (!ULID.test(id)) continue;
  const text = readFileSync(join(adrDir, name), "utf8");
  const title = (text.match(/^# (.+)$/m)?.[1] ?? "").trim();
  const key = title.replace(/[\s，。、“”‘’：；！？()（）\-—]/g, "");
  if (!key) continue;
  const seen = titles.get(key);
  if (seen) warnings.push(`docs/adr: duplicate title in ${seen} and ${name}: ${title}`);
  else titles.set(key, name);
}

let refCount = 0;
for (const path of files) {
  if (path === join(adrDir, "README.md")) continue;
  if (statSync(path).size > 2_000_000) continue;
  const buffer = readFileSync(path);
  if (buffer.includes(0)) continue;
  const text = buffer.toString("utf8");
  if (!text.includes("ADR-")) continue;
  const where = rel(path);
  text.split("\n").forEach((line, index) => {
    for (const match of line.matchAll(OLD_REF)) {
      errors.push(`${where}:${index + 1}: old-style reference ${match[0]} (use ADR-<eight chars>)`);
    }
    for (const match of line.matchAll(OLD_LINK)) {
      errors.push(`${where}:${index + 1}: link to a numbered ADR file; reference the token instead`);
    }
    for (const match of line.matchAll(ANY_REF)) {
      const token = match[1] ?? "";
      if (/^\d{4}$/.test(token)) continue;
      if (token.length === 8 && [...token].every((char) => CROCKFORD.includes(char))) continue;
      errors.push(`${where}:${index + 1}: malformed reference ${match[0]} (want ADR-<eight Crockford chars>)`);
    }
    for (const match of line.matchAll(REF)) {
      refCount += 1;
      const token = match[1] ?? "";
      const hits = [...ulids].filter((id) => id.endsWith(token));
      if (hits.length === 0) errors.push(`${where}:${index + 1}: ${match[0]} does not resolve in this tree`);
      if (hits.length > 1) errors.push(`${where}:${index + 1}: ${match[0]} is ambiguous (${hits.join(", ")})`);
    }
  });
}

for (const line of warnings) console.log(`warn  ${line}`);
for (const line of errors) console.log(`error ${line}`);
console.log(`adr-check: ${adrFiles.length} decisions, ${refCount} references, ${errors.length} errors, ${warnings.length} warnings`);
process.exit(errors.length === 0 ? 0 : 1);
