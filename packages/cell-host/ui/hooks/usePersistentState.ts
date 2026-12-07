import { useCallback, useState } from "react";

/**
 * State that survives a page reload. The shell reloads itself when the cell
 * rebuilds, so the open panel, the tab and the draft have to live somewhere
 * outside React. Remount with a `key` when the storage key changes.
 */
export function usePersistentState<T>(key: string, initial: T): [T, (value: T | ((previous: T) => T)) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const stored = sessionStorage.getItem(key);
      return stored === null ? initial : (JSON.parse(stored) as T);
    } catch {
      return initial;
    }
  });

  const set = useCallback(
    (next: T | ((previous: T) => T)): void => {
      setValue((previous) => {
        const resolved = typeof next === "function" ? (next as (previous: T) => T)(previous) : next;
        try {
          sessionStorage.setItem(key, JSON.stringify(resolved));
        } catch {
          // private mode: the value still works for this render
        }
        return resolved;
      });
    },
    [key]
  );

  return [value, set];
}
