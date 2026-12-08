import { describe, expect, it } from "vitest";
import { staleAfter } from "./stale.js";

describe("staleAfter", () => {
  it("marks the page stale after a rebuild", () => {
    expect(staleAfter(undefined, { revision: 3 }, { revision: 2 })).toBe("apply");
  });

  it("calls a new boot a restart, even when the revision matches", () => {
    expect(staleAfter(undefined, { revision: 0, bootId: "b" }, { revision: 0, bootId: "a" })).toBe("restart");
  });

  it("prefers a restart over a revision change", () => {
    expect(staleAfter(undefined, { revision: 7, bootId: "b" }, { revision: 1, bootId: "a" })).toBe("restart");
  });

  it("keeps a known reason when nothing moved", () => {
    expect(staleAfter("restart", { revision: 0, bootId: "a" }, { revision: 0, bootId: "a" })).toBe("restart");
  });

  it("says nothing on the first sample", () => {
    expect(staleAfter(undefined, { revision: 0, bootId: "a" }, undefined)).toBeUndefined();
  });
});
