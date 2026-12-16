/**
 * In-place page updates, in the spirit of Vite's HMR.
 *
 * The host builds the page into one entry chunk plus a stable vendor chunk
 * (React and every dependency), and publishes both through `/api/ui`. A page
 * that hears about a new generation imports the new entry chunk — module
 * URLs are content-hashed, so it is a fresh module graph — and that chunk's
 * `mountPage` swaps its `App` into the root the current page created. Both
 * chunks import the same vendor URL, hence one React instance, hence a normal
 * re-render instead of a reload.
 *
 * What survives a swap: everything in `sessionStorage` (draft, panel, tab,
 * dock, theme), the last rendered page data (`page-cache.ts` seeds the new
 * App so the floating shell and transcript render on its first commit instead
 * of an empty frame), and everything the host owns. What does not survive:
 * transient DOM state (scroll offset, focus) and in-memory refs — which is why
 * a turn still streaming is a safe point the page waits for instead of
 * interrupting.
 *
 * If the vendor chunk itself changed (a dependency upgrade), the new entry
 * would bundle a second React; `updateMode` answers `reload` and the page
 * falls back to a normal refresh.
 */
import { createElement, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { UiAssets } from "./api.js";
import { updateMode, type UpdateMode } from "./update-mode.js";

export { updateMode, type UpdateMode };

export type PageHost = {
  root: Root;
  mount: (component: ComponentType) => void;
  /** The assets this page is running; the baseline `updateMode` compares against. */
  assets?: UiAssets;
};

const GLOBAL_KEY = "__cellPageHost";

function globals(): Record<string, unknown> {
  return globalThis as unknown as Record<string, unknown>;
}

export function pageHost(): PageHost | undefined {
  return globals()[GLOBAL_KEY] as PageHost | undefined;
}

/** Called by every entry chunk: the first creates the root, a fresh one swaps its App in. */
export function mountPage(component: ComponentType, container: Element | null): void {
  if (container === null) throw new Error("missing #root");
  const existing = pageHost();
  if (existing !== undefined) {
    // A freshly imported entry chunk replaces the component tree in place.
    // React reconciles old App (type A) against new App (type B) as a
    // remount of App only; the root and the shared vendor React stay.
    existing.mount(component);
    return;
  }
  const root = createRoot(container);
  const host: PageHost = { root, mount: (next) => root.render(createElement(next)) };
  globals()[GLOBAL_KEY] = host;
  host.mount(component);
}

/** Remember which assets this page was served from (the first answer wins). */
export function recordAssets(assets: UiAssets): void {
  const host = pageHost();
  if (host !== undefined && host.assets === undefined) host.assets = assets;
}

/**
 * A stylesheet for the next generation, loaded but not yet applied: `media`
 * stays `not all` until the new entry chunk has mounted, so a failed import
 * leaves the page on its old styles and its old code instead of a mix.
 */
function prepareStyle(href: string): Promise<HTMLLinkElement> {
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = href;
  link.media = "not all";
  document.head.appendChild(link);
  return new Promise((done) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      done(link);
    };
    link.addEventListener("load", finish, { once: true });
    link.addEventListener("error", finish, { once: true });
    setTimeout(finish, 2000);
  });
}

/**
 * Update this page to whatever the host is serving now.
 *
 * Returns how it went: `hot` means the new entry chunk mounted itself here,
 * `reload` means a normal refresh was needed (and was started), `none` means
 * the page is already current. An in-place update is atomic: the new
 * stylesheets are loaded but inert, the new chunk is imported (content-hashed
 * URLs make it a fresh module graph), and only then are the styles swapped. A
 * failed import leaves the current page untouched for the next attempt.
 */
export async function hotUpdate(fetchAssets: () => Promise<UiAssets>): Promise<UpdateMode> {
  const host = pageHost();
  if (host === undefined) {
    window.location.reload();
    return "reload";
  }
  let next: UiAssets;
  try {
    next = await fetchAssets();
  } catch {
    return "none";
  }
  if (host.assets === undefined) {
    // No baseline yet: this page already runs what the host points at.
    host.assets = next;
    return "none";
  }
  const mode = updateMode(host.assets, next);
  if (mode === "reload") {
    window.location.reload();
    return "reload";
  }
  if (mode === "none") return "none";
  const entry = next.entry;
  if (entry === undefined) return "none";
  // A stylesheet-only change leaves the page code alone: swapping the links is
  // the whole update, and an already-mounted App keeps its in-memory state.
  const codeChanged = entry !== host.assets.entry;
  const previous = [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')];
  const prepared = await Promise.all((next.css ?? []).map((href) => prepareStyle(href)));
  try {
    if (codeChanged) {
      // A content hash in the chunk name makes this a new URL, hence a new module —
      // except when the hash repeats (an edit reverted, a build rolled back): the
      // browser maps ES modules by URL, so a URL this document already evaluated
      // returns the old module without running `mountPage` again. The per-update
      // query keeps the entry a fresh instance every time; the vendor chunk keeps
      // its plain URL, so React stays the same instance.
      const bust = `v=${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      await import(/* @vite-ignore */ `${entry}${entry.includes("?") ? "&" : "?"}${bust}`);
    }
  } catch (error) {
    for (const link of prepared) link.remove();
    throw error;
  }
  for (const link of prepared) link.media = "all";
  if (prepared.length > 0) {
    for (const link of previous) {
      if (!prepared.includes(link)) link.remove();
    }
  }
  host.assets = next;
  return "hot";
}
