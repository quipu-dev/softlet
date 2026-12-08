import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSession } from "@softlet/session";
import { ensurePrompt, frozenPrompt, hashPrompt, reloadPrompt } from "./prompt-snapshot.js";

let root: string | undefined;

function session() {
  root = mkdtempSync(join(tmpdir(), "cell-prompt-"));
  return createSession(root, "test");
}

afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe("frozen system prompt", () => {
  it("builds and records the prompt on first use", () => {
    const file = session();
    const prompt = ensurePrompt(file, () => "第一版");
    expect(prompt.text).toBe("第一版");
    expect(prompt.hash).toBe(hashPrompt("第一版"));
    expect(prompt.frozenAt).toBeTypeOf("number");
    expect(frozenPrompt(file)?.text).toBe("第一版");
  });

  it("keeps the first text even when the source changed", () => {
    const file = session();
    ensurePrompt(file, () => "第一版");
    const again = ensurePrompt(file, () => "第二版");
    expect(again.text).toBe("第一版");
    expect(file.records().filter((record) => record.type === "session/prompt")).toHaveLength(1);
  });

  it("reloads on demand and reports whether anything moved", () => {
    const file = session();
    ensurePrompt(file, () => "第一版");
    expect(reloadPrompt(file, () => "第一版").changed).toBe(false);
    const moved = reloadPrompt(file, () => "第二版");
    expect(moved.changed).toBe(true);
    expect(ensurePrompt(file, () => "第三版").text).toBe("第二版");
    expect(file.records().filter((record) => record.type === "session/prompt")).toHaveLength(2);
  });

  it("starts a new session on a new build", () => {
    const first = session();
    ensurePrompt(first, () => "第一版");
    const second = session();
    expect(ensurePrompt(second, () => "第二版").text).toBe("第二版");
  });
});
