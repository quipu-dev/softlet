// Modified from @agentic-kernel/core 0.9.0: trimmed for this cell (ADR-SSF2QWMF).
/**
 * The observer seam: run events leave the engine here. The host passes one per
 * run (the cell turns it into transcript rows); with no observer the engine
 * still records the events, it just doesn't emit them. The in-memory, console
 * and streaming observers were trimmed away (ADR-SSF2QWMF).
 */
import type { AgentEvent } from "./contracts.js";

export type Observer = {
  emit(event: AgentEvent): Promise<void>;
  batchEmit?(events: AgentEvent[]): Promise<void>;
};

export class NoopObserver implements Observer {
  async emit(_event: AgentEvent): Promise<void> {
    return Promise.resolve();
  }
}
