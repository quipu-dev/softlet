import { cpSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensureArchiveColumn, tableNames } from "./db.js";
import {
  INSTANCE_FORMAT_VERSION,
  listInstances,
  openInstance,
  writeAtomic,
  type Instance
} from "./instance.js";

export type MigrationResult = {
  id: string;
  from: number;
  to: number;
  changes: string[];
  backup?: string;
};

/**
 * Brings an instance directory up to the current format. Idempotent: running it
 * twice changes nothing the second time.
 *
 * A backup is taken before the first migration of an instance, because this is
 * the one operation that can touch every table and rewrite history.
 */
export function migrateInstance(instance: Instance, options: { backup?: boolean } = {}): MigrationResult {
  const from = instance.meta.formatVersion;
  const changes: string[] = [];

  if (from >= INSTANCE_FORMAT_VERSION) {
    return { id: instance.id, from, to: from, changes };
  }

  let backup: string | undefined;
  if (options.backup !== false) {
    const target = join(instance.home, ".backups", `${instance.id}-${Date.now().toString(36)}`);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(instance.dir, target, { recursive: true });
    backup = target;
    changes.push("backup");
  }

  for (const sub of ["state", "history", "sessions", "versions"]) {
    mkdirSync(join(instance.dir, sub), { recursive: true });
    changes.push(`ensure ${sub}/`);
  }

  const db = instance.db();
  for (const table of tableNames(db)) {
    ensureArchiveColumn(db, table);
    changes.push(`archive column on ${table}`);
  }

  instance.ensureTables();
  changes.push("ensure page tables");

  // v1 -> v2: turn the legacy pre-write snapshots into a linear version list.
  // `versions()` builds from history/ exactly once and is a no-op afterwards.
  const versions = instance.versions();
  changes.push(`versions (${versions.entries.length})`);

  const meta = {
    ...instance.meta,
    formatVersion: INSTANCE_FORMAT_VERSION,
    updatedAt: new Date().toISOString()
  };
  Object.assign(instance.meta, meta);
  writeAtomic(join(instance.dir, "instance.json"), `${JSON.stringify(meta, null, 2)}\n`);
  changes.push(`formatVersion=${INSTANCE_FORMAT_VERSION}`);

  return {
    id: instance.id,
    from,
    to: INSTANCE_FORMAT_VERSION,
    changes,
    ...(backup === undefined ? {} : { backup })
  };
}

export function migrateAll(home: string): MigrationResult[] {
  return listInstances(home).map((meta) => migrateInstance(openInstance(home, meta.id)));
}
