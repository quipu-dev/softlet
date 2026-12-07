import { useEffect, useRef, useState } from "react";
import { toolTitle, turnLabel, type ProcessRow, type Turn } from "../transcript.js";
import { Row } from "./Row.js";

const GLYPH = { running: "◌", ok: "✓", failed: "✗" } as const;

/** Running turns stay open; a completed turn folds back to its summary line. */
export function TurnView({ turn }: { turn: Turn }) {
  const [open, setOpen] = useState(turn.running);
  const wasRunning = useRef(turn.running);

  useEffect(() => {
    if (wasRunning.current !== turn.running) setOpen(turn.running);
    wasRunning.current = turn.running;
  }, [turn.running]);

  return (
    <section className="turn" data-status={turn.status}>
      {turn.user === undefined ? null : <div className="msg user">{turn.user}</div>}

      {turn.rows.length === 0 ? null : (
        <div className="turn-process" data-open={open || undefined} data-status={turn.status}>
          <button type="button" className="turn-head" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
            <span className="turn-state" data-status={turn.status} />
            <span className="turn-label">{turnLabel(turn)}</span>
            <span className="turn-chevron" data-open={open || undefined}>
              ⌄
            </span>
          </button>
          {open ? (
            <div className="turn-rows">
              {turn.rows.map((row, index) => (
                <ProcessRowView key={index} row={row} />
              ))}
            </div>
          ) : null}
        </div>
      )}

      {turn.answer.map((text, index) => (
        <div className="msg assistant" key={`answer-${index}`}>
          {text}
        </div>
      ))}

      {turn.usage === undefined ? null : (
        <p className="turn-usage">
          用量 · 输入 {turn.usage.input ?? 0} · 输出 {turn.usage.output ?? 0} tokens
        </p>
      )}
    </section>
  );
}

function ProcessRowView({ row }: { row: ProcessRow }) {
  const [open, setOpen] = useState(false);

  if (row.kind === "notice") return <p className="msg notice">{row.text}</p>;
  if (row.kind === "narration") return <p className="turn-narration">{row.text}</p>;

  if (row.kind === "thinking") {
    return (
      <Row icon="◇" tone="think" title="思考" summary={row.summary} expandable open={open} onToggle={() => setOpen((value) => !value)}>
        <pre>{row.text}</pre>
      </Row>
    );
  }

  const status = row.ok === undefined ? "running" : row.ok ? "ok" : "failed";
  return (
    <Row
      icon={GLYPH[status]}
      tone="tool"
      status={status}
      title={toolTitle(row.name)}
      summary={row.summary}
      expandable={status !== "running"}
      open={open}
      onToggle={() => setOpen((value) => !value)}
    >
      <div className="row-section">
        <span className="row-label">输入</span>
        <pre>{JSON.stringify(row.arguments ?? {}, null, 2)}</pre>
      </div>
      {row.preview === undefined || row.preview === "" ? null : (
        <div className="row-section">
          <span className="row-label">输出</span>
          <pre>{row.preview}</pre>
        </div>
      )}
    </Row>
  );
}
