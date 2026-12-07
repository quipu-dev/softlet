import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { credentialsPath, settingsPath } from "./config.js";
import { ModelService } from "./model-service.js";

const home = () => mkdtempSync(join(tmpdir(), "softlet-model-service-"));

function fetchModels(models: string[]): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ data: models.map((id) => ({ id })) }), {
      status: 200,
      headers: { "content-type": "application/json" }
    })) as unknown as typeof fetch;
}

describe("model service", () => {
  it("builds an AI planner, hides the key, and rebuilds after save", async () => {
    const dir = home();
    const env = { SOFTLET_CONFIG_DIR: dir };
    writeFileSync(credentialsPath(env), "DEEPSEEK_API_KEY=super-secret\n");

    const service = await ModelService.create(env, fetchModels(["deepseek-flash", "deepseek-v4-pro"]));
    expect(service.info.kind).toBe("ai");
    expect(service.info.model).toBe("deepseek-flash");
    expect(service.config().key.configured).toBe(true);
    expect(service.config().availableModels).toEqual(["deepseek-flash", "deepseek-v4-pro"]);
    expect(JSON.stringify(service.config())).not.toContain("super-secret");

    const saved = await service.save({
      provider: "deepseek",
      baseURL: "https://api.deepseek.com",
      model: "deepseek-v4-pro",
      reasoning: "on",
      temperature: 0.2,
      maxOutputTokens: 1024
    });
    expect(saved.profile.model).toBe("deepseek-v4-pro");
    expect(saved.profileSource).toBe("settings file");
    expect(service.info).toMatchObject({ kind: "ai", model: "deepseek-v4-pro", reasoning: "on" });
    expect(existsSync(settingsPath(env))).toBe(true);
  });

  it("reports connectivity without changing the saved profile", async () => {
    const dir = home();
    const env = { SOFTLET_CONFIG_DIR: dir };
    writeFileSync(credentialsPath(env), "DEEPSEEK_API_KEY=secret\n");

    const service = await ModelService.create(env, fetchModels(["deepseek-flash"]));
    const result = await service.test();
    expect(result).toMatchObject({ ok: true, models: ["deepseek-flash"], model: "deepseek-flash" });
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(existsSync(settingsPath(env))).toBe(false);
  });

  it("adopts an available model when the default name no longer exists", async () => {
    const dir = home();
    const env = { SOFTLET_CONFIG_DIR: dir };
    writeFileSync(credentialsPath(env), "DEEPSEEK_API_KEY=secret\n");

    const service = await ModelService.create(env, fetchModels(["new-flash", "new-pro"]));
    expect(service.info.model).toBe("new-flash");
    expect(service.config().warning).toContain("已改用 new-flash");
    expect(existsSync(settingsPath(env))).toBe(false);
  });

  it("falls back to the script planner without a key", async () => {
    const dir = home();
    const env = { SOFTLET_CONFIG_DIR: dir };
    const service = await ModelService.create(env, fetchModels([]));
    expect(service.info.kind).toBe("script");
    expect(service.config().key.configured).toBe(false);
    expect((await service.test()).ok).toBe(false);
  });
});
