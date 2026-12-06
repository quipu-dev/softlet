import type {
  AppSettings,
  HistoryEntry,
  InstanceDetail,
  InstanceMeta,
  InstanceSummary,
  Page,
  Row,
  RunSummary,
  SessionRecord
} from "./types.js";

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
  settings: () => request<AppSettings>("/api/settings"),
  instances: () => request<{ instances: InstanceSummary[] }>("/api/instances"),
  createInstance: (name: string) =>
    request<{ instance: InstanceMeta }>("/api/instances", {
      method: "POST",
      body: JSON.stringify({ name })
    }),
  renameInstance: (id: string, name: string) =>
    request<{ instance: InstanceMeta }>(`/api/instances/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ name })
    }),
  deleteInstance: (id: string) =>
    request<{ trashed: string }>(`/api/instances/${id}`, { method: "DELETE" }),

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
  session: (id: string) => request<{ session: { id: string; createdAt: number; records: SessionRecord[] } }>(`/api/instances/${id}/session`),
  history: (id: string) => request<{ history: HistoryEntry[] }>(`/api/instances/${id}/history`),
  restore: (id: string, at: string) =>
    request<{ page: Page; history: HistoryEntry[] }>(`/api/instances/${id}/history/restore`, {
      method: "POST",
      body: JSON.stringify({ at })
    }),

  rows: (id: string, table: string, options: { limit?: number; offset?: number } = {}) => {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.offset !== undefined) query.set("offset", String(options.offset));
    const suffix = query.toString() === "" ? "" : `?${query.toString()}`;
    return request<{ items: Row[]; total: number }>(`/api/instances/${id}/data/${table}${suffix}`);
  },
  insertRow: (id: string, table: string, row: Record<string, unknown>) =>
    request<{ row: Row }>(`/api/instances/${id}/data/${table}`, {
      method: "POST",
      body: JSON.stringify(row)
    }),
  updateRow: (id: string, table: string, rowId: number, values: Record<string, unknown>) =>
    request<{ row: Row }>(`/api/instances/${id}/data/${table}/${rowId}`, {
      method: "PUT",
      body: JSON.stringify(values)
    }),
  deleteRow: (id: string, table: string, rowId: number) =>
    request<{ archived: boolean }>(`/api/instances/${id}/data/${table}/${rowId}`, { method: "DELETE" }),

  exportInstance: async (id: string): Promise<Blob> => {
    const response = await fetch(`/api/instances/${id}/export`);
    if (!response.ok) throw new Error(`export failed: HTTP ${response.status}`);
    return response.blob();
  },
  importInstance: (bundle: unknown, name?: string) =>
    request<{ instance: InstanceMeta }>("/api/instances/import", {
      method: "POST",
      body: JSON.stringify({ bundle, ...(name === undefined ? {} : { name }) })
    })
};
