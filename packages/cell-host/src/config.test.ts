import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_MODEL_PROFILE } from "@softlet/planner";
import { readConfig, resolveProfile, writeConfigModel, writeConfigPort } from "./config.js";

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

  it("merges a partial profile over the defaults", () => {
    expect(resolveProfile({ model: { model: "deepseek-chat" } })).toEqual({
      ...DEFAULT_MODEL_PROFILE,
      model: "deepseek-chat"
    });
  });

  it("falls back to the defaults when the profile is invalid", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(resolveProfile({ model: { model: "" } })).toEqual(DEFAULT_MODEL_PROFILE);
  });

  it("writes the profile without dropping the port", () => {
    const file = temporaryConfig();
    writeFileSync(file, `${JSON.stringify({ port: 4319 }, null, 2)}\n`);

    writeConfigModel(file, {
      provider: "deepseek",
      baseURL: "https://api.example.com/",
      model: "deepseek-chat",
      reasoning: "on",
      temperature: 0.7,
      maxOutputTokens: 1024
    });

    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      port: 4319,
      model: {
        provider: "deepseek",
        baseURL: "https://api.example.com/",
        model: "deepseek-chat",
        reasoning: "on",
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

  it("creates the file on first pin", () => {
    const file = temporaryConfig();
    writeConfigPort(file, 4319);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ port: 4319 });
  });
});
