import { describe, expect, it } from "vitest";
import { contextReadout } from "./ball.js";

describe("floating ball context readout", () => {
  it("rounds to a whole percentage when the window is known", () => {
    expect(contextReadout({ used: 4_240, window: 10_000, percent: 42.4 })).toBe("42%");
    expect(contextReadout({ used: 4_260, window: 10_000, percent: 42.6 })).toBe("43%");
    expect(contextReadout({ used: 10_000, window: 10_000, percent: 100 })).toBe("100%");
  });

  it("falls back to the newest prompt's tokens when no window is declared", () => {
    expect(contextReadout({ used: 12_300 })).toBe("12.3K");
    expect(contextReadout({ used: 0 })).toBe("0");
  });

  it("shows a dash before the first usage sample", () => {
    expect(contextReadout(undefined)).toBe("—");
  });
});
