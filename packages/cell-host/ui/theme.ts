import type { Theme } from "@softlet/shell";

const STORAGE_KEY = "cell.theme";

/** Read the saved document theme; an unreadable store means the dark default. */
export function readTheme(): Theme {
  try {
    return localStorage.getItem(STORAGE_KEY) === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

/** Apply the theme to the document before the first paint. */
export function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
}

/** Persist the reader's choice; private mode still works for this page. */
export function saveTheme(theme: Theme): void {
  try {
    localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    // Private mode: the state still works for this page.
  }
}
