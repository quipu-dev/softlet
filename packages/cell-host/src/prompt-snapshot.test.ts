import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSession } from "@softlet/session";
import { ensurePrompt, frozenPrompt, hashPrompt } from "./prompt-snapshot.js";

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
    // It says so, so the caller can announce the snapshot while the turn runs
    // instead of leaving it invisible until the turn ends.
    expect(prompt.created).toBe(true);
    expect(frozenPrompt(file)?.text).toBe("第一版");
  });

  it("keeps the first text even when the source changed", () => {
    const file = session();
    ensurePrompt(file, () => "第一版");
    const again = ensurePrompt(file, () => "第二版");
    expect(again.text).toBe("第一版");
    expect(again.created).toBeUndefined();
    expect(file.records().filter((record) => record.type === "session/prompt")).toHaveLength(1);
  });

  it("keeps the first snapshot even when the rules move", () => {
    const file = session();
    ensurePrompt(file, () => "第一版");
    expect(ensurePrompt(file, () => "第二版").text).toBe("第一版");
    expect(file.records().filter((record) => record.type === "session/prompt")).toHaveLength(1);
  });

  it("starts a new session on a new build", () => {
    const first = session();
    ensurePrompt(first, () => "第一版");
    const second = session();
    expect(ensurePrompt(second, () => "第二版").text).toBe("第二版");
  });
});
