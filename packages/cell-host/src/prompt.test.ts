import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildSections, buildSystemPrompt, renderSections } from "./prompt.js";
import { CELL_TOOL_NAMES, TOOL_PROMPTS } from "./tools.js";

let root: string;

function setup(options: { agents?: string; entry?: string; machineAgents?: string } = {}) {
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
  // The real home may have its own AGENTS.md; tests always point at a temp one.
  const home = join(root, "config-home");
  mkdirSync(home, { recursive: true });
  if (options.machineAgents !== undefined) writeFileSync(join(home, "AGENTS.md"), options.machineAgents);
  return root;
}

function input() {
  return { cellRoot: root, name: "probe", configHome: join(root, "config-home") };
}

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("system prompt", () => {
  it("keeps the sections in order and tags everything but the preamble", () => {
    setup({ agents: "# probe\n房子规矩" });
    const sections = buildSections(input());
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
    const sections = buildSections(input());
    for (const name of CELL_TOOL_NAMES) {
      expect(sections.tools ?? "").toContain(`- ${name}：${TOOL_PROMPTS[name].snippet}`);
    }
  });

  it("does not repeat a rule", () => {
    setup();
    const rules = (buildSections(input()).rules ?? "").split("\n").filter((line) => line !== "");
    expect(new Set(rules).size).toBe(rules.length);
  });

  it("carries the manifest entry and the cell root", () => {
    setup({ entry: "dist/other/main.js" });
    const cell = buildSections(input()).cell ?? "";
    expect(cell).toContain("dist/other/main.js");
    expect(cell).toContain(root);
  });

  it("wraps AGENTS.md as project instructions", () => {
    setup({ agents: "# probe\n房子规矩" });
    const project = buildSections(input()).project ?? "";
    expect(project).toContain('<project_instructions path="AGENTS.md">');
    expect(project).toContain("房子规矩");
  });

  it("omits the project section when the cell has no AGENTS.md", () => {
    setup();
    expect(buildSections(input()).project).toBeUndefined();
  });

  it("loads the machine AGENTS.md before the cell's own", () => {
    setup({ agents: "本细胞的规矩", machineAgents: "所有细胞的规矩" });
    const sections = buildSections(input());
    expect(Object.keys(sections)).toEqual(["preamble", "tools", "rules", "cell", "machine", "project", "docs"]);

    const machine = sections.machine ?? "";
    expect(machine).toContain(`<machine_instructions path="${join(root, "config-home", "AGENTS.md")}">`);
    expect(machine).toContain("所有细胞的规矩");
    expect(sections.project).toContain("本细胞的规矩");
    // General before specific: the cell's own file is the later word.
    const text = renderSections(sections);
    expect(text.indexOf("所有细胞的规矩")).toBeLessThan(text.indexOf("本细胞的规矩"));
  });

  it("omits the machine section when the machine has no AGENTS.md", () => {
    setup({ agents: "本细胞的规矩" });
    expect(buildSections(input()).machine).toBeUndefined();
  });

  it("does not send the model to a directory that is gone", () => {
    setup({ agents: "# probe" });
    const text = buildSystemPrompt(input());
    expect(text).not.toContain("app/");
  });
});
