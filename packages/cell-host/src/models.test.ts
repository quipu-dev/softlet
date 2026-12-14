import { describe, expect, it } from "vitest";
import { parsePort } from "./models.js";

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
