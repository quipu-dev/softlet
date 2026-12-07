import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CellStore, computeCoreHash, runChecks, saveCoreHash, type CheckResult } from "./transaction.js";

let root: string;

function setup(): CellStore {
  root = mkdtempSync(join(tmpdir(), "cell-tx-"));
  mkdirSync(join(root, "core"), { recursive: true });
  mkdirSync(join(root, "app", "gen", "1"), { recursive: true });
  writeFileSync(join(root, "core", "main.js"), "console.log('cell')\n");
  writeFileSync(
    join(root, "agent.json"),
    `${JSON.stringify({ manifestVersion: 1, name: "t", app: { root: "app" }, core: { version: "0.1.0" } }, null, 2)}\n`
  );
  writeFileSync(join(root, "app", "gen", "1", "index.html"), "<h1>one</h1>\n");
  symlinkSync(join("gen", "1"), join(root, "app", "current"), "dir");
  const store = new CellStore(root);
  saveCoreHash(store);
  return store;
}

function pass(): Promise<CheckResult[]> {
  return Promise.resolve([{ name: "test", ok: true }]);
}

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("cell generations", () => {
  it("hashes the core and detects a change", () => {
    const store = setup();
    const first = computeCoreHash(root);
    expect(store.verifyCore()).toBe("ok");
    expect(computeCoreHash(root)).toBe(first);

    writeFileSync(join(root, "agent.json"), readFileSync(join(root, "agent.json"), "utf8").replace('"0.1.0"', '"0.2.0"'));
    expect(computeCoreHash(root)).not.toBe(first);
    expect(store.verifyCore()).toBe("mismatch");
  });

  it("starts the next generation as a copy of current", () => {
    const store = setup();
    const candidate = store.begin();
    expect(candidate.generation).toBe(2);
    expect(readFileSync(join(candidate.dir, "index.html"), "utf8")).toBe("<h1>one</h1>\n");
  });

  it("switches current only after checks pass", async () => {
    const store = setup();
    const candidate = store.begin();
    writeFileSync(join(candidate.dir, "index.html"), "<h1>two</h1>\n");

    const ok = await store.commit(candidate, pass);
    expect(ok.ok).toBe(true);
    expect(store.currentGeneration()).toBe(2);
    expect(readFileSync(join(store.currentDir() ?? "", "index.html"), "utf8")).toBe("<h1>two</h1>\n");
    expect(store.records().at(-1)?.kind).toBe("commit");
  });

  it("keeps the old generation when a check fails", async () => {
    const store = setup();
    const candidate = store.begin();
    writeFileSync(join(candidate.dir, "index.html"), "<h1>bad</h1>\n");

    const rejected = await store.commit(candidate, () => Promise.resolve([{ name: "syntax", ok: false, detail: "boom" }]));
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toContain("syntax");
    expect(store.currentGeneration()).toBe(1);
    expect(readFileSync(join(store.currentDir() ?? "", "index.html"), "utf8")).toBe("<h1>one</h1>\n");
    expect(store.records().at(-1)?.kind).toBe("reject");
  });

  it("rolls back to the previous committed generation", async () => {
    const store = setup();
    for (const text of ["two", "three"]) {
      const candidate = store.begin();
      writeFileSync(join(candidate.dir, "index.html"), `<h1>${text}</h1>\n`);
      await store.commit(candidate, pass);
    }
    expect(store.currentGeneration()).toBe(3);

    const { from, to } = store.rollback();
    expect(from).toBe(3);
    expect(to).toBe(2);
    expect(readFileSync(join(store.currentDir() ?? "", "index.html"), "utf8")).toBe("<h1>two</h1>\n");
    expect(store.records().at(-1)?.kind).toBe("rollback");
  });

  it("prunes old generations but keeps the current one", async () => {
    const store = setup();
    for (let index = 0; index < 8; index += 1) {
      const candidate = store.begin();
      writeFileSync(join(candidate.dir, "index.html"), `<h1>${index}</h1>\n`);
      await store.commit(candidate, pass);
    }
    expect(store.currentGeneration()).toBe(9);
    expect(store.generations().length).toBeLessThanOrEqual(6);
    expect(store.generations()).toContain(9);
  });

  it("drops an orphan generation left by an interrupted turn", () => {
    const store = setup();
    mkdirSync(join(root, "app", "gen", "2"));
    const actions = store.recover();
    expect(actions).toContain("dropped_orphan_2");
    expect(store.generations()).toEqual([1]);
    expect(store.currentGeneration()).toBe(1);
  });

  it("restores current to the last committed generation", async () => {
    const store = setup();
    const candidate = store.begin();
    writeFileSync(join(candidate.dir, "index.html"), "<h1>two</h1>\n");
    await store.commit(candidate, pass);

    unlinkSync(join(root, "app", "current"));
    const actions = store.recover();
    expect(actions).toContain("restored_pointer_2");
    expect(store.currentGeneration()).toBe(2);
  });

  it("starts a fresh ledger line after a torn one", async () => {
    const store = setup();
    appendFileSync(join(root, ".softlet", "transactions.jsonl"), '{"at":');
    const candidate = store.begin();
    await store.commit(candidate, pass);
    expect(store.records().at(-1)?.kind).toBe("commit");
    const lines = readFileSync(join(root, ".softlet", "transactions.jsonl"), "utf8").split("\n");
    expect(lines.join("\n")).toContain('"kind":"commit"');
  });

  it("checks syntax before anything boots", async () => {
    const store = setup();
    const candidate = store.begin();
    writeFileSync(join(candidate.dir, "app.js"), "const = ;\n");
    const results = await runChecks(store, candidate);
    expect(results[0]).toMatchObject({ name: "layout", ok: true });
    expect(results[1]).toMatchObject({ name: "syntax", ok: false });
  });
});
