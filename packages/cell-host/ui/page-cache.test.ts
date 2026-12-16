import { afterEach, describe, expect, it } from "vitest";
import { readPageCache, writePageCache } from "./page-cache.js";

afterEach(() => {
  delete (globalThis as Record<string, unknown>).__cellPageState;
});

describe("page cache", () => {
  it("carries the last rendered data across a module swap", () => {
    expect(readPageCache()).toBeUndefined();
    writePageCache({ current: "sess-1", items: [{ kind: "notice", text: "上一轮的答案" }] });
    expect(readPageCache()).toEqual({
      current: "sess-1",
      items: [{ kind: "notice", text: "上一轮的答案" }]
    });
  });

  it("ignores a value that is not a snapshot", () => {
    (globalThis as Record<string, unknown>).__cellPageState = [];
    expect(readPageCache()).toBeUndefined();
  });
});
