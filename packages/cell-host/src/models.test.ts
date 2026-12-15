import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  MANIFEST_FORMAT,
  hasCurrentManifestFormat,
  isCellId,
  manifestFormat,
  parsePort,
  readManifest
} from "./models.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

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

describe("manifest format", () => {
  it("names the manifest vocabulary with one committed id", () => {
    expect(MANIFEST_FORMAT).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });

  it("adopts the legacy manifestVersion 2 once and refuses anything else", () => {
    expect(manifestFormat({ format: MANIFEST_FORMAT, name: "a" })).toBe(MANIFEST_FORMAT);
    expect(manifestFormat({ manifestVersion: 2, name: "a" })).toBe(MANIFEST_FORMAT);
    expect(hasCurrentManifestFormat({ format: MANIFEST_FORMAT, name: "a" })).toBe(true);
    expect(hasCurrentManifestFormat({ manifestVersion: 1, name: "a" })).toBe(false);
    expect(hasCurrentManifestFormat({ format: "OTHER", name: "a" })).toBe(false);
    expect(hasCurrentManifestFormat({ name: "a" })).toBe(false);
  });

  it("keeps the launcher literals in step with the constant", () => {
    for (const launcher of ["start.js", "packages/cell-host/start.js"]) {
      const text = readFileSync(resolve(ROOT, launcher), "utf8");
      expect(text, launcher).toContain(`MANIFEST_FORMAT = "${MANIFEST_FORMAT}"`);
    }
  });

  it("keeps the repository manifest on the current shape", () => {
    const manifest = readManifest(resolve(ROOT, "agent.json")) as unknown as Record<string, unknown>;
    expect(manifest.format).toBe(MANIFEST_FORMAT);
    expect(isCellId(manifest.id)).toBe(true);
    expect(manifest.manifestVersion).toBeUndefined();
    expect(manifest.version).toBeUndefined();
    const allowed = new Set(["format", "id", "name", "source", "out", "data", "runtime"]);
    const extra = Object.keys(manifest).filter((key) => !allowed.has(key));
    expect(extra).toEqual([]);
  });
});

describe("cell id", () => {
  it("accepts lowercase UUID v4 only", () => {
    expect(isCellId("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")).toBe(true);
    expect(isCellId("AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA")).toBe(false);
    expect(isCellId("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab")).toBe(true);
    expect(isCellId("aaaaaaaa-aaaa-1aaa-8aaa-aaaaaaaaaaaa")).toBe(false);
    expect(isCellId("not-a-uuid")).toBe(false);
  });
});
