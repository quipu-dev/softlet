import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveCredential } from "./credentials.js";

const directories: string[] = [];
const ENV = "SOFTLET_TEST_TOKENHUB_KEY";
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  for (const key of [ENV, "DEEPSEEK_API_KEY"]) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
});

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function home(credentials?: string): string {
  mkdirSync(join(process.cwd(), "tmp"), { recursive: true });
  const directory = mkdtempSync(join(process.cwd(), "tmp", "credentials-"));
  directories.push(directory);
  if (credentials !== undefined) {
    writeFileSync(join(directory, "credentials.env"), credentials);
  }
  return directory;
}

describe("credentials", () => {
  it("reads the named variable from the environment first", () => {
    process.env[ENV] = "from-env";
    const credential = resolveCredential(
      { baseURL: "https://tokenhub.example", apiKeyEnv: ENV },
      home(`${ENV}=from-file\n`)
    );
    expect(credential).toMatchObject({ status: "configured", source: "env", name: ENV, value: "from-env" });
  });

  it("falls back to credentials.env by the same name", () => {
    const credential = resolveCredential(
      { baseURL: "https://tokenhub.example", apiKeyEnv: ENV },
      home(`${ENV}=from-file\n`)
    );
    expect(credential).toMatchObject({ status: "configured", source: "file", name: ENV, value: "from-file" });
  });

  it("never falls back to the official key when the named key is missing", () => {
    process.env.DEEPSEEK_API_KEY = "official-key";
    try {
      const credential = resolveCredential(
        { baseURL: "https://tokenhub.example", apiKeyEnv: ENV },
        home()
      );
      expect(credential.status).toBe("missing");
      expect(credential.value).toBeUndefined();
      expect(credential.message).toContain(ENV);
    } finally {
      delete process.env.DEEPSEEK_API_KEY;
    }
  });

  it("uses DEEPSEEK_API_KEY for the official route when no variable is named", () => {
    process.env.DEEPSEEK_API_KEY = "official-key";
    try {
      const credential = resolveCredential({ baseURL: "https://api.deepseek.com/" }, home());
      expect(credential).toMatchObject({ status: "configured", name: "DEEPSEEK_API_KEY", value: "official-key" });
    } finally {
      delete process.env.DEEPSEEK_API_KEY;
    }
  });

  it("refuses a non-official route that names no variable", () => {
    const credential = resolveCredential({ baseURL: "https://tokenhub.example" }, home());
    expect(credential.status).toBe("missing");
    expect(credential.message).toContain("apiKeyEnv");
  });

  it("ignores comments and blank lines", () => {
    const credential = resolveCredential(
      { baseURL: "https://tokenhub.example", apiKeyEnv: ENV },
      home(`# comment\n\n${ENV}=value\n`)
    );
    expect(credential.value).toBe("value");
  });
});
