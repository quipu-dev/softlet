/**
 * Wiring: entries are discovered from a directory, merged into one exposure,
 * and anything the host would have to guess about is an error instead.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAttachmentStore } from "./attachments.js";
import { JobService } from "./jobs.js";
import {
  assemble,
  discoverWiring,
  matchRoute,
  type WiredRoute,
  type WiredTool,
  type Wiring,
  type WiringContext
} from "./wiring.js";
import { mount as mountCore } from "./wiring/core.js";

const roots: string[] = [];
let jobs: JobService | undefined;

afterEach(async () => {
  await jobs?.shutdown();
  jobs = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "cell-wiring-"));
  roots.push(root);
  return root;
}

function context(root = tempRoot()): WiringContext {
  jobs = new JobService({ root });
  return {
    cellRoot: root,
    dataDir: join(root, "data"),
    configHome: join(root, "config"),
    jobs,
    attachments: createAttachmentStore(join(root, "data")),
    apply: async () => ({ ok: false, revision: 0, log: "" }),
    baseUrl: () => "http://127.0.0.1:0/",
    log: () => {}
  };
}

function tool(name: string, overrides: Partial<WiredTool> = {}): WiredTool {
  return {
    name,
    description: `${name} description`,
    inputSchema: { type: "object" },
    sideEffectLevel: "read",
    requiredScopes: [],
    prompt: { snippet: `${name} snippet`, guidelines: [] },
    execute: () => 1,
    ...overrides
  };
}

function route(overrides: Partial<WiredRoute> = {}): WiredRoute {
  return {
    method: "GET",
    pattern: "/api/notes",
    describe: { response: "notes" },
    handle: () => true,
    ...overrides
  };
}

describe("assemble", () => {
  it("merges tools and routes from every entry, in order", () => {
    const merged = assemble([
      { tools: [tool("a")], routes: [route()] },
      { tools: [tool("b")] }
    ]);
    expect(merged.tools.map((entry) => entry.name)).toEqual(["a", "b"]);
    expect(merged.routes.map((entry) => entry.pattern)).toEqual(["/api/notes"]);
  });

  it("refuses a repeated tool name", () => {
    expect(() => assemble([{ tools: [tool("a")] }, { tools: [tool("a")] }])).toThrow(/duplicate tool: a/);
  });

  it("refuses a tool with no prompt snippet", () => {
    expect(() => assemble([{ tools: [tool("a", { prompt: { snippet: " ", guidelines: [] } })] }])).toThrow(
      /a has no prompt snippet/
    );
  });

  it("refuses the same route twice, even with a different method", () => {
    expect(() => assemble([{ routes: [route(), route()] }])).toThrow(/duplicate route: GET \/api\/notes/);
    expect(() =>
      assemble([{ routes: [route(), route({ method: "POST", describe: { response: "made" } })] }])
    ).not.toThrow();
  });

  it("refuses routes that can match the same path instead of picking one", () => {
    expect(() =>
      assemble([{ routes: [route({ pattern: "/api/notes/:id" }), route({ pattern: "/api/notes/new" })] }])
    ).toThrow(/routes overlap/);
  });

  it("refuses a malformed route pattern", () => {
    expect(() => assemble([{ routes: [route({ pattern: "api/notes" })] }])).toThrow(/malformed/);
    expect(() => assemble([{ routes: [route({ pattern: "/api/notes/:id/:id" })] }])).not.toThrow();
  });

  it("refuses a route without a response description", () => {
    expect(() => assemble([{ routes: [route({ describe: { response: "" } })] }])).toThrow(/no response description/);
  });

  it("refuses two different values for one limit", () => {
    const left = route({ pattern: "/api/a", limits: { bytes: 1 } });
    const right = route({ pattern: "/api/b", limits: { bytes: 2 } });
    expect(() => assemble([{ routes: [left, right] }])).toThrow(/limit bytes declared with two values/);
  });
});

describe("matchRoute", () => {
  it("matches literal segments and lifts :parameters", () => {
    expect(matchRoute("/api/notes/:id", "/api/notes/n-1")).toEqual({ id: "n-1" });
    expect(matchRoute("/api/notes", "/api/notes")).toEqual({});
  });

  it("reports no match for another shape or a different literal", () => {
    expect(matchRoute("/api/notes/:id", "/api/notes")).toBeUndefined();
    expect(matchRoute("/api/notes/:id", "/api/books/n-1")).toBeUndefined();
    expect(matchRoute("/api/notes/:id", "/api/notes/")).toBeUndefined();
  });

  it("decodes parameter values and skips ones that will not decode", () => {
    expect(matchRoute("/api/notes/:id", "/api/notes/a%20b")).toEqual({ id: "a b" });
    expect(matchRoute("/api/notes/:id", "/api/notes/%E0%A4%A")).toBeUndefined();
  });
});

describe("discoverWiring", () => {
  /** A directory of ES modules, the way `dist/cell-host/wiring/` looks after a build. */
  function wiringDir(root: string): string {
    const dir = join(root, "wiring");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), `{"type":"module"}\n`);
    return dir;
  }

  const entry = (name: string): string =>
    `export function mount() { return { tools: [{ name: ${JSON.stringify(name)}, description: "d", inputSchema: {}, sideEffectLevel: "read", requiredScopes: [], prompt: { snippet: "s", guidelines: [] }, execute: () => 1 }] }; }\n`;

  it("mounts every .js file in the directory, core first then by name", async () => {
    const root = tempRoot();
    const dir = wiringDir(root);
    writeFileSync(join(dir, "zzz.js"), entry("zzz"));
    writeFileSync(join(dir, "core.js"), entry("core"));
    const wiring = await discoverWiring(context(root), dir);
    expect(wiring.tools.map((tool) => tool.name)).toEqual(["core", "zzz"]);
    expect(wiring.routes).toEqual([]);
  });

  it("fails when an entry exports no mount", async () => {
    const root = tempRoot();
    const dir = wiringDir(root);
    writeFileSync(join(dir, "notes.js"), `export const nothing = 1;\n`);
    await expect(discoverWiring(context(root), dir)).rejects.toThrow(/notes\.js: mount\(ctx\) is not exported/);
  });

  it("fails when a mount throws, naming the file", async () => {
    const root = tempRoot();
    const dir = wiringDir(root);
    writeFileSync(join(dir, "bad.js"), `export function mount() { throw new Error("no board"); }\n`);
    await expect(discoverWiring(context(root), dir)).rejects.toThrow(/bad\.js: no board/);
  });

  it("throws when there is nothing to mount", async () => {
    const root = tempRoot();
    const dir = wiringDir(root);
    await expect(discoverWiring(context(root), dir)).rejects.toThrow(/no wiring entries/);
  });
});

describe("core wiring", () => {
  it("exposes the six core tools and nothing else", () => {
    const wiring: Wiring = mountCore(context());
    const merged = assemble([wiring]);
    expect(merged.tools.map((entry) => entry.name)).toEqual(["read", "write", "edit", "shell", "job", "apply"]);
    expect(merged.routes).toEqual([]);
  });
});
