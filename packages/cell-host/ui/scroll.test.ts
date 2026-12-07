import { describe, expect, it } from "vitest";
import { isNearBottom } from "./scroll.js";

describe("isNearBottom", () => {
  it("is true at the bottom and within the threshold", () => {
    expect(isNearBottom({ scrollTop: 600, scrollHeight: 1000, clientHeight: 400 })).toBe(true);
    expect(isNearBottom({ scrollTop: 560, scrollHeight: 1000, clientHeight: 400 })).toBe(true);
  });

  it("is false once the reader is above the threshold", () => {
    expect(isNearBottom({ scrollTop: 551, scrollHeight: 1000, clientHeight: 400 })).toBe(false);
    expect(isNearBottom({ scrollTop: 0, scrollHeight: 1000, clientHeight: 400 })).toBe(false);
  });

  it("treats content shorter than the viewport as pinned", () => {
    expect(isNearBottom({ scrollTop: 0, scrollHeight: 200, clientHeight: 400 })).toBe(true);
  });
});
