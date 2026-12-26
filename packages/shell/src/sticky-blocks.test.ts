/**
 * The pinned block headers as CSS text. jsdom has no layout, so the rendering
 * specs cannot show whether the pinning resolves; these read the declarations
 * the pinning and the folding compensation depend on.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./shell.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, " ");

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

describe("pinned block headers", () => {
  it("keeps the header reachable while its body scrolls", () => {
    expect(declarations(".row[data-open] > .row-head")).toEqual(
      expect.arrayContaining(["position: sticky", "top: 0", "background: var(--card)"])
    );
    expect(declarations(".turn-process[data-open] > .turn-head")).toEqual(
      expect.arrayContaining(["position: sticky", "top: 0", "background: var(--card)"])
    );
  });

  it("ranks the innermost header above the turn header", () => {
    expect(declarations(".row[data-open] > .row-head")).toContain("z-index: 3");
    expect(declarations(".turn-process[data-open] > .turn-head")).toContain("z-index: 2");
  });

  it("clips the process box without owning the scrollport", () => {
    expect(declarations(".turn-process")).toContain("overflow: clip");
  });

  it("makes the pinned row header cover the whole band it owns", () => {
    expect(declarations(".turn-head")).toContain("padding: 2px 10px");
    expect(declarations(".row-head")).toContain("min-height: 24px");
    expect(declarations(".row[data-open] > .row-head")).toEqual(
      expect.arrayContaining(["width: auto", "margin: 0 -10px", "padding: 2px 10px"])
    );
    expect(declarations(".turn-rows")).toContain("padding: 4px 10px 8px");
  });

  it("holds one icon column so titles and separators line up across rows", () => {
    expect(declarations(".row-icon")).toEqual(
      expect.arrayContaining(["flex: none", "width: 1em", "text-align: center"])
    );
  });

  it("joins title and summary with a dot, without a column rule to misalign", () => {
    expect(declarations(".row-sep")).toEqual(expect.arrayContaining(["flex: none", "color: var(--muted)"]));
    expect(declarations(".row-summary").some((line) => line.startsWith("border-left"))).toBe(false);
    expect(declarations(".row-background")).toContain("margin: 0 0 6px 20px");
  });

  it("leaves no inset above a pinned header for text to show through", () => {
    expect(declarations(".messages")).toContain("padding: 0 14px 14px");
    expect(declarations(".messages > :first-child")).toContain("margin-top: 14px");
  });

  it("shrinks the tool list before the turn state, duration or step count", () => {
    expect(declarations(".turn-label-part")).toContain("flex: none");
    expect(declarations('.turn-label-part[data-kind="tools"]')).toEqual(
      expect.arrayContaining(["flex: 0 1 auto", "min-width: 0", "overflow: hidden", "text-overflow: ellipsis"])
    );
  });
});
