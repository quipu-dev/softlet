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

export function createIncrementingIdGenerator(prefix = "id"): IdGenerator {
  let next = 1;

  return {
    nextId: () => `${prefix}-${next++}`
  };
}
