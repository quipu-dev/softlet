/**
 * Internal shared helpers for JSON-value cloning, memory-item snapshots, and
 * plain-object checks. Not part of the public API (not exported from index) —
 * consolidates identical copies that lived in context/memory/tools.
 */

import type { Agent, HostContext, JsonObject, JsonValue, MemoryItem } from "./contracts.js";

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);

  return prototype === Object.prototype || prototype === null;
}

export function cloneJsonValue(value: JsonValue): JsonValue {
  if (Array.isArray(value)) {
    return value.map(cloneJsonValue);
  }

  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [key, cloneJsonValue(nested)])
    );
  }

  return value;
}

export function cloneJsonObject(value: JsonObject): JsonObject {
  return cloneJsonValue(value) as JsonObject;
}

export function cloneMemoryItem(item: MemoryItem): MemoryItem {
  const cloned: MemoryItem = {
    id: item.id,
    scope: item.scope,
    kind: item.kind,
    content: item.content,
    createdAt: item.createdAt
  };

  if (item.metadata !== undefined) {
    cloned.metadata = cloneJsonObject(item.metadata);
  }

  if (item.sourceTaskId !== undefined) {
    cloned.sourceTaskId = item.sourceTaskId;
  }

  if (item.sourceObservationId !== undefined) {
    cloned.sourceObservationId = item.sourceObservationId;
  }

  if (item.sourceEventIds !== undefined) {
    cloned.sourceEventIds = [...item.sourceEventIds];
  }

  if (item.visibility !== undefined) {
    cloned.visibility = item.visibility;
  }

  if (item.confidence !== undefined) {
    cloned.confidence = item.confidence;
  }

  if (item.writePolicy !== undefined) {
    cloned.writePolicy = item.writePolicy;
  }

  if (item.embeddingRef !== undefined) {
    cloned.embeddingRef = item.embeddingRef;
  }

  if (item.supersedes !== undefined) {
    cloned.supersedes = item.supersedes;
  }

  if (item.expiresAt !== undefined) {
    cloned.expiresAt = item.expiresAt;
  }

  if (item.tombstonedAt !== undefined) {
    cloned.tombstonedAt = item.tombstonedAt;
  }

  if (item.score !== undefined) {
    cloned.score = item.score;
  }

  return cloned;
}

export function agentMemoryScope(host: HostContext, agent: Agent): string {
  return [host.tenantId, host.workspaceId, agent.id].filter(Boolean).join("/");
}
