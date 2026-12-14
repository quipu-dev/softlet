// Modified from @agentic-kernel/core 0.9.0: trimmed for this cell (ADR-SSF2QWMF).
// Use the cross-platform Web Crypto global (available in browsers, MV3 service
// workers, and Node 20+) rather than node:crypto, so the kernel runs unchanged
// in browser/extension hosts as well as on the server.

export type Clock = {
  now(): string;
};

export type IdGenerator = {
  nextId(): string;
};

export function createDefaultClock(): Clock {
  return {
    now: () => new Date().toISOString()
  };
}

export function createRandomIdGenerator(prefix = "id"): IdGenerator {
  return {
    nextId: () => `${prefix}-${globalThis.crypto.randomUUID()}`
  };
}

