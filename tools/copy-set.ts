/**
 * What travels when a cell is copied.
 *
 * A new cell is clean: the software is what git would ship. Ignored paths are,
 * by definition, per-cell scratch — memory, build output, local configuration
 * like `.env` — and a child configures its own. Copying them would leak one
 * machine's state into another and, for a path that is itself a repository,
 * put a gitlink in the child's first commit.
 *
 * Installed dependencies are the caller's decision, not the set's: `keep`
 * names top-level entries to carry anyway. `cell:detach` keeps `node_modules`
 * so the detached copy boots as-is; `cell:new` installs from the lockfile
 * instead of copying a second physical copy of the store (ADR-DSX5WM23).
 *
 * The set is top-level and comes from one `git ls-files` pass, so the ignore
 * stack (`.gitignore`, `.git/info/exclude`, the global excludes file) decides
 * which top-level entries travel without re-implementing git's matcher. A
 * copied top-level source tree still excludes generated subtrees at any depth
 * (`isNestedGeneratedPath`); a top-level dependency tree kept for detach is
 * copied whole, including its nested dependencies.
 */
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";

export type CopySet = {
  /** Top-level names to copy; absent when the source is not a git checkout. */
  allow?: Set<string>;
  /** Top-level names present but not copied, for a visible summary. */
  skipped: string[];
  source: "git" | "fallback";
};

const GENERATED_SEGMENTS = new Set(["node_modules", "dist", ".git", ".softlet"]);

/**
 * A generated tree below a copied top-level entry is not source. A top-level
 * tree named node_modules/dist/.git/.softlet is handled by the caller's own
 * allow/keep/drop decision, so its internals are left alone.
 */
export function isNestedGeneratedPath(relativePath: string): boolean {
  const segments = relativePath.split(/[\\/]/).filter((segment) => segment !== "");
  if (segments.length < 2) return false;
  const first = segments[0];
  if (first !== undefined && GENERATED_SEGMENTS.has(first)) return false;
  return segments.some((segment) => GENERATED_SEGMENTS.has(segment));
}


/** Per-machine state that must never travel in a fallback copy either. */
export function isLocalStateName(name: string): boolean {
  return (
    name === "config.json" ||
    name === "credentials.env" ||
    name === ".env" ||
    (name.startsWith(".env.") && name !== ".env.example") ||
    name === ".stitcher" ||
    name === ".pytest_cache" ||
    name === ".pnpm-store" ||
    name === ".DS_Store"
  );
}

export type CopySetOptions = {
  /** Never copied, whatever git says (history, memory, artifacts). */
  dropped: Iterable<string>;
  /** Copied even though git ignores them (installed dependencies). */
  keep: Iterable<string>;
  /** Extra top-level names to copy, for ignored files a reader really wants. */
  include?: Iterable<string>;
};

/** Decide the top-level copy set for one cell folder. */
export function topLevelCopySet(root: string, options: CopySetOptions): CopySet {
  const dropped = new Set(options.dropped);
  const present = readdirSync(root);
  const tracked = gitTopLevel(root);

  // An empty checkout (no commits yet) is not an authority; keep the file
  // filter that worked before instead of copying nothing.
  if (tracked === undefined || tracked.size === 0) {
    return { skipped: [], source: "fallback" };
  }

  const allow = new Set([...tracked, ...options.keep].filter((entry) => !dropped.has(entry)));
  for (const entry of options.include ?? []) {
    if (!present.includes(entry)) throw new Error(`--include: ${entry} is not in ${root}`);
    allow.add(entry);
  }

  const skipped = present.filter((entry) => !dropped.has(entry) && !allow.has(entry)).sort();
  return { allow, skipped, source: "git" };
}

/** Tracked files plus untracked, non-ignored files, projected to top level. */
function gitTopLevel(root: string): Set<string> | undefined {
  const inside = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  });
  if (inside.status !== 0 || inside.stdout.trim() !== "true") return undefined;

  const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024
  });
  if (listed.status !== 0) return undefined;

  const top = new Set<string>();
  for (const path of listed.stdout.split("\0")) {
    if (path === "") continue;
    top.add(path.split("/")[0] ?? path);
  }
  return top;
}
