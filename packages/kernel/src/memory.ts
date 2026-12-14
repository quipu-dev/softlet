// Modified from @agentic-kernel/core 0.9.0: trimmed for this cell (ADR-SSF2QWMF).
/**
 * Memory seam. This cell runs without long-term memory (the host passes
 * `NoopMemory`), so only the interface and the no-op implementation are left;
 * the in-memory/embedding stores, the session extractor and the governor were
 * trimmed away with the rest of the unused kernel (ADR-SSF2QWMF).
 */
import type { MemoryItem } from "./contracts.js";

export type MemoryQuery = {
  tenantId: string;
  workspaceId?: string;
  scope?: string;
  text?: string;
  limit?: number;
};

export type MemoryManager = {
  retrieve(query: MemoryQuery): Promise<MemoryItem[]>;
  write(item: MemoryItem): Promise<void>;
};

export class NoopMemory implements MemoryManager {
  async retrieve(): Promise<MemoryItem[]> {
    return [];
  }

  async write(): Promise<void> {
    return undefined;
  }
}
