/**
 * The background-task panel as CSS text. jsdom has no layout, so this reads the
 * declarations the panel's scroll and sizing depend on: a full list must
 * overflow its scrollport instead of squashing the rows into it.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../packages/shell/src/shell.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, " ");

function declarations(selector: string): string[] {
  const escaped = selector
    .split(/\s*>\s*/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+"))
    .join("\\s*>\\s*");
  const rule = new RegExp(`(?:^|[{}])\\s*${escaped}\\s*\\{([^{}]*)\\}`).exec(css);
  if (rule === null) throw new Error(`no \`${selector}\` rule`);
  return (rule[1] ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
}

describe("background-task panel", () => {
  it("scrolls the roster inside the panel", () => {
    expect(declarations(".jobs-list")).toEqual(
      expect.arrayContaining(["flex: 1", "min-height: 0", "overflow-y: auto"])
    );
  });

  it("keeps rows at their content height so the roster can overflow", () => {
    expect(declarations(".job")).toContain("flex: none");
  });

  it("gives a long log its own bounded scrollport", () => {
    expect(declarations(".job-log")).toEqual(expect.arrayContaining(["max-height: 220px", "overflow: auto"]));
  });
});
