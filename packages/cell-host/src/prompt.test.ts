import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildSections, buildSystemPrompt, renderSections } from "./prompt.js";
import { CELL_TOOL_NAMES, TOOL_PROMPTS } from "./tools.js";

let root: string;

function setup(options: { agents?: string; entry?: string } = {}) {
  root = mkdtempSync(join(tmpdir(), "cell-prompt-"));
  writeFileSync(
    join(root, "agent.json"),
    JSON.stringify({
      manifestVersion: 2,
      name: "probe",
      runtime: { entry: options.entry ?? "dist/cell-host/main.js" }
    })
  );
  if (options.agents !== undefined) writeFileSync(join(root, "AGENTS.md"), options.agents);
  return root;
}

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("system prompt", () => {
  it("keeps the sections in order and tags everything but the preamble", () => {
    setup({ agents: "# probe\n房子规矩" });
    const sections = buildSections({ cellRoot: root, name: "probe" });
    expect(Object.keys(sections)).toEqual(["preamble", "tools", "rules", "cell", "project", "docs"]);

    const text = renderSections(sections);
    expect(text.startsWith("你是「probe」")).toBe(true);
    for (const name of ["tools", "rules", "cell", "project", "docs"]) {
      expect(text).toContain(`<${name}>`);
      expect(text).toContain(`</${name}>`);
    }
    expect(text).not.toContain("<preamble>");
  });

  it("describes exactly the tools that exist", () => {
    setup();
    const sections = buildSections({ cellRoot: root, name: "probe" });
    for (const name of CELL_TOOL_NAMES) {
      expect(sections.tools ?? "").toContain(`- ${name}：${TOOL_PROMPTS[name].snippet}`);
    }
  });

  it("does not repeat a rule", () => {
    setup();
    const rules = (buildSections({ cellRoot: root, name: "probe" }).rules ?? "")
      .split("\n")
      .filter((line) => line !== "");
    expect(new Set(rules).size).toBe(rules.length);
  });

  it("carries the manifest entry and the cell root", () => {
    setup({ entry: "dist/other/main.js" });
    const cell = buildSections({ cellRoot: root, name: "probe" }).cell ?? "";
    expect(cell).toContain("dist/other/main.js");
    expect(cell).toContain(root);
  });

  it("wraps AGENTS.md as project instructions", () => {
    setup({ agents: "# probe\n房子规矩" });
    const project = buildSections({ cellRoot: root, name: "probe" }).project ?? "";
    expect(project).toContain('<project_instructions path="AGENTS.md">');
    expect(project).toContain("房子规矩");
  });

  it("omits the project section when the cell has no AGENTS.md", () => {
    setup();
    expect(buildSections({ cellRoot: root, name: "probe" }).project).toBeUndefined();
  });

  it("does not send the model to a directory that is gone", () => {
    setup({ agents: "# probe" });
    const text = buildSystemPrompt({ cellRoot: root, name: "probe" });
    expect(text).not.toContain("app/");
  });
});
