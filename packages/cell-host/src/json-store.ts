/**
 * Small JSON files with the two properties the local stores need: a missing
 * file is a first-class answer, and a write never leaves a half-written file.
 */
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export type JsonObjectRead =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; missing: boolean; error: string };

/** Read one JSON object. Arrays and scalars are not objects here. */
export function readJsonObject(file: string): JsonObjectRead {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, missing: true, error: "missing" };
    return { ok: false, missing: false, error: error instanceof Error ? error.message : String(error) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { ok: false, missing: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, missing: false, error: "expected a JSON object" };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

/** Write beside the target, then rename: readers see the old file or the new one. */
export function writeJsonAtomic(file: string, value: unknown, mode = 0o600): void {
  const temporary = join(dirname(file), `.${basename(file)}.tmp-${process.pid}-${Date.now().toString(36)}`);
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode });
    renameSync(temporary, file);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // The temporary file may not exist; the original error is the useful one.
    }
    throw error;
  }
}
