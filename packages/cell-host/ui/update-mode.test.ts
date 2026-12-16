import { describe, expect, it } from "vitest";
import { updateMode } from "./update-mode.js";

const base = { revision: 1, entry: "/assets/index-a.js", css: ["/assets/index-a.css"], vendor: "/assets/vendor-a.js" };

describe("updateMode", () => {
  it("says nothing when the page already runs the host's build", () => {
    expect(updateMode(base, base)).toBe("none");
  });

  it("hot-swaps when the entry or stylesheet changed and the vendor chunk did not", () => {
    expect(updateMode(base, { ...base, revision: 2, entry: "/assets/index-b.js" })).toBe("hot");
    expect(updateMode(base, { ...base, revision: 2, css: ["/assets/index-b.css"] })).toBe("hot");
  });

  it("asks for a refresh when the shared vendor chunk changed", () => {
    expect(updateMode(base, { ...base, revision: 2, entry: "/assets/index-b.js", vendor: "/assets/vendor-b.js" })).toBe("reload");
  });

  it("asks for a refresh when there is no entry to import", () => {
    expect(updateMode(base, { revision: 2, css: [] })).toBe("reload");
  });

  it("treats an unknown baseline as current instead of remounting needlessly", () => {
    expect(updateMode(undefined, base)).toBe("none");
  });
});
