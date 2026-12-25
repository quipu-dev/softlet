import { describe, expect, it } from "vitest";
import { RESTART_SUGGESTED_AFTER, restartSuggested } from "./state.js";

describe("restart suggestion", () => {
  it("turns on after more than the threshold generations have been loaded", () => {
    expect(restartSuggested(RESTART_SUGGESTED_AFTER)).toBe(false);
    expect(restartSuggested(RESTART_SUGGESTED_AFTER + 1)).toBe(true);
  });
});
