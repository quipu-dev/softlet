/**
 * Local configuration: the port this machine runs the cell on, and the model
 * profile its operator picked.
 *
 * It sits beside `agent.json` but is not part of the software: the file is
 * gitignored, so saving settings never dirties the working tree and copying a
 * cell (the git view) does not carry someone else's port or model choice.
 * `agent.json` keeps identity and the entry contract, which are tracked.
 */
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DEFAULT_MODEL_PROFILE, parseModelProfile, type ModelProfile } from "@softlet/planner";

export type CellConfig = {
  /** Preferred port; absent means "let the OS pick one, then pin it". */
  port?: number;
  model?: Partial<ModelProfile>;
};

const FILE_NAME = "config.json";

export function configPath(cellRoot: string): string {
  return join(cellRoot, FILE_NAME);
}

/**
 * Read the local config. A missing file is normal (defaults); a corrupt one is
 * reported and ignored rather than failing the boot.
 */
export function readConfig(file: string): CellConfig {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    console.warn(`[cell] ${basename(file)}: ${error instanceof Error ? error.message : String(error)}; using defaults`);
    return {};
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    console.warn(`[cell] ${basename(file)}: expected an object; using defaults`);
    return {};
  }
  const record = parsed as Record<string, unknown>;
  const port = record.port;
  const model = record.model;
  return {
    ...(typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535 ? { port } : {}),
    ...(model !== null && typeof model === "object" && !Array.isArray(model) ? { model: model as Partial<ModelProfile> } : {})
  };
}

/** Merge the local profile over the defaults, then validate it. */
export function resolveProfile(config: CellConfig, source = FILE_NAME): ModelProfile {
  const parsed = parseModelProfile({ ...DEFAULT_MODEL_PROFILE, ...(config.model ?? {}) });
  if (parsed.ok) return parsed.profile;
  console.warn(`[cell] invalid model profile in ${source}: ${parsed.errors.join("; ")}`);
  return DEFAULT_MODEL_PROFILE;
}

/** Pin the port the cell should come back on; the next start honours it. */
export function writeConfigPort(file: string, port: number): void {
  patchConfig(file, (config) => ({ ...config, port }));
}

/** Write the profile back. Other fields are read first so an edit is not reverted. */
export function writeConfigModel(file: string, profile: ModelProfile): void {
  patchConfig(file, (config) => ({ ...config, model: profile }));
}

/** Read → patch → write beside the original → rename. The single write path. */
function patchConfig(file: string, patch: (config: CellConfig) => CellConfig): void {
  const config = readConfig(file);
  const temporary = join(dirname(file), `.${basename(file)}.tmp-${process.pid}-${Date.now().toString(36)}`);
  try {
    writeFileSync(temporary, `${JSON.stringify(patch(config), null, 2)}\n`);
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
