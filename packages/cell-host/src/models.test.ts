import { describe, expect, it, vi } from "vitest";
import { listModels, parsePort } from "./models.js";

describe("provider model list", () => {
  it("lists provider models once, in order", async () => {
    const fetchMock = vi.fn(async () => {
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
    vi.unstubAllGlobals();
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
