/** Core identity: the hash a cell records at birth and reports at boot. */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export type CoreStatus = "ok" | "mismatch" | "unrecorded";

/** Sorted, path-and-content digest of `core/` plus the manifest (minus its own hash). */
export function computeCoreHash(cellRoot: string): string {
  const manifest = JSON.parse(readFileSync(join(cellRoot, "agent.json"), "utf8")) as Record<string, unknown>;
  const core = manifest.core;
  if (core !== null && typeof core === "object" && !Array.isArray(core)) {
    delete (core as Record<string, unknown>).hash;
  }

  const hash = createHash("sha256");
  for (const file of walkFiles(join(cellRoot, "core"))) {
    hash.update("file\0");
    hash.update(file.rel);
    hash.update("\0");
    const stat = lstatSync(file.abs);
    hash.update(stat.isSymbolicLink() ? `link:${readlinkSync(file.abs)}` : readFileSync(file.abs));
    hash.update("\0");
  }
  hash.update("manifest\0");
  hash.update(stableStringify(manifest));
  return `sha256:${hash.digest("hex")}`;
}

export function verifyCore(cellRoot: string): CoreStatus {
  const statePath = join(resolve(cellRoot), ".softlet", "state.json");
  if (!existsSync(statePath)) return "unrecorded";
  const state = JSON.parse(readFileSync(statePath, "utf8")) as { coreHash?: string };
  const recorded = state.coreHash;
  if (typeof recorded !== "string" || recorded === "") return "unrecorded";
  const manifest = JSON.parse(readFileSync(join(resolve(cellRoot), "agent.json"), "utf8")) as { core?: { hash?: string } };
  return computeCoreHash(cellRoot) === recorded && manifest.core?.hash === recorded ? "ok" : "mismatch";
}

/** Write the identity hash into the manifest and `.softlet/state.json`. */
export function saveCoreHash(cellRoot: string): string {
  const root = resolve(cellRoot);
  const hash = computeCoreHash(root);
  const manifestPath = join(root, "agent.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
  const core = (manifest.core ?? {}) as Record<string, unknown>;
  core.hash = hash;
  manifest.core = core;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  mkdirSync(join(root, ".softlet"), { recursive: true });
  writeFileSync(
    join(root, ".softlet", "state.json"),
    `${JSON.stringify({ version: 1, coreHash: hash, createdAt: new Date().toISOString() }, null, 2)}\n`
  );
  return hash;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object)
    .filter((key) => object[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(object[key])}`)
    .join(",")}}`;
}

function walkFiles(root: string, prefix = ""): Array<{ rel: string; abs: string }> {
  if (!existsSync(root)) return [];
  const out: Array<{ rel: string; abs: string }> = [];
  for (const name of readdirSync(root).sort()) {
    const abs = join(root, name);
    const rel = prefix === "" ? name : `${prefix}/${name}`;
    const stat = lstatSync(abs);
    if (stat.isDirectory()) out.push(...walkFiles(abs, rel));
    else out.push({ rel, abs });
  }
  return out;
}
