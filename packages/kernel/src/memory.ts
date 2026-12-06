import type {
  Agent,
  AgentState,
  HostContext,
  JsonObject,
  JsonValue,
  MemoryItem,
  Task
} from "./contracts.js";
import type { Clock, IdGenerator } from "./ids.js";
import { createDefaultClock, createRandomIdGenerator } from "./ids.js";
import {
  agentMemoryScope,
  cloneJsonObject,
  cloneJsonValue,
  cloneMemoryItem
} from "./internal-utils.js";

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

export type MemoryWriteDecision =
  | {
      accepted: true;
      reason: string;
      candidate: MemoryItem;
    }
  | {
      accepted: false;
      reason: string;
      candidate: MemoryItem;
    };

export type MemorySupersedeResult = {
  oldId: string;
  newId: string;
  reason: string;
};

export type MemoryTombstoneResult = {
  id: string;
  reason: string;
};

export type MemoryExplainResult = {
  id: string;
  provenance: string[];
  item?: MemoryItem;
  /** Supersession/tombstone audit, surfaced so the governance trail is observable. */
  supersededBy?: string;
  supersedeReason?: string;
  tombstoneReason?: string;
};

export type LongTermMemoryManager = MemoryManager & {
  proposeWrite(candidate: MemoryItem, sourceEventIds: string[]): Promise<MemoryWriteDecision>;
  supersede(oldId: string, replacement: MemoryItem, reason: string): Promise<MemorySupersedeResult>;
  tombstone(id: string, reason: string): Promise<MemoryTombstoneResult>;
  explain(id: string): Promise<MemoryExplainResult>;
  export(scope: string): Promise<MemoryItem[]>;
};

export type MemoryGovernanceInput = {
  agent: Agent;
  task: Task;
  host: HostContext;
  state: AgentState;
  sourceEventIds?: string[];
};

export type MemorySummarizer = (input: MemoryGovernanceInput) => Promise<string>;

/**
 * Outcome of one round of kernel-driven memory governance. The kernel emits
 * `memory_written` / `memory_write_proposed` events from these so the governance
 * contract (proposeWrite, writePolicy) is actually exercised, not just declared.
 */
export type MemoryGovernanceOutcome =
  | { status: "skipped"; reason: string }
  | { status: "proposed"; item: MemoryItem; reason: string }
  | { status: "written"; item: MemoryItem; reason: string };

export type MemoryGovernor = {
  govern(input: MemoryGovernanceInput): Promise<MemoryGovernanceOutcome>;
};

export type SessionMemoryGovernorOptions = {
  extractor: SessionMemoryExtractor;
  memory: MemoryManager | LongTermMemoryManager;
};

/**
 * Reference `MemoryGovernor`: extracts a session summary, then routes it through
 * the memory backend. `proposal_only` items go through `proposeWrite` when the
 * backend supports it (a rejected proposal stays `proposed`); everything else is
 * written directly. Hosts can replace this with their own governance policy.
 */
export function createSessionMemoryGovernor(options: SessionMemoryGovernorOptions): MemoryGovernor {
  const { extractor, memory } = options;

  return {
    async govern(input: MemoryGovernanceInput): Promise<MemoryGovernanceOutcome> {
      const extraction = await extractor.extract(input);
      if (extraction.status === "skipped") {
        return { status: "skipped", reason: extraction.reason };
      }

      const item = extraction.item;
      if (item.writePolicy === "proposal_only" && hasProposeWrite(memory)) {
        const decision = await memory.proposeWrite(item, item.sourceEventIds ?? []);
        return decision.accepted
          ? { status: "written", item: decision.candidate, reason: decision.reason }
          : { status: "proposed", item: decision.candidate, reason: decision.reason };
      }

      await memory.write(item);
      return { status: "written", item, reason: "agent_write" };
    }
  };
}

function hasProposeWrite(
  memory: MemoryManager | LongTermMemoryManager
): memory is LongTermMemoryManager {
  return typeof (memory as LongTermMemoryManager).proposeWrite === "function";
}

export type SessionMemoryExtractionResult =
  | { status: "skipped"; reason: "below_threshold" | "unsafe_tool_tail" | "empty_summary" }
  | { status: "extracted"; item: MemoryItem };

export type SessionMemoryExtractorOptions = {
  summarize: MemorySummarizer;
  clock?: Clock;
  idGenerator?: IdGenerator;
  minCompletedToolCalls?: number;
  maxContentBytes?: number;
};

export class SessionMemoryExtractor {
  readonly #summarize: MemorySummarizer;
  readonly #clock: Clock;
  readonly #idGenerator: IdGenerator;
  readonly #minCompletedToolCalls: number;
  readonly #maxContentBytes: number;

  constructor(options: SessionMemoryExtractorOptions) {
    this.#summarize = options.summarize;
    this.#clock = options.clock ?? createDefaultClock();
    this.#idGenerator = options.idGenerator ?? createRandomIdGenerator("memory");
    this.#minCompletedToolCalls = Math.max(0, options.minCompletedToolCalls ?? 1);
    this.#maxContentBytes = Math.max(1, options.maxContentBytes ?? 8_000);
  }

  async extract(input: MemoryGovernanceInput): Promise<SessionMemoryExtractionResult> {
    if (hasUnsafeToolTail(input.state)) {
      return { status: "skipped", reason: "unsafe_tool_tail" };
    }

    if (input.state.observations.length < this.#minCompletedToolCalls) {
      return { status: "skipped", reason: "below_threshold" };
    }

    const summary = trimByBytes((await this.#summarize(input)).trim(), this.#maxContentBytes);
    if (summary.length === 0) {
      return { status: "skipped", reason: "empty_summary" };
    }

    const lastObservation = input.state.observations.at(-1);
    const item: MemoryItem = {
      id: this.#idGenerator.nextId(),
      scope: input.agent.memoryScope ?? agentMemoryScope(input.host, input.agent),
      kind: "summary",
      content: summary,
      metadata: {
        channel: "session"
      },
      sourceTaskId: input.task.id,
      sourceObservationId: lastObservation?.id,
      sourceEventIds: [...(input.sourceEventIds ?? [])],
      visibility: input.host.workspaceId === undefined ? "private" : "project",
      confidence: 0.5,
      writePolicy: "proposal_only",
      createdAt: this.#clock.now()
    };

    return { status: "extracted", item };
  }
}

export type CompactBoundary = {
  runId: string;
  sourceEventIds: string[];
  sourceMessageIds: string[];
  sourceActionIds: string[];
  sourceObservationIds: string[];
};

export type ContextCompactionResult =
  | {
      status: "skipped";
      reason:
        | "below_threshold"
        | "compaction_already_active"
        | "compaction_circuit_open"
        | "empty_summary";
    }
  | { status: "compacted"; summary: string; boundary: CompactBoundary };

export type ContextCompactorOptions = {
  summarize: MemorySummarizer;
  minMessages?: number;
  minActions?: number;
  maxConsecutiveFailures?: number;
  maxSummaryBytes?: number;
};

export class ContextCompactor {
  readonly #summarize: MemorySummarizer;
  readonly #minMessages: number;
  readonly #minActions: number;
  readonly #maxConsecutiveFailures: number;
  readonly #maxSummaryBytes: number;

  constructor(options: ContextCompactorOptions) {
    this.#summarize = options.summarize;
    this.#minMessages = Math.max(0, options.minMessages ?? 20);
    this.#minActions = Math.max(0, options.minActions ?? 0);
    this.#maxConsecutiveFailures = Math.max(1, options.maxConsecutiveFailures ?? 3);
    this.#maxSummaryBytes = Math.max(1, options.maxSummaryBytes ?? 12_000);
  }

  async compact(input: MemoryGovernanceInput): Promise<ContextCompactionResult> {
    if (input.state.variables.__compactionActive === true) {
      return { status: "skipped", reason: "compaction_already_active" };
    }

    const failures = numberVariable(input.state.variables.__compactionFailures);
    if (failures >= this.#maxConsecutiveFailures) {
      return { status: "skipped", reason: "compaction_circuit_open" };
    }

    if (
      input.state.messages.length < this.#minMessages &&
      input.state.actions.length < this.#minActions
    ) {
      return { status: "skipped", reason: "below_threshold" };
    }

    const summary = trimByBytes((await this.#summarize(input)).trim(), this.#maxSummaryBytes);
    if (summary.length === 0) {
      return { status: "skipped", reason: "empty_summary" };
    }

    return {
      status: "compacted",
      summary,
      boundary: {
        runId: input.state.runId,
        sourceEventIds: [...(input.sourceEventIds ?? [])],
        sourceMessageIds: input.state.messages.map((message) => message.id),
        sourceActionIds: input.state.actions.map((action) => action.id),
        sourceObservationIds: input.state.observations.map((observation) => observation.id)
      }
    };
  }
}

export class NoopMemory implements MemoryManager {
  async retrieve(): Promise<MemoryItem[]> {
    return [];
  }

  async write(): Promise<void> {
    return undefined;
  }
}

export class InMemoryMemory implements MemoryManager {
  readonly #items = new Map<string, MemoryItem>();

  async retrieve(query: MemoryQuery): Promise<MemoryItem[]> {
    const limit = boundedLimit(query.limit ?? 10);
    const tenantWorkspacePrefix = memoryScopePrefix(query.tenantId, query.workspaceId);
    const scopePrefix = query.scope ?? tenantWorkspacePrefix;
    const terms = queryTerms(query.text);

    // Relevance ranking, not substring containment: score each in-scope item by
    // how many query terms appear in its content (so a question retrieves a fact
    // that shares words). Preferences are standing instructions, so they always
    // surface. With no query terms, everything in scope is equally relevant.
    const scored = [...this.#items.values()]
      .filter((item) => isWithinScope(item.scope, tenantWorkspacePrefix))
      .filter((item) => isWithinScope(item.scope, scopePrefix))
      .map((item) => ({ item, relevance: relevanceScore(item, terms) }))
      .filter((entry) => entry.relevance > 0);

    scored.sort(
      (a, b) =>
        b.relevance - a.relevance ||
        (b.item.score ?? 0) - (a.item.score ?? 0) ||
        b.item.createdAt.localeCompare(a.item.createdAt)
    );

    return scored.slice(0, limit).map((entry) => cloneMemoryItem(entry.item));
  }

  async write(item: MemoryItem): Promise<void> {
    this.#items.set(memoryKey(item), cloneMemoryItem(item));
  }
}

/** Injected text embedder — no embedding model is bundled (host provides one). */
export type Embedder = (text: string) => Promise<number[]> | number[];

export type EmbeddingMemoryOptions = {
  embed: Embedder;
};

/**
 * Semantic reference `MemoryManager`: ranks in-scope items by cosine similarity
 * between the query embedding and each item's content embedding. The embedder is
 * INJECTED (like `TextGenerator`/`fetch`) so no model is bundled — works in any
 * runtime. A query with no text falls back to score/recency ranking. For always-on
 * standing preferences, prefer `seedMemory` or `InMemoryMemory`; this ranks purely
 * by semantic relevance.
 */
export class EmbeddingMemory implements MemoryManager {
  readonly #items = new Map<string, { item: MemoryItem; embedding: number[] }>();
  readonly #embed: Embedder;

  constructor(options: EmbeddingMemoryOptions) {
    this.#embed = options.embed;
  }

  async retrieve(query: MemoryQuery): Promise<MemoryItem[]> {
    const limit = boundedLimit(query.limit ?? 10);
    const tenantWorkspacePrefix = memoryScopePrefix(query.tenantId, query.workspaceId);
    const scopePrefix = query.scope ?? tenantWorkspacePrefix;
    const inScope = [...this.#items.values()].filter(
      (entry) =>
        isWithinScope(entry.item.scope, tenantWorkspacePrefix) &&
        isWithinScope(entry.item.scope, scopePrefix)
    );

    const text = query.text?.trim();
    if (text === undefined || text.length === 0) {
      return inScope
        .sort(
          (a, b) =>
            (b.item.score ?? 0) - (a.item.score ?? 0) ||
            b.item.createdAt.localeCompare(a.item.createdAt)
        )
        .slice(0, limit)
        .map((entry) => cloneMemoryItem(entry.item));
    }

    const queryEmbedding = await this.#embed(text);
    return inScope
      .map((entry) => ({ entry, sim: cosineSimilarity(queryEmbedding, entry.embedding) }))
      .sort(
        (a, b) =>
          b.sim - a.sim ||
          (b.entry.item.score ?? 0) - (a.entry.item.score ?? 0) ||
          b.entry.item.createdAt.localeCompare(a.entry.item.createdAt)
      )
      .slice(0, limit)
      .map((ranked) => cloneMemoryItem(ranked.entry.item));
  }

  async write(item: MemoryItem): Promise<void> {
    const embedding = await this.#embed(item.content);
    this.#items.set(memoryKey(item), { item: cloneMemoryItem(item), embedding });
  }
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i]! * b[i]!;
    normA += a[i]! * a[i]!;
    normB += b[i]! * b[i]!;
  }
  if (normA === 0 || normB === 0) {
    return 0;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

const MEMORY_STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "is",
  "are",
  "was",
  "were",
  "of",
  "to",
  "in",
  "on",
  "and",
  "or",
  "for",
  "with",
  "what",
  "which",
  "who",
  "whom",
  "this",
  "that",
  "it",
  "as",
  "at",
  "by"
]);

/** Tokenize a query into lowercase content terms (>= 3 chars, non-stopword). */
function queryTerms(text: string | undefined): string[] {
  if (text === undefined) {
    return [];
  }
  const seen = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length >= 3 && !MEMORY_STOPWORDS.has(raw)) {
      seen.add(raw);
    }
  }
  return [...seen];
}

/**
 * Relevance of an item to the query terms. No terms → everything is relevant (1).
 * Otherwise: the fraction of query terms present in the content. Preferences are
 * standing instructions, so they are always retained with at least a small floor.
 */
function relevanceScore(item: MemoryItem, terms: string[]): number {
  if (terms.length === 0) {
    return 1;
  }
  const content = item.content.toLowerCase();
  const matched = terms.filter((term) => content.includes(term)).length;
  const overlap = matched / terms.length;
  return item.kind === "preference" ? Math.max(overlap, 0.01) : overlap;
}

function boundedLimit(limit: number): number {
  if (!Number.isFinite(limit)) {
    return 0;
  }

  return Math.max(0, Math.floor(limit));
}

function memoryScopePrefix(tenantId: string, workspaceId?: string): string {
  return workspaceId ? `${tenantId}/${workspaceId}` : tenantId;
}

function isWithinScope(scope: string, prefix: string): boolean {
  return scope === prefix || scope.startsWith(`${prefix}/`);
}

function memoryKey(item: MemoryItem): string {
  return `${item.scope}\0${item.id}`;
}

function hasUnsafeToolTail(state: AgentState): boolean {
  const lastAction = state.actions.at(-1);
  if (lastAction?.type !== "tool_call") {
    return false;
  }

  return !state.observations.some((observation) => observation.actionId === lastAction.id);
}

function numberVariable(value: JsonValue | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function trimByBytes(value: string, maxBytes: number): string {
  // Encode once and cut at the byte budget; a code point truncated by the cut
  // decodes to a single trailing U+FFFD, which is dropped.
  const encoded = new TextEncoder().encode(value);
  if (encoded.byteLength <= maxBytes) {
    return value;
  }
  const decoded = new TextDecoder().decode(encoded.slice(0, maxBytes));
  return decoded.endsWith("�") ? decoded.slice(0, -1) : decoded;
}
