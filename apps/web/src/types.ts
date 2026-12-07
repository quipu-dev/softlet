export type FieldKind = "number" | "text" | "datetime" | "boolean";
export type Aggregate = "sum" | "count" | "avg";

export type FormBlock = {
  type: "form";
  title: string;
  table: string;
  submitLabel: string;
  fields: { name: string; label: string; kind: FieldKind; required?: boolean }[];
};

export type TableBlock = {
  type: "table";
  title: string;
  table: string;
  pageSize: number;
  columns: { name: string; label: string }[];
};

export type ChartBlock = {
  type: "chart";
  title: string;
  table: string;
  chartType: "bar" | "line";
  xField: string;
  yField: string;
  aggregate: Aggregate;
  rangeDays: number;
};

export type StatBlock = {
  type: "stat";
  title: string;
  table: string;
  aggregate: Aggregate;
  field: string;
  rangeDays: number;
};

export type Block = FormBlock | TableBlock | ChartBlock | StatBlock;

export type Page = { version: number; title: string; blocks: Block[] };

export type InstanceMeta = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  schemaVersion: number;
  formatVersion: number;
  lastActivityAt?: string;
};

export type InstanceSummary = InstanceMeta & {
  title: string;
  blocks: number;
  tables: number;
  rows: number;
  records: number;
};

export type Row = Record<string, unknown> & { id: number };

export type SessionRecord = {
  type: string;
  seq: number;
  time: number;
  data: Record<string, unknown>;
  eventId?: string;
};

export type VersionEntry = {
  seq: number;
  at: string;
  reason: string;
  title: string;
  blocks: number;
  tables: Record<string, string[]>;
};

export type VersionState = {
  nextSeq: number;
  cursor: number;
  entries: VersionEntry[];
};

export type TrashEntry = {
  name: string;
  meta: InstanceMeta;
};

export type TableInfo = {
  table: string;
  columns: { name: string; kind: string }[];
  rows: number;
};

export type RunSummary = {
  runId: string;
  status:
    | "completed"
    | "stopped"
    | "failed"
    | "waiting_for_user"
    | "waiting_for_approval"
    | "waiting_for_schedule"
    | "step_completed";
  steps: number;
  output?: string;
  error?: string;
  approval?: {
    id: string;
    toolName?: string;
    risk?: "read" | "write" | "destructive";
    arguments?: unknown;
    reason?: string;
  };
  events: { type: string; payload?: unknown }[];
};

export type InstanceDetail = {
  instance: InstanceMeta;
  page: Page;
  tables: TableInfo[];
  versions: VersionState;
  /** True while the host is still running a turn for this instance. */
  running: boolean;
  session: { id: string; createdAt: number; records: SessionRecord[] };
};

export type AppSettings = {
  home: string;
  planner: { kind: "ai" | "script"; model?: string; source?: string };
  versions: Record<string, string | number>;
  instances: string[];
};

export type StreamFrame =
  | { v: 1; type: "start"; runId: string }
  | { v: 1; type: "text"; text: string }
  | { v: 1; type: "thinking"; text: string }
  | {
      v: 1;
      type: "tool";
      phase: "start" | "end";
      name?: string;
      id?: string;
      ok?: boolean;
      error?: string;
    }
  | { v: 1; type: "done"; summary: Omit<RunSummary, "events"> }
  | { v: 1; type: "error"; message: string };

export type StreamTool = { id?: string; name?: string; phase: "start" | "end"; ok?: boolean; error?: string };

export type StreamState = {
  text: string;
  thinking: string;
  tools: StreamTool[];
  status: "running" | "done" | "error";
  runId?: string;
  error?: string;
};
