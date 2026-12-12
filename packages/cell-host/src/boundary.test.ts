/**
 * The host package's two halves, as a test.
 *
 * `src/` runs in Node and `ui/` runs in the browser. They share one package
 * only because the page is served out of the same artifact root; nothing at
 * runtime stops a `src` file from importing `../ui/App.js` or a `ui` file from
 * importing `node:fs`. This test is the enforcement, the same way
 * `packages/shell/src/boundary.test.ts` enforces its own boundary.
 *
 * The dependency lists are part of the boundary: a browser-only package in the
 * Node half (or a Node-only one in the page) means the two runtimes have
 * started sharing state. `react-markdown` and `remark-gfm` belong to
 * `@softlet/shell`, which is their only consumer.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(ROOT, "src");
const UI = join(ROOT, "ui");

/** Packages that may only run in a browser. */
const BROWSER_ONLY = new Set(["react", "react-dom", "react-markdown", "remark-gfm"]);
/** Packages that may only run in Node. */
const NODE_ONLY = new Set(["sharp"]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

/** Import specifiers, including side-effect imports and dynamic `import()`. */
function specifiers(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(/(?:from\s*|import\s*\(\s*|import\s+)(?:"([^"]+)"|'([^']+)')/g)) {
    const value = match[1] ?? match[2];
    if (value !== undefined) found.add(value);
  }
  return [...found];
}

function packageName(specifier: string): string | undefined {
  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("node:")) return undefined;
  const [first, second] = specifier.split("/");
  if (first === undefined) return undefined;
  return first.startsWith("@") && second !== undefined ? `${first}/${second}` : first;
}

/** Relative specifiers are resolved, so `../ui/App.js` is caught, not just `ui/`. */
function resolvesInto(specifier: string, file: string, dir: string): boolean {
  if (!specifier.startsWith(".")) return false;
  const target = relative(dir, resolve(dirname(file), specifier));
  return target !== "" && !target.startsWith("..") && !target.startsWith(`..${sep}`);
}

function offences(dir: string, violates: (specifier: string, file: string) => boolean): string[] {
  return sourceFiles(dir).flatMap((file) =>
    specifiers(readFileSync(file, "utf8"))
      .filter((specifier) => violates(specifier, file))
      .map((specifier) => `${relative(ROOT, file)}: ${specifier}`)
  );
}

describe("cell-host boundary", () => {
  it("host code does not import the page", () => {
    expect(offences(SRC, (specifier, file) => resolvesInto(specifier, file, UI))).toEqual([]);
  });

  it("page code does not import the host", () => {
    expect(offences(UI, (specifier, file) => resolvesInto(specifier, file, SRC))).toEqual([]);
  });

  it("host code does not import browser-only packages", () => {
    expect(offences(SRC, (specifier) => BROWSER_ONLY.has(packageName(specifier) ?? ""))).toEqual([]);
    expect(offences(SRC, (specifier) => packageName(specifier) === "@softlet/shell")).toEqual([]);
  });

  it("page code does not import Node-only packages or builtins", () => {
    expect(
      offences(UI, (specifier) => specifier.startsWith("node:") || NODE_ONLY.has(packageName(specifier) ?? ""))
    ).toEqual([]);
  });

  it("page code only reaches the shell through its public entry", () => {
    const workspace = offences(UI, (specifier) => {
      const name = packageName(specifier);
      return name !== undefined && name.startsWith("@softlet/") && name !== "@softlet/shell";
    });
    expect(workspace).toEqual([]);
  });
});
