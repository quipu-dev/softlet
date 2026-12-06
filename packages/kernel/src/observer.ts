import type { AgentEvent } from "./contracts.js";

export type Observer = {
  emit(event: AgentEvent): Promise<void>;
  batchEmit?(events: AgentEvent[]): Promise<void>;
};

function cloneEvent(event: AgentEvent): AgentEvent {
  return structuredClone(event);
}

export class NoopObserver implements Observer {
  async emit(_event: AgentEvent): Promise<void> {
    return Promise.resolve();
  }
}

export class InMemoryObserver implements Observer {
  readonly #events: AgentEvent[] = [];

  get events(): AgentEvent[] {
    return this.#events.map(cloneEvent);
  }

  async emit(event: AgentEvent): Promise<void> {
    this.#events.push(cloneEvent(event));
  }

  async batchEmit(events: AgentEvent[]): Promise<void> {
    for (const event of events) {
      this.#events.push(cloneEvent(event));
    }
  }
}

export class ConsoleObserver implements Observer {
  async emit(event: AgentEvent): Promise<void> {
    console.info(JSON.stringify(event));
  }

  async batchEmit(events: AgentEvent[]): Promise<void> {
    for (const event of events) {
      console.info(JSON.stringify(event));
    }
  }
}

export class StreamingObserver implements Observer, AsyncIterable<AgentEvent> {
  readonly #queue: AgentEvent[] = [];
  #resolve?: (value: IteratorResult<AgentEvent>) => void;
  #done = false;

  async emit(event: AgentEvent): Promise<void> {
    if (this.#done) return;

    if (this.#resolve) {
      this.#resolve({ value: cloneEvent(event), done: false });
      this.#resolve = undefined;
    } else {
      this.#queue.push(cloneEvent(event));
    }
  }

  async batchEmit(events: AgentEvent[]): Promise<void> {
    for (const event of events) {
      await this.emit(event);
    }
  }

  complete(): void {
    this.#done = true;
    if (this.#resolve) {
      this.#resolve({ value: undefined as any, done: true });
      this.#resolve = undefined;
    }
  }

  async next(): Promise<IteratorResult<AgentEvent>> {
    if (this.#queue.length > 0) {
      return { value: this.#queue.shift()!, done: false };
    }

    if (this.#done) {
      return { value: undefined as any, done: true };
    }

    return new Promise((resolve) => {
      this.#resolve = resolve;
    });
  }

  [Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
    return this;
  }
}

export class CompositeObserver implements Observer {
  constructor(private readonly observers: Observer[]) {}

  async emit(event: AgentEvent): Promise<void> {
    await Promise.all(this.observers.map((o) => o.emit(event)));
  }

  async batchEmit(events: AgentEvent[]): Promise<void> {
    await Promise.all(
      this.observers.map((o) => (o.batchEmit ? o.batchEmit(events) : this.#emitAll(o, events)))
    );
  }

  async #emitAll(observer: Observer, events: AgentEvent[]): Promise<void> {
    for (const event of events) {
      await observer.emit(event);
    }
  }
}
