import { useEffect, useState } from "react";
import { api } from "./api.js";
import type { Block, FormBlock, Row, TableBlock } from "./types.js";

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
  return <PlannedView block={block} />;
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

function PlannedView({ block }: { block: Block }) {
  return (
    <section className="card planned">
      <h3>{block.title}</h3>
      <p className="muted">
        {block.type === "chart" ? "图表" : "统计卡"}将在 M3 实现。当前只保存了它的配置。
      </p>
      <pre>{JSON.stringify(block, null, 2)}</pre>
    </section>
  );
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
