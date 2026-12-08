import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_MODEL_PROFILE } from "@softlet/planner";
import { listModels, parsePort, resolveProfile, writeManifestModel, writeManifestPort } from "./models.js";

const scratch = join(process.cwd(), "tmp");
const directories: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function temporaryManifest(): string {
  mkdirSync(scratch, { recursive: true });
  const directory = mkdtempSync(join(scratch, "models-"));
  directories.push(directory);
  return join(directory, "agent.json");
}

describe("model profile in agent.json", () => {
  it("merges a partial manifest profile over the defaults", () => {
    expect(resolveProfile({ name: "cell", model: { model: "deepseek-chat" } })).toEqual({
      ...DEFAULT_MODEL_PROFILE,
      model: "deepseek-chat"
    });
  });

  it("falls back to the defaults when the manifest profile is invalid", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(resolveProfile({ name: "cell", model: { model: "" } })).toEqual(DEFAULT_MODEL_PROFILE);
  });

  it("writes the profile without dropping the other manifest fields", () => {
    const file = temporaryManifest();
    writeFileSync(
      file,
      `${JSON.stringify(
        {
          manifestVersion: 2,
          name: "cell",
          version: "0.1.0",
          runtime: { entry: "dist/cell-host/main.js" },
          model: { model: "old" }
        },
        null,
        2
      )}\n`
    );

    writeManifestModel(file, {
      provider: "deepseek",
      baseURL: "https://api.example.com/",
      model: "deepseek-chat",
      reasoning: "on",
      temperature: 0.7,
      maxOutputTokens: 1024
    });

    const written = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    expect(written).toMatchObject({
      manifestVersion: 2,
      name: "cell",
      runtime: { entry: "dist/cell-host/main.js" },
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

  it("pins the port without dropping the entry or the model", () => {
    const file = temporaryManifest();
    writeFileSync(
      file,
      `${JSON.stringify(
        {
          manifestVersion: 2,
          name: "cell",
          runtime: { entry: "dist/cell-host/main.js" },
          model: { model: "deepseek-chat" }
        },
        null,
        2
      )}\n`
    );

    writeManifestPort(file, 4319);

    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      manifestVersion: 2,
      name: "cell",
      runtime: { entry: "dist/cell-host/main.js", port: 4319 },
      model: { model: "deepseek-chat" }
    });
  });

  it("lists provider models once, in order", async () => {    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({ data: [{ id: "deepseek-chat" }, { id: "deepseek-chat" }, { id: "deepseek-reasoner" }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(listModels("https://api.example.com/", "secret")).resolves.toEqual([
      "deepseek-chat",
      "deepseek-reasoner"
    ]);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.example.com/models",
      expect.objectContaining({ headers: { authorization: "Bearer secret" } })
    );
  });
});

describe("port input", () => {
  it("accepts an integer in range, including a numeric string from a form", () => {
    expect(parsePort(4319)).toEqual({ ok: true, port: 4319 });
    expect(parsePort("4319")).toEqual({ ok: true, port: 4319 });
    expect(parsePort(1)).toEqual({ ok: true, port: 1 });
    expect(parsePort(65535)).toEqual({ ok: true, port: 65535 });
  });

  it("rejects out-of-range, fractional and empty values", () => {
    for (const value of [0, 65536, -1, 4319.5, "", "  ", true, null, undefined]) {
      expect(parsePort(value).ok).toBe(false);
    }
  });
});
