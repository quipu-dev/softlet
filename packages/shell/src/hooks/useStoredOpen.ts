import { useCallback, useState } from "react";

/**
 * The reader's fold choice for one process block or row.
 *
 * It survives an in-place update (sessionStorage, keyed by session + turn +
 * block + row positions) so an open transcript stays open across a rebuild;
 * absence means "follow the lifecycle default", which is what a fresh turn
 * wants. Writing happens only when the reader clicks.
 */
const KEY = "cell.view.open";

function read(): Record<string, boolean> {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (raw === null) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, boolean>)
      : {};
  } catch {
    return {};
  }
}

function write(map: Record<string, boolean>): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(map));
  } catch {
    // private mode: the fold works for this page, it just will not survive
  }
}

export function useStoredOpen(key: string): [boolean | undefined, (next: boolean) => void] {
  const [value, setValue] = useState<boolean | undefined>(() => read()[key]);
  const set = useCallback(
    (next: boolean) => {
      setValue(next);
      const map = read();
      map[key] = next;
      write(map);
    },
    [key]
  );
  return [value, set];
}
