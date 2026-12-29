/**
 * Wiring for the tools every cell has: read, write, edit, shell, job, apply.
 *
 * The implementation lives in `tools.ts`; this file only says the host serves
 * it.
 */
import { coreTools } from "../tools.js";
import type { Wiring, WiringContext } from "../wiring.js";

export function mount(ctx: WiringContext): Wiring {
  return { tools: coreTools(ctx) };
}
