import { describe, expect, it } from "vitest";
import { staleAfter } from "./stale.js";

describe("page staleness", () => {
  it("stays fresh while the revision does not move", () => {
    expect(staleAfter(undefined, { revision: 2 }, 2, false)).toBeUndefined();
  });

  it("marks the page stale after a rebuild", () => {
    expect(staleAfter(undefined, { revision: 3 }, 2, false)).toBe("apply");
  });

  it("calls a reconnect a restart, even when the revision also moved", () => {
    expect(staleAfter(undefined, { revision: 0 }, 3, true)).toBe("restart");
  });

  it("keeps a stale page stale until the reader reloads", () => {
    expect(staleAfter("apply", { revision: 3 }, 3, false)).toBe("apply");
    expect(staleAfter("restart", { revision: 0 }, 0, false)).toBe("restart");
  });

  it("does not guess on the first probe", () => {
    expect(staleAfter(undefined, { revision: 7 }, undefined, false)).toBeUndefined();
  });
});
