/**
 * The shell package's boundary, as a test.
 *
 * The shell may depend on React and on itself; everything else is the page's
 * job. Its stylesheet may consume the page's design tokens but must not define
 * a palette: the page owns the document theme, and a shell that shipped its own
 * light/dark values would fight it.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL(".", import.meta.url));
const TOKENS = fileURLToPath(new URL("../../cell-host/ui/tokens.css", import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

function definedTokens(css: string): Set<string> {
  return new Set([...css.matchAll(/--([a-z0-9-]+)\s*:/gi)].map((match) => `--${match[1]}`));
}

describe("shell boundary", () => {
  it("imports nothing from the page", () => {
    const offenders = sourceFiles(SRC).flatMap((file) => {
      const text = readFileSync(file, "utf8");
      const imports = [...text.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1] ?? "");
      return imports
        .filter(
          (specifier) =>
            specifier.startsWith("@softlet/cell-host") ||
            specifier === "../api.js" ||
            specifier === "../App.js" ||
            specifier === "../theme.js" ||
            specifier.endsWith("styles.css") ||
            specifier.endsWith("tokens.css") ||
            specifier.endsWith("stage.css")
        )
        .map((specifier) => `${file}: ${specifier}`);
    });
    expect(offenders).toEqual([]);
  });

  it("consumes only tokens the page defines", () => {
    const shell = readFileSync(new URL("./shell.css", import.meta.url), "utf8");
    const tokens = definedTokens(readFileSync(TOKENS, "utf8"));
    // The dock geometry is written inline by `dockStyle`, not by a stylesheet.
    const used = [...shell.matchAll(/var\((--[a-z0-9-]+)\)/gi)]
      .map((match) => match[1] ?? "")
      .filter((name) => !name.startsWith("--cell-"));
    expect([...new Set(used)].filter((name) => !tokens.has(name))).toEqual([]);
  });

  it("defines no palette of its own", () => {
    const shell = readFileSync(new URL("./shell.css", import.meta.url), "utf8");
    expect(shell).not.toMatch(/^:root\s*\{/m);
    expect(definedTokens(shell).size).toBe(0);
  });
});
