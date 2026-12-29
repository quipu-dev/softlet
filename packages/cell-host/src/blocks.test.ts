import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SESSION_FORMAT, type LiveSession, type SessionRecord } from "@softlet/session";
import {
  BLOCKS,
  ensureBlocks,
  latestBlocks,
  pendingBlockUpdates,
  renderBlock,
  blockBodies,
  type BlockInput,
  type ToolCatalogEntry
} from "./blocks.js";

let root: string;

function setup(options: { agents?: string; entry?: string; machineAgents?: string } = {}) {
  root = mkdtempSync(join(tmpdir(), "cell-blocks-"));
  writeFileSync(
    join(root, "agent.json"),
    JSON.stringify({
      format: "01M9WJKG022D2QB71QA3JEESPX",
      id: "33333333-3333-4333-8333-333333333333",
      name: "probe",
      runtime: { entry: options.entry ?? "dist/cell-host/main.js" }
    })
  );
  if (options.agents !== undefined) writeFileSync(join(root, "AGENTS.md"), options.agents);
  const home = join(root, "config-home");
  mkdirSync(home, { recursive: true });
  if (options.machineAgents !== undefined) writeFileSync(join(home, "AGENTS.md"), options.machineAgents);
  return root;
}

const CATALOG: ToolCatalogEntry[] = [
  { name: "read", snippet: "读一个文件", guidelines: ["读的规矩一", "共用的规矩"] },
  { name: "shell", snippet: "跑一条命令", guidelines: ["共用的规矩"] }
];

/** One tool as the catalog would carry it; the name is all a test needs to vary. */
function tool(name: string): ToolCatalogEntry {
  return { name, snippet: `${name} 的说明`, guidelines: [] };
}

function input(extra: { tools?: readonly ToolCatalogEntry[] } = {}): BlockInput {
  return {
    cellRoot: root,
    name: "probe",
    configHome: join(root, "config-home"),
    tools: extra.tools ?? CATALOG
  };
}

/** Only `records` and `append` are used, so a log array is a whole session here. */
function fakeSession(log: SessionRecord[] = []): LiveSession & { log: SessionRecord[] } {
  const records = [...log];
  const session = {
    log: records,
    id: "sess-fake",
    header: { type: "session", format: SESSION_FORMAT, id: "sess-fake", instanceId: "test", createdAt: 0 },
    refresh: () => {},
    title: () => undefined,
    records: () => [...records],
    append: (type: string, data: Record<string, unknown>) => {
      const record: SessionRecord = { type, seq: records.length + 1, time: records.length + 1, data };
      records.push(record);
      return record;
    }
  };
  return session as unknown as LiveSession & { log: SessionRecord[] };
}

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("block bodies", () => {
  it("names the cell, its root and its entry", () => {
    setup({ entry: "dist/other/main.js" });
    const identity = blockBodies(input()).find((block) => block.name === BLOCKS.identity);
    expect(identity?.body).toContain("probe");
    expect(identity?.body).toContain(root);
    expect(identity?.body).toContain("dist/other/main.js");
  });

  it("puts the machine's conventions before the cell's own", () => {
    setup({ agents: "本细胞的规矩", machineAgents: "所有细胞的规矩" });
    const project = blockBodies(input()).find((block) => block.name === BLOCKS.project);
    const body = project?.body ?? "";
    expect(body).toContain(`<softlet:machine path="${join(root, "config-home", "AGENTS.md")}">`);
    expect(body).toContain(`<softlet:cell path="${join(root, "AGENTS.md")}">`);
    expect(body.indexOf("所有细胞的规矩")).toBeLessThan(body.indexOf("本细胞的规矩"));
  });

  it("omits the project block when neither file exists", () => {
    setup();
    expect(blockBodies(input()).some((block) => block.name === BLOCKS.project)).toBe(false);
  });

  it("describes every tool with its snippet and its guidelines", () => {
    setup();
    const catalog = blockBodies(input()).find((block) => block.name === BLOCKS.tools);
    const body = catalog?.body ?? "";
    for (const entry of CATALOG) {
      expect(body).toContain(`- ${entry.name}：${entry.snippet}`);
    }
    expect(body).toContain("- 读的规矩一");
    expect(body).toContain("- 共用的规矩");
  });

  it("only describes the tools it is given", () => {
    setup();
    const body = blockBodies(input({ tools: [tool("read")] })).find((block) => block.name === BLOCKS.tools)?.body ?? "";
    expect(body).toContain("- read：");
    expect(body).not.toContain("- shell：");
  });

  it("says it is the latest word", () => {
    setup({ agents: "规矩" });
    for (const block of blockBodies(input())) {
      expect(block.body).toContain("以此为准");
    }
  });
});

describe("renderBlock", () => {
  it("tags a first version with the block name", () => {
    expect(renderBlock(BLOCKS.identity, "body", "load")).toBe(
      `<softlet:cell_identity>\nbody\n</softlet:cell_identity>`
    );
  });

  it("tags a replacement as an update of that name", () => {
    expect(renderBlock(BLOCKS.tools, "body", "update")).toBe(
      `<softlet:update kind="tool_catalog">\nbody\n</softlet:update>`
    );
  });
});

describe("ensureBlocks", () => {
  it("writes each block once and sends its text on the installing turn", () => {
    setup({ agents: "房子规矩" });
    const session = fakeSession();
    const appended = ensureBlocks(session, input());
    expect(appended).toHaveLength(3);
    expect(appended.map((loaded) => loaded.block)).toEqual([
      "cell_identity",
      "project_instructions",
      "tool_catalog"
    ]);
    expect(appended[0]?.text).toContain("<softlet:cell_identity>");
    expect(appended[1]?.text).toContain("<softlet:project_instructions>");
    expect(appended[2]?.text).toContain("<softlet:tool_catalog>");
    expect(session.log.map((record) => record.type)).toEqual([
      "message/context",
      "message/context",
      "message/context"
    ]);
  });

  it("leaves a session that already holds the blocks alone", () => {
    setup({ agents: "房子规矩" });
    const session = fakeSession();
    ensureBlocks(session, input());
    const size = session.log.length;
    expect(ensureBlocks(session, input())).toEqual([]);
    expect(session.log.length).toBe(size);
  });

  it("keeps a block the session already has, even when the file changed", () => {
    setup({ agents: "旧规矩" });
    const session = fakeSession();
    ensureBlocks(session, input());
    writeFileSync(join(root, "AGENTS.md"), "新规矩");
    // Replacement is the update path's job, not the loader's.
    expect(ensureBlocks(session, input())).toEqual([]);
    const project = latestBlocks(session).get(BLOCKS.project);
    expect(project?.text).toContain("旧规矩");
  });
});

describe("pendingBlockUpdates", () => {
  it("reports nothing while the files stay as they were loaded", () => {
    setup({ agents: "旧规矩" });
    const session = fakeSession();
    ensureBlocks(session, input());
    expect(pendingBlockUpdates(session, input())).toEqual([]);
  });

  it("reports the block whose file changed, with the new text", () => {
    setup({ agents: "旧规矩" });
    const session = fakeSession();
    ensureBlocks(session, input());
    writeFileSync(join(root, "AGENTS.md"), "新规矩");
    const updates = pendingBlockUpdates(session, input());
    expect(updates).toHaveLength(1);
    expect(updates[0]?.block).toBe(BLOCKS.project);
    expect(updates[0]?.body).toContain("新规矩");
  });

  it("says which tools appeared and which are gone", () => {
    setup();
    const session = fakeSession();
    // A catalog that was loaded with one tool set, then the software changed.
    const updated = pendingBlockUpdates(session, input({ tools: [tool("read"), tool("write")] }));
    expect(updated).toEqual([]);
    ensureBlocks(session, input({ tools: [tool("read"), tool("edit")] }));
    const [update] = pendingBlockUpdates(session, input({ tools: [tool("read"), tool("write")] }));
    expect(update?.block).toBe(BLOCKS.tools);
    expect(update?.text).toContain("- 新增：write");
    expect(update?.text).toContain("- 移除：edit（不要再调用它）");
  });

  it("says nothing about names when the set did not move", () => {
    setup();
    const session = fakeSession();
    ensureBlocks(session, input({ tools: [tool("read")] }));
    // Only a description changed: the name set has nothing to report.
    const [update] = pendingBlockUpdates(session, input({ tools: [tool("read")] }));
    expect(update).toBeUndefined();
  });

  it("stops reporting once the update has been written", () => {
    setup({ agents: "旧规矩" });
    const session = fakeSession();
    ensureBlocks(session, input());
    writeFileSync(join(root, "AGENTS.md"), "新规矩");
    const [update] = pendingBlockUpdates(session, input());
    if (update === undefined) throw new Error("expected an update");
    session.append("message/context", {
      block: update.block,
      text: renderBlock(update.block, update.body, "update"),
      mode: "update",
      digest: update.digest
    });
    expect(pendingBlockUpdates(session, input())).toEqual([]);
  });

  it("reports a block loaded before digests existed, once", () => {
    setup({ agents: "旧规矩" });
    const session = fakeSession([
      { type: "message/context", seq: 1, time: 1, data: { block: BLOCKS.project, text: "老记录" } }
    ]);
    const updates = pendingBlockUpdates(session, input());
    expect(updates.map((update) => update.block)).toEqual([BLOCKS.project]);
  });

  it("ignores a block the session has never held", () => {
    setup({ agents: "旧规矩" });
    const session = fakeSession();
    expect(pendingBlockUpdates(session, input()).map((update) => update.block)).toEqual([]);
  });
});

describe("latestBlocks", () => {
  it("keeps the newest version of each name", () => {
    setup();
    const session = fakeSession([
      { type: "message/context", seq: 1, time: 1, data: { block: BLOCKS.tools, text: "old" } },
      { type: "message/user", seq: 2, time: 2, data: { text: "hi" } },
      { type: "message/context", seq: 3, time: 3, data: { block: BLOCKS.tools, text: "new" } }
    ]);
    const blocks = latestBlocks(session);
    expect(blocks.get(BLOCKS.tools)).toEqual({ name: BLOCKS.tools, text: "new", seq: 3 });
  });

  it("ignores records that are not blocks", () => {
    setup();
    const session = fakeSession([{ type: "message/notice", seq: 1, time: 1, data: { text: "x" } }]);
    expect(latestBlocks(session).size).toBe(0);
  });
});
