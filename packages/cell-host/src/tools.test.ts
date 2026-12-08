import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CELL_TOOL_NAMES, createCellTools } from "./tools.js";

let root: string;

function setup() {
  root = mkdtempSync(join(tmpdir(), "cell-tools-"));
  mkdirSync(join(root, "packages", "kernel", "src"), { recursive: true });
  mkdirSync(join(root, "packages", "probe"), { recursive: true });
  writeFileSync(join(root, "agent.json"), "{}\n");
  return createCellTools({ cellRoot: root });
}

async function run(registry: ReturnType<typeof createCellTools>, name: string, args: Record<string, unknown>) {
  const tool = registry.get(name);
  if (tool === undefined) throw new Error(`missing tool ${name}`);
  return tool.execute(args as never, {} as never);
}

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("cell tools", () => {
  it("offers exactly the tools the prompt declares", () => {
    const tools = setup();
    expect(tools.describe().map((tool) => tool.name)).toEqual([...CELL_TOOL_NAMES]);
  });

  it("does not point the model at the removed app root", () => {
    const tools = setup();
    for (const tool of tools.describe()) expect(tool.description).not.toContain("app/");
  });

  it("writes and reads relative to the cell root", async () => {
    const tools = setup();
    await run(tools, "write", { path: "packages/probe/index.html", content: "<h1>hi</h1>" });
    const read = (await run(tools, "read", { path: "packages/probe/index.html" })) as { content: string };
    expect(read.content).toBe("<h1>hi</h1>");
    expect(readFileSync(join(root, "packages", "probe", "index.html"), "utf8")).toBe("<h1>hi</h1>");
  });

  it("edits exactly one occurrence", async () => {
    const tools = setup();
    writeFileSync(join(root, "packages", "probe", "a.txt"), "one two one");
    await expect(run(tools, "edit", { path: "packages/probe/a.txt", oldString: "one", newString: "1" })).rejects.toThrow("not_unique");
    writeFileSync(join(root, "packages", "probe", "a.txt"), "one two");
    await run(tools, "edit", { path: "packages/probe/a.txt", oldString: "two", newString: "2" });
    expect(readFileSync(join(root, "packages", "probe", "a.txt"), "utf8")).toBe("one 2");
  });

  it("lets the model edit the software itself", async () => {
    const tools = setup();
    await run(tools, "write", { path: "packages/kernel/src/index.ts", content: "export const x = 1;\n" });
    const read = (await run(tools, "read", { path: "packages/kernel/src/index.ts" })) as { content: string };
    expect(read.content).toContain("export const x = 1;");
    await run(tools, "edit", { path: "agent.json", oldString: "{}", newString: '{"name":"x"}' });
    expect(readFileSync(join(root, "agent.json"), "utf8")).toBe('{"name":"x"}\n');
  });

  it("reaches another cell by absolute path", async () => {
    const tools = setup();
    const other = mkdtempSync(join(tmpdir(), "cell-other-"));
    try {
      mkdirSync(join(other, "packages"), { recursive: true });
      writeFileSync(join(other, "packages", "index.html"), "<h1>other</h1>");
      const read = (await run(tools, "read", { path: join(other, "packages", "index.html") })) as { content: string };
      expect(read.content).toBe("<h1>other</h1>");
      await run(tools, "write", { path: join(other, "packages", "index.html"), content: "<h1>repaired</h1>" });
      expect(readFileSync(join(other, "packages", "index.html"), "utf8")).toBe("<h1>repaired</h1>");
      await run(tools, "edit", { path: join(other, "packages", "index.html"), oldString: "repaired", newString: "fixed" });
      expect(readFileSync(join(other, "packages", "index.html"), "utf8")).toBe("<h1>fixed</h1>");
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("walks out of the cell with a relative path too", async () => {
    const tools = setup();
    writeFileSync(join(root, "..", "sibling.txt"), "sibling");
    try {
      const read = (await run(tools, "read", { path: "../sibling.txt" })) as { content: string };
      expect(read.content).toBe("sibling");
    } finally {
      rmSync(join(root, "..", "sibling.txt"), { force: true });
    }
    await expect(run(tools, "read", { path: "packages/missing.js" })).rejects.toThrow("not_found");
    await expect(run(tools, "read", { path: "" })).rejects.toThrow("path_required");
  });

  it("runs shell commands from the cell root", async () => {
    const tools = setup();
    const result = (await run(tools, "shell", { command: "ls -1" })) as { exitCode: number; stdout: string };
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("packages");
    expect(result.stdout).toContain("agent.json");
  });
});
