import { useEffect, useRef, useState } from "react";
import { writeClipboard } from "../clipboard.js";

/** How long the outcome stays beside the button before it goes back to plain. */
const FEEDBACK_MS = 1500;

const LABEL = { idle: "复制", copied: "已复制", failed: "复制失败" } as const;

type State = keyof typeof LABEL;

/**
 * Copy one piece of text, with the outcome reported in place. The write is
 * best-effort — a denied clipboard is shown as a failure, never as success.
 */
export function CopyButton({ text }: { text: string }) {
  const [state, setState] = useState<State>("idle");
  const timer = useRef<number | undefined>(undefined);

  useEffect(
    () => () => {
      if (timer.current !== undefined) window.clearTimeout(timer.current);
    },
    []
  );

  const copy = async (): Promise<void> => {
    const ok = await writeClipboard(text);
    setState(ok ? "copied" : "failed");
    if (timer.current !== undefined) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState("idle"), FEEDBACK_MS);
  };

  return (
    <button
      type="button"
      className="msg-copy"
      data-state={state}
      aria-label={state === "idle" ? "复制这段回复" : LABEL[state]}
      aria-live="polite"
      onClick={() => void copy()}
    >
      {LABEL[state]}
    </button>
  );
}
