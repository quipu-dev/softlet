import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL_PROFILE } from "@softlet/planner";
import {
  credentialsPath,
  loadModelConfig,
  parseEnvFile,
  saveModelProfile,
  settingsPath
} from "./config.js";

const home = () => mkdtempSync(join(tmpdir(), "softlet-config-"));

function envFor(directory: string): NodeJS.ProcessEnv {
  return { SOFTLET_CONFIG_DIR: directory };
}

describe("model config", () => {
  it("parses KEY=value files without interpolation", () => {
    expect(parseEnvFile("# comment\nA=1\nB = two\n\nBAD\n")).toEqual({ A: "1", B: "two" });
  });

  it("uses defaults when nothing is configured", () => {
    const dir = home();
    const loaded = loadModelConfig(envFor(dir));
    expect(loaded.profile).toEqual(DEFAULT_MODEL_PROFILE);
    expect(loaded.profileSource).toBe("default");
    expect(loaded.apiKey).toBeUndefined();
    expect(loaded.settingsFile).toBe(settingsPath(envFor(dir)));
    expect(loaded.credentialsFile).toBe(credentialsPath(envFor(dir)));
  });

  it("takes legacy model defaults from the credentials file", () => {
    const dir = home();
    writeFileSync(
      join(dir, "credentials.env"),
      "DEEPSEEK_API_KEY=secret\nDEEPSEEK_BASE_URL=https://example.test/\nDEEPSEEK_MODEL=legacy-model\n"
    );
    const loaded = loadModelConfig(envFor(dir));
    expect(loaded.apiKey).toBe("secret");
    expect(loaded.keySource).toBe("credentials file");
    expect(loaded.profileSource).toBe("environment");
    expect(loaded.profile.baseURL).toBe("https://example.test");
    expect(loaded.profile.model).toBe("legacy-model");
  });

  it("lets settings.json own the profile and writes it as 0600", () => {
    const dir = home();
    const env = envFor(dir);
    const profile = {
      provider: "deepseek" as const,
      baseURL: "https://api.deepseek.com",
      model: "deepseek-v4-pro",
      reasoning: "off" as const,
      temperature: 0.3,
      maxOutputTokens: 2048
    };
    const file = saveModelProfile(profile, env);
    expect(file).toBe(settingsPath(env));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ version: 1, model: profile });

    writeFileSync(credentialsPath(env), "DEEPSEEK_API_KEY=secret\nDEEPSEEK_MODEL=ignored\n");
    const loaded = loadModelConfig(env);
    expect(loaded.profileSource).toBe("settings file");
    expect(loaded.profile).toEqual(profile);
    expect(loaded.apiKey).toBe("secret");
  });

  it("degrades to defaults with a warning on a broken settings file", () => {
    const dir = home();
    writeFileSync(join(dir, "settings.json"), "{not json");
    const loaded = loadModelConfig(envFor(dir));
    expect(loaded.profile).toEqual(DEFAULT_MODEL_PROFILE);
    expect(loaded.profileSource).toBe("default");
    expect(loaded.warning).toContain("读取失败");
  });
});
