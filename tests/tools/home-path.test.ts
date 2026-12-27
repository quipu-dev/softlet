import { describe, expect, it } from "vitest";
import { hasHomePath } from "../../tools/home-path.js";

describe("hasHomePath", () => {
  it("finds a literal home path with a user segment", () => {
    const posix = ["", "home", "alice", "project"].join("/");
    const windows = ["C:", "Users", "alice", "project"].join("\\");
    expect(hasHomePath(`const target = "${posix}";`)).toBe(true);
    expect(hasHomePath(windows)).toBe(true);
  });

  it("leaves a bare prefix and a web path alone", () => {
    expect(hasHomePath('expect(text).not.toContain("/home/")')).toBe(false);
    expect(hasHomePath('"/home/"')).toBe(false);
    expect(hasHomePath(["https:", "", "example.com", "home", "guide"].join("/"))).toBe(false);
  });
});
