import type {
  AppSettings,
  StreamFrame,
  TrashEntry,
  VersionState,
  InstanceDetail,
  InstanceMeta,
  InstanceSummary,
  ModelConfig,
  ModelProfile,
  ModelTestResult,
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
  saveModel: (profile: ModelProfile) =>
    request<{ model: ModelConfig }>("/api/settings/model", {
      method: "PUT",
      body: JSON.stringify({ profile })
    }),
  testModel: (profile?: ModelProfile) =>
    request<ModelTestResult>("/api/settings/model/test", {
      method: "POST",
      body: JSON.stringify(profile === undefined ? {} : { profile })
    }),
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
  streamMessage: async (
    id: string,
    text: string,
    handlers: { onRecord: (record: SessionRecord) => void },
    signal: AbortSignal
  ): Promise<Omit<RunSummary, "events">> => {
    const response = await fetch(`/api/instances/${id}/messages/stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
      signal
    });

    if (!response.ok) {
      const raw = await response.text();
      let message = `HTTP ${response.status}`;
      try {
        const parsed = JSON.parse(raw) as { error?: unknown };
        if (typeof parsed.error === "string") message = parsed.error;
      } catch {
        if (raw !== "") message = raw;
      }
      throw new Error(message);
    }
    if (response.body === null) throw new Error("stream has no body");

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let split = buffer.indexOf("\n\n");
      while (split >= 0) {
        const chunk = buffer.slice(0, split);
        buffer = buffer.slice(split + 2);
        split = buffer.indexOf("\n\n");

        for (const line of chunk.split("\n")) {
          if (!line.startsWith("data: ")) continue;
          const frame = JSON.parse(line.slice("data: ".length)) as StreamFrame;
          if (frame.type === "record") handlers.onRecord(frame.record);
          else if (frame.type === "error") throw new Error(frame.message);
          else if (frame.type === "done") return frame.summary;
        }
      }
    }

    throw new Error("stream ended without a result");
  },
  stop: (id: string) =>
    request<{ stopped: boolean }>(`/api/instances/${id}/messages/stop`, { method: "POST" }),
  session: (id: string, after = 0) =>
    request<{
      session: { id: string; createdAt: number; records: SessionRecord[] };
      running: boolean;
    }>(`/api/instances/${id}/session${after > 0 ? `?after=${after}` : ""}`),
  checkout: (id: string, seq: number) =>
    request<{ page: Page; versions: VersionState }>(`/api/instances/${id}/history/checkout`, {
      method: "POST",
      body: JSON.stringify({ seq })
    }),
  trash: () => request<{ entries: TrashEntry[] }>("/api/trash/entries"),
  restoreTrash: (name: string) =>
    request<{ instance: InstanceMeta }>(`/api/trash/${name}/restore`, { method: "POST" }),
  purgeTrash: (name: string) => request<{ purged: boolean }>(`/api/trash/${name}`, { method: "DELETE" }),

  rows: (
    id: string,
    table: string,
    options: { limit?: number; offset?: number; includeArchived?: boolean } = {}
  ) => {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.offset !== undefined) query.set("offset", String(options.offset));
    if (options.includeArchived === true) query.set("includeArchived", "true");
    const suffix = query.toString() === "" ? "" : `?${query.toString()}`;
    return request<{ items: Row[]; total: number; archived: number }>(
      `/api/instances/${id}/data/${table}${suffix}`
    );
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
  restoreRow: (id: string, table: string, rowId: number) =>
    request<{ restored: boolean }>(`/api/instances/${id}/data/${table}/${rowId}/restore`, {
      method: "POST"
    }),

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
