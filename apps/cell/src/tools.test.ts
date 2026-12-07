import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appOutline, createCellTools } from "./tools.js";

let root: string;

function setup() {
  root = mkdtempSync(join(tmpdir(), "cell-tools-"));
  mkdirSync(join(root, "app"), { recursive: true });
  return createCellTools({ appRoot: join(root, "app") });
}

async function run(registry: ReturnType<typeof createCellTools>, name: string, args: Record<string, unknown>) {
  const tool = registry.get(name);
  if (tool === undefined) throw new Error(`missing tool ${name}`);
  return tool.execute(args as never, {} as never);
}

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("cell tools", () => {
  it("writes and reads under app", async () => {
    const tools = setup();
    await run(tools, "write", { path: "index.html", content: "<h1>hi</h1>" });
    const read = (await run(tools, "read", { path: "index.html" })) as { content: string };
    expect(read.content).toBe("<h1>hi</h1>");
    expect(readFileSync(join(root, "app", "index.html"), "utf8")).toBe("<h1>hi</h1>");
  });

  it("edits exactly one occurrence", async () => {
    const tools = setup();
    writeFileSync(join(root, "app", "a.txt"), "one two one");
    await expect(run(tools, "edit", { path: "a.txt", oldString: "one", newString: "1" })).rejects.toThrow("not_unique");
    writeFileSync(join(root, "app", "a.txt"), "one two");
    await run(tools, "edit", { path: "a.txt", oldString: "two", newString: "2" });
    expect(readFileSync(join(root, "app", "a.txt"), "utf8")).toBe("one 2");
  });

  it("rejects paths outside app", async () => {
    const tools = setup();
    await expect(run(tools, "read", { path: "../agent.json" })).rejects.toThrow("outside_app");
    await expect(run(tools, "write", { path: "/tmp/x", content: "x" })).rejects.toThrow("relative");
    await expect(run(tools, "read", { path: "core/main.js" })).rejects.toThrow("not_found");
  });

  it("lists the app outline without node_modules", () => {
    setup();
    mkdirSync(join(root, "app", "parts"));
    writeFileSync(join(root, "app", "index.html"), "");
    writeFileSync(join(root, "app", "parts", "a.js"), "");
    const outline = appOutline(join(root, "app"));
    expect(outline).toContain("index.html");
    expect(outline).toContain("parts/a.js");
  });
});
