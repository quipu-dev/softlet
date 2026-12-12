import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { Item } from "./types.js";
import { cacheHitRate, contextUsage, formatExact, formatTokens, usageTotals } from "./usage.js";

/** Ring geometry: 14px viewBox, 2px stroke. */
const RADIUS = 5.5;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/**
 * The panel's footer: the conversation's numbers live here, not in the
 * transcript. Icons and figures only — each cell answers its own question
 * (how full is the context, how much came from cache, how much was billed),
 * and the tooltip plus the click-open breakdown carry the words.
 */
export function UsageBar({ items, contextWindow }: { items: readonly Item[]; contextWindow?: number }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLElement | null>(null);
  const popId = useId();
  const totals = useMemo(() => usageTotals(items), [items]);
  const context = useMemo(() => contextUsage(items, contextWindow), [items, contextWindow]);
  const hit = cacheHitRate(totals);

  // The breakdown floats over the panel: a click anywhere else puts it away,
  // exactly like every other transient surface in the shell.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (target !== null && rootRef.current?.contains(target) === true) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  // Nothing has been billed yet: an empty footer would be noise.
  if (totals.calls === 0) return null;

  const percent = context?.percent;
  const contextText = context === undefined ? "—" : percent === undefined ? formatTokens(context.used) : `${percent}%`;
  const contextHint =
    context === undefined
      ? "还没有用量数据"
      : context.window === undefined
        ? `上一次请求 ${formatExact(context.used)} tokens（未声明上下文窗口）`
        : `上一次请求 ${formatExact(context.used)} / ${formatExact(context.window)} tokens`;
  const warn = percent !== undefined && percent >= 85;
  // A session measured partly before the cache buckets existed: say how much
  // of it the cache readings actually cover.
  const coverage = totals.cachedCalls === totals.calls ? undefined : `${totals.cachedCalls}/${totals.calls}`;

  return (
    <footer className="cell-usage" ref={rootRef}>
      {open ? (
        <dl className="cell-usage-pop" id={popId} role="dialog" aria-label="用量明细">
          <dt>会话用量</dt>
          <dd>{formatExact(totals.total)}</dd>
          <dt>未缓存输入</dt>
          <dd>
            {totals.cachedCalls === 0 ? "未报告" : formatExact(totals.uncached)}
            {coverage === undefined ? null : <span className="cell-usage-sub">{coverage}</span>}
          </dd>
          <dt>缓存命中读取</dt>
          <dd>
            {totals.cachedCalls === 0 ? "未报告" : formatExact(totals.cacheRead)}
            {coverage === undefined ? null : <span className="cell-usage-sub">{coverage}</span>}
          </dd>
          {totals.cacheWrite > 0 ? (
            <>
              <dt>缓存写入</dt>
              <dd>{formatExact(totals.cacheWrite)}</dd>
            </>
          ) : null}
          <dt>输出</dt>
          <dd>
            {formatExact(totals.output)}
            {totals.reasoning > 0 ? <span className="cell-usage-sub">其中思考 {formatExact(totals.reasoning)}</span> : null}
          </dd>
          <dt>模型调用</dt>
          <dd>{formatExact(totals.calls)} 次</dd>
          {totals.estimatedCalls > 0 ? (
            <>
              <dt>估算</dt>
              <dd>
                {formatExact(totals.estimatedCalls)} 次
                <span className="cell-usage-sub">供应商未报告</span>
              </dd>
            </>
          ) : null}
        </dl>
      ) : null}

      <button
        type="button"
        className="cell-usage-row"
        data-tone={warn ? "warn" : "ok"}
        aria-expanded={open}
        aria-controls={popId}
        aria-label="展开用量明细"
        onClick={() => setOpen((value) => !value)}
      >
        <span className="cell-usage-cell" title={contextHint}>
          <svg viewBox="0 0 14 14" aria-hidden className="cell-usage-ring">
            <circle className="cell-usage-track" cx="7" cy="7" r={RADIUS} />
            <circle
              className="cell-usage-fill"
              cx="7"
              cy="7"
              r={RADIUS}
              strokeDasharray={`${(CIRCUMFERENCE * (percent ?? 0)) / 100} ${CIRCUMFERENCE}`}
              transform="rotate(-90 7 7)"
            />
          </svg>
          <span className="cell-usage-value">{contextText}</span>
        </span>

        {hit === undefined ? null : (
          <span className="cell-usage-cell" title="缓存命中率：命中读取 / 全部输入">
            <svg viewBox="0 0 16 16" aria-hidden>
              <path d="M9.4 1.6 3.4 9.2h3.2l-.9 5.2 6-7.6H8.4z" />
            </svg>
            <span className="cell-usage-value">{hit}%</span>
          </span>
        )}

        <span
          className="cell-usage-cell"
          title={
            totals.estimatedCalls > 0
              ? `会话用量：全部输入 + 输出（含 ${totals.estimatedCalls} 次估算）`
              : "会话用量：全部输入 + 输出"
          }
        >
          <svg viewBox="0 0 16 16" aria-hidden>
            <ellipse cx="8" cy="4" rx="5.4" ry="2.2" />
            <path d="M2.6 4v8c0 1.2 2.4 2.2 5.4 2.2s5.4-1 5.4-2.2V4" />
            <path d="M2.6 8c0 1.2 2.4 2.2 5.4 2.2s5.4-1 5.4-2.2" />
          </svg>
          <span className="cell-usage-value">
            {totals.estimatedCalls > 0 ? "~" : ""}
            {formatTokens(totals.total)}
          </span>
        </span>
      </button>
    </footer>
  );
}
