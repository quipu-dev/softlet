import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The kernel does not hand its `AbortSignal` to planners, but a stopped run
 * must also stop the model call. The runner wraps each run in this storage and
 * the planner reads it before calling the provider.
 *
 * Node-only on purpose: the planner runs in the host process, never in the
 * browser.
 */
export const runSignal = new AsyncLocalStorage<AbortSignal | undefined>();

export function withRunSignal<T>(signal: AbortSignal | undefined, fn: () => T): T {
  return runSignal.run(signal, fn);
}

export function currentRunSignal(): AbortSignal | undefined {
  return runSignal.getStore();
}
