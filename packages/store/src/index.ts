import {
  InMemoryStateStore,
  type AgentState,
  type AppendLogInput,
  type Clock,
  type CreateStateInput,
  type ExecutionLogEntry,
  type IdGenerator,
  type LogFilter,
  type Observer,
  type StateStore
} from "@softlet/kernel";

export * from "./bundle.js";
export * from "./db.js";
export * from "./file-state-store.js";
export * from "./instance.js";
export * from "./migrate.js";
export * from "./trash.js";

/** Raised when a run is touched through the wrong instance's store. */
export class InstanceScopeError extends Error {
  readonly instanceId: string;
  readonly runTenantId: string;

  constructor(instanceId: string, runTenantId: string) {
    super(`state belongs to tenant "${runTenantId}", not instance "${instanceId}"`);
    this.name = "InstanceScopeError";
    this.instanceId = instanceId;
    this.runTenantId = runTenantId;
  }
}

/**
 * Wraps any StateStore and refuses operations whose run belongs to another
 * tenant. Tenant id is the instance id, so "one software instance, one store"
 * is enforced rather than assumed.
 */
export function createScopedStateStore(inner: StateStore, instanceId: string): StateStore {
  function assertTenant(state: AgentState): AgentState {
    if (state.tenantId !== instanceId) {
      throw new InstanceScopeError(instanceId, state.tenantId);
    }
    return state;
  }

  async function loadScoped(runId: string): Promise<AgentState> {
    return assertTenant(await inner.load(runId));
  }

  return {
    async create(input: CreateStateInput): Promise<AgentState> {
      if (input.host.tenantId !== instanceId) {
        throw new InstanceScopeError(instanceId, input.host.tenantId);
      }
      return inner.create(input);
    },

    load: loadScoped,

    async save(state: AgentState): Promise<AgentState> {
      return inner.save(assertTenant(state));
    },

    async appendLog(entry: AppendLogInput): Promise<ExecutionLogEntry> {
      await loadScoped(entry.runId);
      return inner.appendLog(entry);
    },

    async listLog(runId: string): Promise<ExecutionLogEntry[]> {
      await loadScoped(runId);
      return inner.listLog(runId);
    },

    async queryLogs(runId: string, filter: LogFilter): Promise<ExecutionLogEntry[]> {
      await loadScoped(runId);
      return inner.queryLogs(runId, filter);
    },

    async listLogIds(runId: string): Promise<string[]> {
      await loadScoped(runId);
      if (inner.listLogIds !== undefined) {
        return inner.listLogIds(runId);
      }
      return (await inner.listLog(runId)).map((entry) => entry.id);
    }
  };
}

export type InstanceStateStoreOptions = {
  /** The instance this store belongs to. One instance, one store: never share. */
  instanceId: string;
  clock?: Clock;
  idGenerator?: IdGenerator;
  observer?: Observer;
};

/** In-memory variant, kept for tests and for the M0 smoke path. */
export function createInstanceStateStore(options: InstanceStateStoreOptions): StateStore {
  const inner = new InMemoryStateStore({
    clock: options.clock,
    idGenerator: options.idGenerator,
    observer: options.observer
  });
  return createScopedStateStore(inner, options.instanceId);
}
