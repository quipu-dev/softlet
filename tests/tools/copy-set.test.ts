import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { isNestedGeneratedPath, topLevelCopySet } from "../../tools/copy-set.js";

const scratch: string[] = [];

afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): void {
  const result = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", ...args], {
    cwd,
    encoding: "utf8"
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
}

/** A checkout with tracked, untracked, ignored, nested-repo and dependency paths. */
function checkout(): string {
  const root = mkdtempSync(join(tmpdir(), "copy-set-"));
  scratch.push(root);
  writeFileSync(join(root, "agent.json"), "{}\n");
  writeFileSync(join(root, ".gitignore"), "data/\nvendor/\nnode_modules/\n");
  mkdirSync(join(root, "docs"));
  writeFileSync(join(root, "docs", "a.md"), "a\n");
  writeFileSync(join(root, "new.txt"), "untracked but wanted\n");
  mkdirSync(join(root, "data"));
  writeFileSync(join(root, "data", "session.jsonl"), "{}\n");
  mkdirSync(join(root, "vendor", ".git"), { recursive: true });
  writeFileSync(join(root, "vendor", ".git", "HEAD"), "ref\n");
  mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(root, "node_modules", "pkg", "index.js"), "\n");
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
  return root;
}

describe("topLevelCopySet", () => {
  it("copies the git view plus dependencies and skips ignored paths", () => {
    const root = checkout();
    const copy = topLevelCopySet(root, { dropped: [".git", "dist"], keep: ["node_modules"] });
    expect(copy.source).toBe("git");
    expect([...(copy.allow ?? [])].sort()).toEqual([".gitignore", "agent.json", "docs", "new.txt", "node_modules"]);
    expect(copy.skipped).toEqual(["data", "vendor"]);
  });

  it("never copies a dropped entry, even when git tracks it", () => {
    const root = checkout();
    writeFileSync(join(root, "dist.txt"), "x\n");
    git(root, "add", "dist.txt");
    git(root, "commit", "-qm", "tracked");
    const copy = topLevelCopySet(root, { dropped: ["dist.txt"], keep: ["node_modules"] });
    expect(copy.allow?.has("dist.txt")).toBe(false);
    expect(copy.skipped).not.toContain("dist.txt");
  });

  it("honours .git/info/exclude, which is how local indexes hide", () => {
    const root = checkout();
    mkdirSync(join(root, ".vecindex", ".git"), { recursive: true });
    writeFileSync(join(root, ".vecindex", ".git", "HEAD"), "ref\n");
    writeFileSync(join(root, ".git", "info", "exclude"), ".vecindex/\n");
    const copy = topLevelCopySet(root, { dropped: [".git"], keep: ["node_modules"] });
    expect(copy.allow?.has(".vecindex")).toBe(false);
    expect(copy.skipped).toContain(".vecindex");
  });

  it("includes a path a reader asked for explicitly", () => {
    const root = checkout();
    const copy = topLevelCopySet(root, { dropped: [".git"], keep: [], include: ["data"] });
    expect(copy.allow?.has("data")).toBe(true);
    expect(copy.skipped).not.toContain("data");
  });

  it("falls back to the deny list outside a checkout", () => {
    const root = mkdtempSync(join(tmpdir(), "copy-set-plain-"));
    scratch.push(root);
    writeFileSync(join(root, "agent.json"), "{}\n");
    const copy = topLevelCopySet(root, { dropped: ["dist"], keep: ["node_modules"] });
    expect(copy.source).toBe("fallback");
    expect(copy.allow).toBeUndefined();
  });
});

describe("isNestedGeneratedPath", () => {
  it("drops generated trees below a copied source directory", () => {
    expect(isNestedGeneratedPath("packages/kernel/dist/index.js")).toBe(true);
    expect(isNestedGeneratedPath("packages/cell-host/node_modules/@softlet/kernel/index.js")).toBe(true);
    expect(isNestedGeneratedPath("packages/foo/.git/HEAD")).toBe(true);
    expect(isNestedGeneratedPath("packages/foo/.softlet/cache")).toBe(true);
  });

  it("keeps source files and a top-level dependency tree whole", () => {
    expect(isNestedGeneratedPath("packages/kernel/src/index.ts")).toBe(false);
    expect(isNestedGeneratedPath("node_modules")).toBe(false);
    expect(isNestedGeneratedPath("node_modules/pkg/node_modules/dep/index.js")).toBe(false);
  });
});
