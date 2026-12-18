import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_MODEL_PROFILE, type ModelProfile } from "@softlet/planner";
import {
  DEFAULT_MAX_FAILURES,
  clearConfigModel,
  parseMaxFailures,
  readConfig,
  resolveCellProfile,
  resolveMaxFailures,
  writeConfigMaxFailures,
  writeConfigModel,
  writeConfigPort
} from "./config.js";

const scratch = join(process.cwd(), "tmp");
const directories: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function temporaryConfig(): string {
  mkdirSync(scratch, { recursive: true });
  const directory = mkdtempSync(join(scratch, "config-"));
  directories.push(directory);
  return join(directory, "config.json");
}

const machineProfile: ModelProfile = {
  provider: "tencent-tokenhub",
  baseURL: "https://tokenhub.example/plan/v3",
  model: "deepseek-v4.1-flash",
  reasoning: "on",
  reasoningEffort: "low",
  apiKeyEnv: "TENCENT_TOKENHUB_API_KEY",
  sessionHeader: "x-opencode-session",
  contextWindow: 1_000_000,
  maxOutputTokens: 64_000,
  inputModalities: ["text", "image"]
};

describe("local config", () => {
  it("treats a missing file as the defaults", () => {
    expect(readConfig(temporaryConfig())).toEqual({});
  });

  it("ignores a corrupt file instead of failing the boot", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const file = temporaryConfig();
    writeFileSync(file, "{ not json");
    expect(readConfig(file)).toEqual({});
  });

  it("drops a port that is not a port", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const file = temporaryConfig();
    writeFileSync(file, `${JSON.stringify({ port: 70000 })}\n`);
    expect(readConfig(file)).toEqual({});
  });

  it("uses the code default when no cell pin and no machine default exist", () => {
    expect(resolveCellProfile({})).toEqual({ profile: DEFAULT_MODEL_PROFILE, source: "code" });
  });

  it("follows the machine default when the cell pins nothing", () => {
    expect(resolveCellProfile({}, { profile: machineProfile })).toEqual({
      profile: machineProfile,
      source: "machine"
    });
  });

  it("surfaces an invalid machine default instead of falling back to official", () => {
    expect(resolveCellProfile({}, { error: "settings.json: defaultModel 缺失" })).toEqual({
      profile: DEFAULT_MODEL_PROFILE,
      source: "code",
      error: "settings.json: defaultModel 缺失"
    });
  });

  it("treats a complete cell profile as a pin over the machine default", () => {
    const pin = { ...machineProfile, model: "deepseek-v4-pro", reasoning: "off" as const, reasoningEffort: undefined };
    expect(resolveCellProfile({ model: pin }, { profile: machineProfile })).toEqual({
      profile: {
        provider: "tencent-tokenhub",
        baseURL: "https://tokenhub.example/plan/v3",
        model: "deepseek-v4-pro",
        reasoning: "off",
        apiKeyEnv: "TENCENT_TOKENHUB_API_KEY",
        sessionHeader: "x-opencode-session",
        contextWindow: 1_000_000,
        maxOutputTokens: 64_000,
        inputModalities: ["text", "image"]
      },
      source: "cell"
    });
  });

  it("rejects an incomplete pin rather than merging it with a default route", () => {
    const resolved = resolveCellProfile({ model: { model: "deepseek-chat" } });
    expect(resolved.source).toBe("code");
    expect(resolved.error).toContain("完整 profile");
  });

  it("writes the profile without dropping the port or unknown fields", () => {
    const file = temporaryConfig();
    writeFileSync(file, `${JSON.stringify({ port: 4319, note: "local" }, null, 2)}\n`);

    writeConfigModel(file, {
      provider: "tencent-tokenhub",
      baseURL: "https://api.example.com/",
      model: "deepseek-chat",
      reasoning: "on",
      apiKeyEnv: "TENCENT_TOKENHUB_API_KEY",
      temperature: 0.7,
      maxOutputTokens: 1024
    });

    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      port: 4319,
      note: "local",
      model: {
        provider: "tencent-tokenhub",
        baseURL: "https://api.example.com/",
        model: "deepseek-chat",
        reasoning: "on",
        apiKeyEnv: "TENCENT_TOKENHUB_API_KEY",
        temperature: 0.7,
        maxOutputTokens: 1024
      }
    });
  });

  it("pins the port without dropping the model", () => {
    const file = temporaryConfig();
    writeFileSync(file, `${JSON.stringify({ model: { model: "deepseek-chat" } }, null, 2)}\n`);

    writeConfigPort(file, 4319);

    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      model: { model: "deepseek-chat" },
      port: 4319
    });
  });

  it("clears the pin but keeps the port", () => {
    const file = temporaryConfig();
    writeFileSync(
      file,
      `${JSON.stringify({ port: 4319, model: machineProfile, note: "local" }, null, 2)}\n`
    );

    clearConfigModel(file);

    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ port: 4319, note: "local" });
    expect(resolveCellProfile(readConfig(file), { profile: machineProfile }).source).toBe("machine");
  });

  it("creates the file on first pin", () => {
    const file = temporaryConfig();
    writeConfigPort(file, 4319);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ port: 4319 });
  });

  it("uses the default failure cap when none is pinned and treats off as disabled", () => {
    expect(resolveMaxFailures({})).toBe(DEFAULT_MAX_FAILURES);
    expect(resolveMaxFailures({ maxFailures: 7 })).toBe(7);
    expect(resolveMaxFailures({ maxFailures: "off" })).toBeUndefined();
  });

  it("reads only a positive integer or off for maxFailures", () => {
    expect(parseMaxFailures(7)).toBe(7);
    expect(parseMaxFailures("off")).toBe("off");
    expect(parseMaxFailures(0)).toBeUndefined();
    expect(parseMaxFailures(1.5)).toBeUndefined();
    expect(parseMaxFailures("4")).toBeUndefined();

    const file = temporaryConfig();
    writeFileSync(file, `${JSON.stringify({ maxFailures: "off" })}\n`);
    expect(readConfig(file)).toEqual({ maxFailures: "off" });
    writeFileSync(file, `${JSON.stringify({ maxFailures: -1 })}\n`);
    expect(readConfig(file)).toEqual({});
  });

  it("writes maxFailures without dropping the port or model", () => {
    const file = temporaryConfig();
    writeFileSync(file, `${JSON.stringify({ port: 4319, note: "local" }, null, 2)}\n`);

    writeConfigMaxFailures(file, "off");

    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      port: 4319,
      note: "local",
      maxFailures: "off"
    });
  });
});
