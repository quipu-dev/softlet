import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildProfile,
  checkSelection,
  readCatalog,
  readMachineDefault,
  readSettings,
  writeMachineSettings
} from "./machine.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function home(files: { models?: unknown; settings?: unknown } = {}): string {
  mkdirSync(join(process.cwd(), "tmp"), { recursive: true });
  const directory = mkdtempSync(join(process.cwd(), "tmp", "machine-"));
  mkdirSync(directory, { recursive: true });
  directories.push(directory);
  if (files.models !== undefined) {
    writeFileSync(join(directory, "models.json"), `${JSON.stringify(files.models, null, 2)}\n`);
  }
  if (files.settings !== undefined) {
    writeFileSync(join(directory, "settings.json"), `${JSON.stringify(files.settings, null, 2)}\n`);
  }
  return directory;
}

const catalog = {
  providers: {
    official: {
      name: "DeepSeek 官方",
      baseURL: "https://api.deepseek.com",
      apiKeyEnv: "DEEPSEEK_API_KEY",
      models: [{ id: "deepseek-flash" }]
    },
    tokenhub: {
      name: "TokenHub",
      baseURL: "https://tokenhub.example/plan/v3",
      apiKeyEnv: "TENCENT_TOKENHUB_API_KEY",
      sessionHeader: "x-opencode-session",
      models: [
        {
          id: "deepseek-v4.1-flash",
          reasoning: true,
          inputModalities: ["text", "image"],
          contextWindow: 1_000_000,
          maxOutputTokens: 64_000
        }
      ]
    }
  }
};

describe("machine catalog", () => {
  it("reads providers and model metadata", () => {
    const read = readCatalog(home({ models: catalog }));
    expect(read.errors).toEqual([]);
    expect(read.providers.map((provider) => provider.id)).toEqual(["official", "tokenhub"]);
    expect(read.providers[1]?.sessionHeader).toBe("x-opencode-session");
    expect(read.providers[1]?.models[0]).toMatchObject({
      id: "deepseek-v4.1-flash",
      reasoning: true,
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000
    });
  });

  it("skips one invalid provider and keeps the rest usable", () => {
    const read = readCatalog(
      home({
        models: {
          providers: {
            broken: { baseURL: "not a url", apiKeyEnv: "X", models: [{ id: "m" }] },
            good: {
              baseURL: "https://example.com/v1",
              apiKeyEnv: "EXAMPLE_KEY",
              models: [{ id: "m" }]
            }
          }
        }
      })
    );
    expect(read.providers.map((provider) => provider.id)).toEqual(["good"]);
    expect(read.errors.join(" ")).toContain("broken");
  });

  it("rejects a model that asks for more output than the profile allows", () => {
    const read = readCatalog(
      home({
        models: {
          providers: {
            p: {
              baseURL: "https://example.com",
              apiKeyEnv: "P_KEY",
              models: [{ id: "m", maxOutputTokens: 100_000 }]
            }
          }
        }
      })
    );
    expect(read.providers).toEqual([]);
    expect(read.errors.join(" ")).toContain("maxOutputTokens");
  });

  it("rejects a provider with an invalid session header", () => {
    const read = readCatalog(
      home({
        models: {
          providers: {
            p: {
              baseURL: "https://example.com",
              apiKeyEnv: "P_KEY",
              sessionHeader: "not a header",
              models: [{ id: "m" }]
            }
          }
        }
      })
    );
    expect(read.providers).toEqual([]);
    expect(read.errors.join(" ")).toContain("sessionHeader");
  });

  it("maps the thinking level onto reasoning and effort", () => {
    const read = readCatalog(home({ models: catalog }));
    const provider = read.providers[1];
    if (provider === undefined) throw new Error("no tokenhub provider");
    const model = provider.models[0];
    if (model === undefined) throw new Error("no model");
    expect(buildProfile(provider, model, "low")).toMatchObject({
      provider: "tokenhub",
      model: "deepseek-v4.1-flash",
      reasoning: "on",
      reasoningEffort: "low",
      apiKeyEnv: "TENCENT_TOKENHUB_API_KEY",
      sessionHeader: "x-opencode-session",
      inputModalities: ["text", "image"]
    });
    expect(buildProfile(provider, model, "off")).toMatchObject({ reasoning: "off" });
    expect(buildProfile(provider, model, "auto")).toMatchObject({ reasoning: "auto" });
  });

  it("resolves the default selection and fails closed when it is missing", () => {
    expect(readMachineDefault(home({ models: catalog }))).toEqual({});
    const good = readMachineDefault(
      home({
        models: catalog,
        settings: { defaultProvider: "tokenhub", defaultModel: "deepseek-v4.1-flash", defaultThinkingLevel: "low" }
      })
    );
    expect(good.error).toBeUndefined();
    expect(good.profile).toMatchObject({
      provider: "tokenhub",
      model: "deepseek-v4.1-flash",
      reasoning: "on",
      reasoningEffort: "low"
    });

    const bad = readMachineDefault(
      home({
        models: catalog,
        settings: { defaultProvider: "tokenhub", defaultModel: "missing" }
      })
    );
    expect(bad.profile).toBeUndefined();
    expect(bad.error).toContain("没有 model");
  });

  it("reports a missing defaultProvider rather than guessing", () => {
    expect(readSettings(home({ settings: { defaultModel: "m" } })).error).toContain("defaultProvider");
  });

  it("validates a selection against the catalog", () => {
    const read = readCatalog(home({ models: catalog }));
    expect(
      checkSelection(read, { provider: "tokenhub", model: "deepseek-v4.1-flash", thinkingLevel: "high" })
    ).toMatchObject({ ok: true });
    expect(checkSelection(read, { provider: "tokenhub", model: "nope" })).toMatchObject({ ok: false });
  });

  it("writes the default fields and preserves unknown ones", () => {
    const directory = home({
      models: catalog,
      settings: { defaultProvider: "official", defaultModel: "deepseek-flash", packages: ["keep"] }
    });
    writeMachineSettings(directory, {
      provider: "tokenhub",
      model: "deepseek-v4.1-flash",
      thinkingLevel: "low"
    });
    const raw = JSON.parse(readFileSync(join(directory, "settings.json"), "utf8")) as Record<string, unknown>;
    expect(raw).toEqual({
      defaultProvider: "tokenhub",
      defaultModel: "deepseek-v4.1-flash",
      defaultThinkingLevel: "low",
      packages: ["keep"]
    });
  });
});
