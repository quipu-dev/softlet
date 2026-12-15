import { describe, expect, it } from "vitest";
import { processBlockOpen } from "./Turn.js";

describe("process block open policy", () => {
  it("opens active and pending turns by default", () => {
    expect(processBlockOpen({ status: "running" }, undefined)).toBe(true);
    expect(processBlockOpen({ status: "pending" }, undefined)).toBe(true);
  });

  it("folds terminal turns by default", () => {
    expect(processBlockOpen({ status: "done" }, undefined)).toBe(false);
    expect(processBlockOpen({ status: "stopped" }, undefined)).toBe(false);
    expect(processBlockOpen({ status: "failed" }, undefined)).toBe(false);
  });

  it("lets the reader's choice override every lifecycle state", () => {
    expect(processBlockOpen({ status: "pending" }, false)).toBe(false);
    expect(processBlockOpen({ status: "done" }, true)).toBe(true);
    expect(processBlockOpen({ status: "running" }, false)).toBe(false);
  });
});
