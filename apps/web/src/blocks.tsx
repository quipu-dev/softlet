import { useCallback, useEffect, useState } from "react";
import { api } from "./api.js";
import type { Block, ChartBlock, FormBlock, Row, StatBlock, TableBlock, TableInfo } from "./types.js";

type BlockProps = {
  block: Block;
  instanceId: string;
  tables: TableInfo[];
  refreshKey: number;
  onChanged: (note: string) => void;
};

export function BlockView(props: BlockProps) {
  if (props.block.type === "form") return <FormView {...props} block={props.block} />;
  if (props.block.type === "table") return <TableView {...props} block={props.block} />;
  if (props.block.type === "chart") return <ChartView {...props} block={props.block} />;
  return <StatView {...props} block={props.block} />;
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
    <section className="block">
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
                onChange={(event) => setValues((current) => ({ ...current, [field.name]: event.target.checked }))}
              />
            ) : (
              <input
                type={field.kind === "number" ? "number" : field.kind === "datetime" ? "datetime-local" : "text"}
                value={String(values[field.name] ?? "")}
                onChange={(event) => setValues((current) => ({ ...current, [field.name]: event.target.value }))}
              />
            )}
          </label>
        ))}
        {error !== null ? <p className="error-text">{error}</p> : null}
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "保存中…" : block.submitLabel}
        </button>
      </form>
    </section>
  );
}

function TableView({ block, instanceId, tables, refreshKey, onChanged }: BlockProps & { block: TableBlock }) {
  const kinds = new Map(
    (tables.find((entry) => entry.table === block.table)?.columns ?? []).map((column) => [column.name, column.kind])
  );
  const kindOf = (name: string): string => kinds.get(name) ?? "text";
  const [rows, setRows] = useState<Row[]>([]);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [archived, setArchived] = useState(0);
  const [showArchived, setShowArchived] = useState(false);
  const [editing, setEditing] = useState<{ rowId: number; values: Record<string, string> } | null>(null);

  const load = useCallback(
    async (offset: number) => {
      setLoading(true);
      try {
        const page = await api.rows(instanceId, block.table, {
          limit: block.pageSize,
          offset,
          includeArchived: showArchived
        });
        const visible = showArchived
          ? page.items.filter((row) => typeof row.archived_at === "string")
          : page.items;
        setRows((current) => (offset === 0 ? visible : [...current, ...visible]));
        setTotal(page.total);
        setArchived(page.archived);
        setError(null);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setLoading(false);
      }
    },
    [instanceId, block.table, block.pageSize, showArchived]
  );

  useEffect(() => {
    void load(0);
  }, [load, refreshKey]);

  async function save() {
    if (editing === null) return;
    const values: Record<string, unknown> = {};
    for (const column of block.columns) {
      const raw = editing.values[column.name];
      if (raw === undefined) continue;
      const kind = kindOf(column.name);
      if (kind === "datetime") values[column.name] = new Date(raw).toISOString();
      else if (kind === "number") values[column.name] = Number(raw);
      else values[column.name] = raw;
    }

    try {
      await api.updateRow(instanceId, block.table, editing.rowId, values);
      setEditing(null);
      await load(0);
      onChanged("已修改一条记录");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  async function remove(rowId: number) {
    if (!window.confirm(`删除第 ${rowId} 行？数据会保留，可以恢复。`)) return;
    try {
      await api.deleteRow(instanceId, block.table, rowId);
      await load(0);
      setArchived((value) => value + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  async function restore(rowId: number) {
    try {
      await api.restoreRow(instanceId, block.table, rowId);
      await load(0);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  return (
    <section className="block">
      <div className="block-head">
        <h3>{block.title}</h3>
        <span className="muted small">
          {showArchived ? `已删除 ${rows.length} 条` : `共 ${total} 条`}
        </span>
      </div>
      {error !== null ? <p className="error-text">{error}</p> : null}

      {rows.length === 0 ? (
        <p className="empty-note">{showArchived ? "回收站是空的。" : "还没有记录。"}</p>
      ) : (
        <table className="data">
          <thead>
            <tr>
              {block.columns.map((column) => (
                <th key={column.name}>{column.label}</th>
              ))}
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const isEditing = editing?.rowId === row.id;
              const isArchived = typeof row.archived_at === "string";
              return (
                <tr key={row.id}>
                  {block.columns.map((column) => (
                    <td key={column.name}>
                      {isEditing ? (
                        <input
                          type={
                            kindOf(column.name) === "number"
                              ? "number"
                              : kindOf(column.name) === "datetime"
                                ? "datetime-local"
                                : "text"
                          }
                          value={editing.values[column.name] ?? ""}
                          onChange={(event) =>
                            setEditing({
                              rowId: row.id,
                              values: { ...editing.values, [column.name]: event.target.value }
                            })
                          }
                        />
                      ) : (
                        format(row[column.name])
                      )}
                    </td>
                  ))}
                  <td>
                    <div className="row-actions">
                      {isArchived ? (
                        <button className="ghost" onClick={() => void restore(row.id)}>
                          恢复
                        </button>
                      ) : isEditing ? (
                        <>
                          <button className="primary" onClick={() => void save()}>
                            保存
                          </button>
                          <button className="ghost" onClick={() => setEditing(null)}>
                            取消
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            className="ghost"
                            onClick={() =>
                              setEditing({
                                rowId: row.id,
                                values: Object.fromEntries(
                                  block.columns.map((column) => [
                                    column.name,
                                    toInputValue(kindOf(column.name), row[column.name])
                                  ])
                                )
                              })
                            }
                          >
                            改
                          </button>
                          <button className="ghost" onClick={() => void remove(row.id)}>
                            删
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      <div className="table-foot">
        <span>
          {showArchived ? `回收站 ${rows.length} 条` : `显示 ${rows.length} / ${total}`}
        </span>
        {!showArchived && rows.length < total ? (
          <button className="ghost" disabled={loading} onClick={() => void load(rows.length)}>
            {loading ? "加载中…" : "加载更多"}
          </button>
        ) : null}
        {archived > 0 || showArchived ? (
          <button
            className="ghost"
            onClick={() => {
              setShowArchived((value) => !value);
              setEditing(null);
            }}
          >
            {showArchived ? "返回记录" : `回收站 (${archived})`}
          </button>
        ) : null}
      </div>
    </section>
  );
}

function StatView({ block, instanceId, refreshKey }: BlockProps & { block: StatBlock }) {
  const { rows, error } = useRows(instanceId, block.table, refreshKey);
  const value = aggregate(withinDays(rows, block.rangeDays), block.aggregate, block.field);

  return (
    <section className="block">
      <h3>{block.title}</h3>
      {error !== null ? <p className="error-text">{error}</p> : null}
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
  const buckets = groupByDay(withinDays(rows, block.rangeDays), block.xField, block.yField, block.rangeDays);
  const max = Math.max(1, ...buckets.map((bucket) => bucket.value));

  return (
    <section className="block">
      <div className="block-head">
        <h3>{block.title}</h3>
        <span className="muted small">
          {block.aggregate === "sum" ? "合计" : aggregateLabel(block.aggregate)} {block.yField} · 最近 {block.rangeDays} 天
        </span>
      </div>
      {error !== null ? <p className="error-text">{error}</p> : null}
      {buckets.every((bucket) => bucket.value === 0) ? (
        <p className="empty-note">这段时间还没有数据。</p>
      ) : (
        <div className="bars">
          {buckets.map((bucket) => (
            <div className="bar" key={bucket.label} title={`${bucket.label}: ${formatNumber(bucket.value)}`}>
              <div className="bar-fill" style={{ height: `${Math.round((bucket.value / max) * 100)}%` }} />
              <span className="bar-label">{bucket.label.slice(5)}</span>
            </div>
          ))}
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
      .rows(instanceId, table, { limit: 200 })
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

function toInputValue(kind: string, value: unknown): string {
  if (value === null || value === undefined) return "";
  if (kind === "datetime" && typeof value === "string") {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    // datetime-local wants local wall time, not the UTC ISO string.
    const pad = (input: number) => String(input).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  return String(value);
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
  const numbers = rows.map((row) => Number(row[field])).filter((value) => Number.isFinite(value));
  if (mode === "count") return rows.length;
  if (numbers.length === 0) return 0;
  const sum = numbers.reduce((total, value) => total + value, 0);
  return mode === "avg" ? sum / numbers.length : sum;
}

export function groupByDay(
  rows: Row[],
  xField: string,
  yField: string,
  days: number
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

  return [...buckets.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .slice(-Math.max(1, days))
    .map(([label, value]) => ({ label, value }));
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
