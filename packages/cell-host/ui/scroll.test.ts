import { describe, expect, it } from "vitest";
import { collapseScrollTarget, isNearBottom } from "./scroll.js";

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

describe("collapseScrollTarget", () => {
  it("puts a folded header at the scrollport top", () => {
    // Measured after the body unmounted: the header sits well above the
    // viewport, so only its natural offset can bring it back.
    expect(collapseScrollTarget({ headTop: -2402, scrollerTop: 8, scrollTop: 2426, max: 2426 })).toBe(16);
  });

  it("does not scroll above the start", () => {
    expect(collapseScrollTarget({ headTop: 4, scrollerTop: 8, scrollTop: 0, max: 400 })).toBe(0);
  });

  it("stops at the last reachable position when the block is near the end", () => {
    expect(collapseScrollTarget({ headTop: 900, scrollerTop: 8, scrollTop: 100, max: 500 })).toBe(500);
  });

  it("stays at the top when nothing scrolls", () => {
    expect(collapseScrollTarget({ headTop: 20, scrollerTop: 8, scrollTop: 0, max: 0 })).toBe(0);
  });
});
