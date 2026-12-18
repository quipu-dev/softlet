/**
 * Local configuration: the port this machine runs the cell on, and the model
 * profile its operator pinned to this cell.
 *
 * It sits beside `agent.json` but is not part of the software: the file is
 * gitignored, so saving settings never dirties the working tree and copying a
 * cell (the git view) does not carry someone else's port or model choice.
 * `agent.json` keeps identity and the entry contract, which are tracked.
 *
 * A missing `model` is not "use the code default": it means "follow this
 * machine's `~/.config/softlet/settings.json`". A present `model` is a complete
 * pin and wins. A present but incomplete pin is an error, never a merge.
 */
import { basename, join } from "node:path";
import { DEFAULT_MODEL_PROFILE, parseModelProfile, type ModelProfile } from "@softlet/planner";
import { readJsonObject, writeJsonAtomic } from "./json-store.js";
import type { MachineDefault } from "./machine.js";

/** Failed observations after which a turn stops; `"off"` disables the stop. */
export type MaxFailuresSetting = number | "off";

/** The cap a cell runs with until its config or the settings page changes it. */
export const DEFAULT_MAX_FAILURES = 4;

export type CellConfig = {
  /** Preferred port; absent means "let the OS pick one, then pin it". */
  port?: number;
  /** A complete pin; absent means "follow the machine default". */
  model?: Partial<ModelProfile>;
  /** Failure cap override; absent means `DEFAULT_MAX_FAILURES`. */
  maxFailures?: MaxFailuresSetting;
};

export type ProfileSource = "cell" | "machine" | "code";

export type ProfileResolution = {
  profile: ModelProfile;
  source: ProfileSource;
  error?: string;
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
  const read = readJsonObject(file);
  if (!read.ok) {
    if (!read.missing) {
      console.warn(`[cell] ${basename(file)}: ${read.error}; using defaults`);
    }
    return {};
  }
  const record = read.value;
  const port = record.port;
  const model = record.model;
  const maxFailures = parseMaxFailures(record.maxFailures);
  return {
    ...(typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535 ? { port } : {}),
    ...(model !== null && typeof model === "object" && !Array.isArray(model)
      ? { model: model as Partial<ModelProfile> }
      : {}),
    ...(maxFailures === undefined ? {} : { maxFailures })
  };
}

/** Accept a positive integer or the explicit off switch; anything else is ignored. */
export function parseMaxFailures(value: unknown): MaxFailuresSetting | undefined {
  if (value === "off") return "off";
  if (typeof value === "number" && Number.isInteger(value) && value >= 1) return value;
  return undefined;
}

/** The policy cap the runner uses: `undefined` means the stop is off. */
export function resolveMaxFailures(config: CellConfig): number | undefined {
  if (config.maxFailures === "off") return undefined;
  return config.maxFailures ?? DEFAULT_MAX_FAILURES;
}

/**
 * Resolve the profile this cell should run: a complete cell pin, else the
 * machine default, else the code default. `error` means "do not chat": the host
 * surfaces it instead of falling back to the official endpoint.
 */
export function resolveCellProfile(config: CellConfig, machine?: MachineDefault): ProfileResolution {
  const pinned = config.model;
  if (pinned !== undefined) {
    if (
      typeof pinned.provider !== "string" ||
      typeof pinned.baseURL !== "string" ||
      typeof pinned.model !== "string"
    ) {
      return {
        profile: DEFAULT_MODEL_PROFILE,
        source: "code",
        error: "config.json 的 model 不是完整 profile：需要 provider、baseURL 和 model"
      };
    }
    const parsed = parseModelProfile({ ...DEFAULT_MODEL_PROFILE, ...pinned });
    if (!parsed.ok) {
      return {
        profile: DEFAULT_MODEL_PROFILE,
        source: "code",
        error: `config.json 的 model 无效：${parsed.errors.join("；")}`
      };
    }
    return { profile: parsed.profile, source: "cell" };
  }

  if (machine?.error !== undefined) {
    return { profile: DEFAULT_MODEL_PROFILE, source: "code", error: machine.error };
  }
  if (machine?.profile !== undefined) {
    return { profile: machine.profile, source: "machine" };
  }
  return { profile: DEFAULT_MODEL_PROFILE, source: "code" };
}

/** Pin the port the cell should come back on; the next start honours it. */
export function writeConfigPort(file: string, port: number): void {
  patchConfig(file, (config) => ({ ...config, port }));
}

/** Write the profile back. Other fields are read first so an edit is not reverted. */
export function writeConfigModel(file: string, profile: ModelProfile): void {
  patchConfig(file, (config) => ({ ...config, model: profile }));
}

/** Save the failure cap, or `"off"` to let turns run past failed observations. */
export function writeConfigMaxFailures(file: string, setting: MaxFailuresSetting): void {
  patchConfig(file, (config) => ({ ...config, maxFailures: setting }));
}

/** Drop the pin so this cell follows the machine default again. */
export function clearConfigModel(file: string): void {
  patchConfig(file, (config) => {
    const next = { ...config };
    delete next.model;
    return next;
  });
}

/** Read → patch → write beside the original → rename. The single write path. */
function patchConfig(file: string, patch: (config: Record<string, unknown>) => Record<string, unknown>): void {
  const read = readJsonObject(file);
  if (!read.ok && !read.missing) {
    console.warn(`[cell] ${basename(file)}: ${read.error}; replacing it`);
  }
  const next = patch(read.ok ? read.value : {});
  writeJsonAtomic(file, next, 0o644);
}
