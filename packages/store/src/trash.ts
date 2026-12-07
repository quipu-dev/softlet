import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { instanceDir, type InstanceMeta } from "./instance.js";

export type TrashEntry = {
  /** Directory name inside .trash (id plus a timestamp suffix). */
  name: string;
  meta: InstanceMeta;
};

function readTrashMeta(dir: string): InstanceMeta | undefined {
  const file = join(dir, "instance.json");
  if (!existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<InstanceMeta>;
    if (typeof raw.id !== "string" || typeof raw.name !== "string") return undefined;
    return {
      id: raw.id,
      name: raw.name,
      createdAt: raw.createdAt ?? new Date(0).toISOString(),
      updatedAt: raw.updatedAt ?? raw.createdAt ?? new Date(0).toISOString(),
      schemaVersion: 1,
      formatVersion: typeof raw.formatVersion === "number" ? raw.formatVersion : 0
    };
  } catch {
    return undefined;
  }
}

export function listTrash(home: string): TrashEntry[] {
  const root = join(home, ".trash");
  if (!existsSync(root)) return [];

  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const dir = join(root, entry.name);
      const meta = readTrashMeta(dir);
      return meta === undefined ? undefined : { name: entry.name, meta };
    })
    .filter((entry): entry is TrashEntry => entry !== undefined)
    .sort((left, right) => right.meta.updatedAt.localeCompare(left.meta.updatedAt));
}

/** Moves a trashed instance back. Fails when its original id is taken again. */
export function restoreTrash(home: string, name: string): InstanceMeta {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error(`invalid trash entry: ${name}`);

  const source = join(home, ".trash", name);
  if (!existsSync(source)) throw new Error(`trash entry not found: ${name}`);

  const meta = readTrashMeta(source);
  if (meta === undefined) throw new Error(`trash entry has no instance.json: ${name}`);

  const target = instanceDir(home, meta.id);
  if (existsSync(target)) throw new Error(`instance already exists: ${meta.id}`);

  mkdirSync(join(home, "instances"), { recursive: true });
  renameSync(source, target);
  return meta;
}

/** Permanently removes one trash entry. Its directory is deleted, not moved. */
export function purgeTrash(home: string, name: string): void {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error(`invalid trash entry: ${name}`);
  const source = join(home, ".trash", name);
  if (!existsSync(source)) throw new Error(`trash entry not found: ${name}`);

  // A trash entry is always a directory. Refuse anything else so a stray link
  // cannot turn this into a delete outside .trash.
  if (!lstatSync(source).isDirectory()) throw new Error(`trash entry is not a directory: ${name}`);

  rmSync(source, { recursive: true, force: false });
}
