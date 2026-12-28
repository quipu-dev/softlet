/**
 * The known format table is the only place a record type is allowed; this
 * check reads the cell's own source to find a type missing from a format's
 * vocabulary before a real session hits the refusal at append time.
 *
 * The rules follow the two write gates (ADR-AGA35MQD):
 *
 * - `appendRecord` is for paths that may target any known session (the turn,
 *   host and recovery paths). Every type written through it must be allowed by
 *   every known format, because the path does not choose the session's format.
 * - `appendCurrentRecord` is for a record only the current write format may
 *   hold. Its types must be allowed by the current format and need not appear
 *   in an older format's vocabulary — that is how a new type is added without
 *   letting it into old-format logs.
 * - Read types are what the projection and turn modules switch on; a type the
 *   projection reads must exist in at least one known format, or it is a dead
 *   branch.
 * - Known format vocabularies are frozen here: adding a type to an old format
 *   is a deliberate edit of this test, not a way to make another test pass.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { SESSION_FORMAT, SESSION_FORMATS, sessionVocabulary } from "./index.js";

const CELL_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const PACKAGES = ["session", "cell-host", "planner", "kernel"];
const READ_MODULES = [
  "packages/cell-host/src/history.ts",
  "packages/cell-host/src/conversation.ts",
  "packages/cell-host/src/turn.ts",
  "packages/cell-host/src/blocks.ts",
  "packages/cell-host/src/prompt-snapshot.ts"
];

/**
 * Known format vocabularies that are frozen here. A format is not extended:
 * a new record type mints a new format instead. When a format is retired, it
 * stays in this table so a later change cannot silently add a type to it.
 */
const FROZEN_FORMATS: Readonly<Record<string, readonly string[]>> = {
  "01M9G0FKZQBHMSQ8QB0W9TFJ1C": [
    "assistant/partial",
    "message/assistant",
    "message/context",
    "message/notice",
    "message/tool",
    "message/user",
    "reasoning/dropped",
    "session/prompt",
    "session/title",
    "tool/call",
    "tool/result",
    "transaction/reject",
    "turn/abandon",
    "turn/assistant",
    "turn/end",
    "turn/interrupt",
    "turn/request",
    "turn/resume",
    "turn/start",
    "turn/user",
    "usage"
  ]
};

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      sourceFiles(path, out);
      continue;
    }
    if (!entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) continue;
    out.push(path);
  }
  return out;
}

const files = PACKAGES.flatMap((name) => sourceFiles(join(CELL_ROOT, "packages", name))).map((path) => ({
  path,
  text: readFileSync(path, "utf8")
}));

const recordConstants = new Map<string, string>();
for (const { text } of files) {
  for (const match of text.matchAll(/const\s+([A-Z][A-Z0-9_]*_RECORD)\s*=\s*"([^"]+)"/g)) {
    recordConstants.set(match[1] ?? "", match[2] ?? "");
  }
}

/** Types written by paths that may target any known session. */
const ungated = new Set<string>();
/** Types written only into a session of the current write format. */
const currentOnly = new Set<string>();
for (const { text } of files) {
  for (const [gate, bucket] of [
    ["appendRecord", ungated],
    ["appendCurrentRecord", currentOnly]
  ] as const) {
    const literal = new RegExp(`${gate}\\(\\s*[A-Za-z_$][\\w$]*,\\s*"([^"]+)"`, "g");
    for (const match of text.matchAll(literal)) {
      if (match[1] !== undefined) bucket.add(match[1]);
    }
    const constant = new RegExp(`${gate}\\(\\s*[A-Za-z_$][\\w$]*,\\s*([A-Z][A-Z0-9_]*_RECORD)\\b`, "g");
    for (const match of text.matchAll(constant)) {
      const name = match[1] ?? "";
      const type = recordConstants.get(name);
      expect(type, `${gate} uses an unknown record constant ${name}`).toBeDefined();
      if (type !== undefined) bucket.add(type);
    }
  }
}

const written = new Set([...ungated, ...currentOnly]);

const read = new Set<string>();
for (const relative of READ_MODULES) {
  const text = readFileSync(join(CELL_ROOT, relative), "utf8");
  for (const match of text.matchAll(/\.type\s*[!=]==?\s*"([^"]+)"/g)) {
    if (match[1] !== undefined) read.add(match[1]);
  }
  for (const match of text.matchAll(/case\s+"([^"]+)":/g)) {
    if (match[1] !== undefined) read.add(match[1]);
  }
}

describe("format vocabularies", () => {
  it("routes every session write through a gate, with no direct append", () => {
    // `appendRecord` / `appendCurrentRecord` are the only write outlets outside
    // the session package: a writer that called `session.append` itself would
    // skip the format check whenever the live object came from an older
    // generation.
    const direct = files
      .filter((file) => !file.path.includes(`${sep}packages${sep}session${sep}`))
      .flatMap((file) => [...file.text.matchAll(/\.append\(/g)].map(() => file.path));
    expect(direct).toEqual([]);
  });

  it("scans the source instead of trusting a hand-written list", () => {
    expect(written.size).toBeGreaterThan(10);
    expect(read.size).toBeGreaterThan(10);
    expect(written.has("turn/user")).toBe(true);
    expect(read.has("transaction/reject")).toBe(true);
  });

  it("allows every written type in the current write format", () => {
    const vocabulary = sessionVocabulary(SESSION_FORMAT) ?? new Set<string>();
    const missing = [...written].filter((type) => !vocabulary.has(type)).sort();
    expect(missing, `format ${SESSION_FORMAT} does not allow written type(s)`).toEqual([]);
  });

  it("allows every ungated write type in every known format", () => {
    // These paths may run against any known session (a live old-format session
    // keeps being written by the same turn and host code), so their types must
    // be allowed everywhere. A type only a newer format may hold is written
    // through `appendCurrentRecord` instead.
    for (const format of Object.keys(SESSION_FORMATS)) {
      const vocabulary = sessionVocabulary(format) ?? new Set<string>();
      const missing = [...ungated].filter((type) => !vocabulary.has(type)).sort();
      expect(missing, `format ${format} does not allow ungated write type(s)`).toEqual([]);
    }
  });

  it("freezes the recorded format vocabularies without extending them", () => {
    for (const [format, records] of Object.entries(FROZEN_FORMATS)) {
      const vocabulary = sessionVocabulary(format);
      expect(vocabulary, `frozen format ${format} is missing from SESSION_FORMATS`).toBeDefined();
      expect([...(vocabulary ?? [])].sort()).toEqual([...records].sort());
    }
  });

  it("allows every type the projection reads in some known format", () => {
    const union = new Set<string>();
    for (const format of Object.keys(SESSION_FORMATS)) {
      for (const type of sessionVocabulary(format) ?? []) union.add(type);
    }
    const missing = [...read].filter((type) => !union.has(type)).sort();
    expect(missing, "no known format allows read type(s)").toEqual([]);
  });

  it("declares no type the source never mentions", () => {
    const all = files.map((file) => file.text).join("\n");
    for (const [format, types] of Object.entries(SESSION_FORMATS)) {
      for (const type of types) {
        expect(all.includes(`"${type}"`), `format ${format} declares ${type}, which no source file mentions`).toBe(
          true
        );
      }
    }
  });
});
