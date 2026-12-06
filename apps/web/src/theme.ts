import { useEffect, useState } from "react";

export type ThemeMode = "system" | "light" | "dark";

const KEY = "softlet.theme";
const listeners = new Set<(mode: ThemeMode) => void>();

export function readTheme(): ThemeMode {
  const raw = localStorage.getItem(KEY);
  return raw === "light" || raw === "dark" ? raw : "system";
}

function resolve(mode: ThemeMode): "light" | "dark" {
  if (mode !== "system") return mode;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function applyTheme(mode: ThemeMode = readTheme()): void {
  document.documentElement.dataset.theme = resolve(mode);
}

export function writeTheme(mode: ThemeMode): void {
  localStorage.setItem(KEY, mode);
  applyTheme(mode);
  for (const listener of listeners) listener(mode);
}

export function useThemeMode(): ThemeMode {
  const [mode, setMode] = useState<ThemeMode>(readTheme);

  useEffect(() => {
    const listener = (next: ThemeMode) => setMode(next);
    listeners.add(listener);
    applyTheme(mode);

    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onSystem = () => {
      if (readTheme() === "system") applyTheme("system");
    };
    media.addEventListener("change", onSystem);

    return () => {
      listeners.delete(listener);
      media.removeEventListener("change", onSystem);
    };
  }, [mode]);

  return mode;
}
