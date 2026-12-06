import type { InstanceDetail, InstanceMeta, Row, RunSummary } from "./types.js";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) }
  });

  const text = await response.text();
  const body: unknown = text === "" ? undefined : JSON.parse(text);

  if (!response.ok) {
    const message =
      typeof body === "object" && body !== null && "error" in body
        ? String((body as { error: unknown }).error)
        : `HTTP ${response.status}`;
    throw new Error(message);
  }

  return body as T;
}

export const api = {
  health: () => request<{ ok: boolean; kind: string; model?: string }>("/health"),
  instances: () => request<{ instances: InstanceMeta[] }>("/api/instances"),
  createInstance: (name: string) =>
    request<{ instance: InstanceMeta }>("/api/instances", {
      method: "POST",
      body: JSON.stringify({ name })
    }),
  detail: (id: string) => request<InstanceDetail>(`/api/instances/${id}`),
  message: (id: string, text: string) =>
    request<RunSummary>(`/api/instances/${id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text })
    }),
  approve: (id: string, runId: string, decision: "approved" | "rejected") =>
    request<RunSummary>(`/api/instances/${id}/approvals`, {
      method: "POST",
      body: JSON.stringify({ runId, decision })
    }),
  rows: (id: string, table: string) =>
    request<{ items: Row[]; total: number }>(`/api/instances/${id}/data/${table}`),
  insertRow: (id: string, table: string, row: Record<string, unknown>) =>
    request<{ row: Row }>(`/api/instances/${id}/data/${table}`, {
      method: "POST",
      body: JSON.stringify(row)
    })
};
