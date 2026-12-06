import { useEffect, useState } from "react";
import { api } from "./api.js";
import type { Block, ChartBlock, FormBlock, Row, StatBlock, TableBlock } from "./types.js";

type BlockProps = {
  block: Block;
  instanceId: string;
  refreshKey: number;
  onChanged: (note: string) => void;
};

export function BlockView(props: BlockProps) {
  const { block } = props;
  if (block.type === "form") return <FormView {...props} block={block} />;
  if (block.type === "table") return <TableView {...props} block={block} />;
  if (block.type === "chart") return <ChartView {...props} block={block} />;
  return <StatView {...props} block={block} />;
}

function FormView({ block, instanceId, onChanged }: BlockProps & { block: FormBlock }) {
  const [values, setValues] = useState<Record<string, string | boolean>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);

    const payload: Record<string, unknown> = {};
    for (const field of block.fields) {
      const raw = values[field.name];
      if (field.required === true && (raw === undefined || raw === "" || raw === false)) {
        setError(`请填写「${field.label}」`);
        return;
      }
      if (raw === undefined || raw === "") continue;

      if (field.kind === "number") payload[field.name] = Number(raw);
      else if (field.kind === "boolean") payload[field.name] = raw === true;
      else if (field.kind === "datetime") payload[field.name] = new Date(String(raw)).toISOString();
      else payload[field.name] = String(raw);
    }

    setBusy(true);
    try {
      await api.insertRow(instanceId, block.table, payload);
      setValues({});
      onChanged(`已记录一条「${block.title}」`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card">
      <h3>{block.title}</h3>
      <form onSubmit={submit} className="form">
        {block.fields.map((field) => (
          <label key={field.name} className="field">
            <span>
              {field.label}
              {field.required === true ? <em> *</em> : null}
            </span>
            {field.kind === "boolean" ? (
              <input
                type="checkbox"
                checked={values[field.name] === true}
                onChange={(event) =>
                  setValues((current) => ({ ...current, [field.name]: event.target.checked }))
                }
              />
            ) : (
              <input
                type={field.kind === "number" ? "number" : field.kind === "datetime" ? "datetime-local" : "text"}
                value={String(values[field.name] ?? "")}
                onChange={(event) =>
                  setValues((current) => ({ ...current, [field.name]: event.target.value }))
                }
              />
            )}
          </label>
        ))}
        {error !== null ? <p className="error">{error}</p> : null}
        <button type="submit" disabled={busy}>
          {busy ? "保存中…" : block.submitLabel}
        </button>
      </form>
    </section>
  );
}

function TableView({ block, instanceId, refreshKey, onChanged }: BlockProps & { block: TableBlock }) {
  const [rows, setRows] = useState<Row[]>([]);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .rows(instanceId, block.table)
      .then((result) => {
        if (cancelled) return;
        setRows(result.items);
        setTotal(result.total);
        setError(null);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [instanceId, block.table, refreshKey]);

  return (
    <section className="card">
      <header className="card-head">
        <h3>{block.title}</h3>
        <span className="muted">共 {total} 条</span>
      </header>
      {error !== null ? <p className="error">{error}</p> : null}
      {rows.length === 0 ? (
        <p className="muted">还没有记录。{onChanged === undefined ? "" : ""}</p>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                {block.columns.map((column) => (
                  <th key={column.name}>{column.label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  {block.columns.map((column) => (
                    <td key={column.name}>{format(row[column.name])}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function useRows(instanceId: string, table: string, refreshKey: number) {
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .rows(instanceId, table)
      .then((result) => {
        if (!cancelled) {
          setRows(result.items);
          setError(null);
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [instanceId, table, refreshKey]);

  return { rows, error };
}

function StatView({ block, instanceId, refreshKey }: BlockProps & { block: StatBlock }) {
  const { rows, error } = useRows(instanceId, block.table, refreshKey);
  const value = aggregate(withinDays(rows, block.rangeDays), block.aggregate, block.field);

  return (
    <section className="card stat">
      <h3>{block.title}</h3>
      {error !== null ? <p className="error">{error}</p> : null}
      <strong className="stat-value">{formatNumber(value)}</strong>
      <p className="muted small">
        最近 {block.rangeDays} 天 · {aggregateLabel(block.aggregate)}
        {block.aggregate === "count" ? "" : ` ${block.field}`}
      </p>
    </section>
  );
}

function ChartView({ block, instanceId, refreshKey }: BlockProps & { block: ChartBlock }) {
  const { rows, error } = useRows(instanceId, block.table, refreshKey);
  const buckets = groupByDay(withinDays(rows, block.rangeDays), block.xField, block.yField);
  const max = Math.max(1, ...buckets.map((bucket) => bucket.value));

  return (
    <section className="card">
      <header className="card-head">
        <h3>{block.title}</h3>
        <span className="muted small">
          {block.aggregate === "sum" ? "合计" : aggregateLabel(block.aggregate)} {block.yField} · 最近{" "}
          {block.rangeDays} 天
        </span>
      </header>
      {error !== null ? <p className="error">{error}</p> : null}
      <div className="bars">
        {buckets.map((bucket) => (
          <div className="bar" key={bucket.label} title={`${bucket.label}: ${formatNumber(bucket.value)}`}>
            <div
              className="bar-fill"
              style={{ height: `${Math.round((bucket.value / max) * 100)}%` }}
            />
            <span className="bar-label">{bucket.label.slice(5)}</span>
          </div>
        ))}
      </div>
      {buckets.every((bucket) => bucket.value === 0) ? <p className="muted small">这段时间还没有数据。</p> : null}
    </section>
  );
}

function withinDays(rows: Row[], days: number): Row[] {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  return rows.filter((row) => {
    const date = rowDate(row);
    return date !== null && date.getTime() >= cutoff;
  });
}

function rowDate(row: Row): Date | null {
  for (const key of ["at", "created_at"]) {
    const value = row[key];
    if (typeof value === "string") {
      const date = new Date(value);
      if (!Number.isNaN(date.getTime())) return date;
    }
  }
  return null;
}

function aggregate(rows: Row[], mode: StatBlock["aggregate"], field: string): number {
  const numbers = rows
    .map((row) => Number(row[field]))
    .filter((value) => Number.isFinite(value));

  if (mode === "count") return rows.length;
  if (numbers.length === 0) return 0;
  const sum = numbers.reduce((total, value) => total + value, 0);
  return mode === "avg" ? sum / numbers.length : sum;
}

function groupByDay(
  rows: Row[],
  xField: string,
  yField: string
): { label: string; value: number }[] {
  const buckets = new Map<string, number>();

  for (const row of rows) {
    const raw = row[xField];
    const date = typeof raw === "string" ? new Date(raw) : rowDate(row);
    if (date === null || Number.isNaN(date.getTime())) continue;

    const label = date.toISOString().slice(0, 10);
    const value = Number(row[yField]);
    buckets.set(label, (buckets.get(label) ?? 0) + (Number.isFinite(value) ? value : 0));
  }

  const sorted = [...buckets.entries()].sort(([left], [right]) => left.localeCompare(right));
  return sorted.slice(-14).map(([label, value]) => ({ label, value }));
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function aggregateLabel(mode: StatBlock["aggregate"]): string {
  if (mode === "count") return "条数";
  if (mode === "avg") return "平均";
  return "合计";
}

function format(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") {
    if (/^\d{4}-\d{2}-\d{2}T/.test(value)) return new Date(value).toLocaleString("zh-CN");
    return value;
  }
  return JSON.stringify(value);
}
