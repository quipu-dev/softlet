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
 * dock, theme) and everything the host owns (sessions, transcript, jobs,
 * config — the fresh page refetches it). What does not survive: transient
 * DOM state (scroll offset, focus) and in-memory refs — which is why a turn
 * still streaming is a safe point the page waits for instead of interrupting.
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

function loadStyle(href: string): Promise<HTMLLinkElement> {
  const current = [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].find((link) => {
    try {
      return new URL(link.href).pathname === href;
    } catch {
      return false;
    }
  });
  if (current !== undefined) return Promise.resolve(current);
  return new Promise((done) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      done(link);
    };
    link.addEventListener("load", finish, { once: true });
    link.addEventListener("error", finish, { once: true });
    document.head.appendChild(link);
    setTimeout(finish, 2000);
  });
}

/** Replace the page's stylesheets with the new generation's, keeping the DOM stable. */
async function swapStyles(files: string[]): Promise<void> {
  if (files.length === 0) return;
  const previous = [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')];
  const next = await Promise.all(files.map((href) => loadStyle(href)));
  for (const link of previous) {
    if (!next.includes(link)) link.remove();
  }
  for (const link of next) {
    if (!link.isConnected) document.head.appendChild(link);
  }
}

/**
 * Update this page to whatever the host is serving now.
 *
 * Returns how it went: `hot` means the new entry chunk mounted itself here,
 * `reload` means a normal refresh was needed (and was started), `none` means
 * the page is already current.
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
  await swapStyles(next.css ?? []);
  // A content hash in the chunk name makes this a new URL, hence a new module.
  await import(/* @vite-ignore */ `${next.entry}?r=${next.revision}`);
  host.assets = next;
  return "hot";
}
