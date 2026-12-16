import { useEffect, useState } from "react";
import { writeClipboard } from "../clipboard.js";

const LABEL = { idle: "复制", copied: "已复制", failed: "复制失败" } as const;

type State = keyof typeof LABEL;

/**
 * Copy one piece of text, with the outcome reported in place. The write is
 * best-effort — a denied clipboard is shown as a failure, never as success.
 */
export function CopyButton({ text }: { text: string }) {
  const [state, setState] = useState<State>("idle");

  // A new answer makes the old outcome stale.
  useEffect(() => setState("idle"), [text]);

  const copy = async (): Promise<void> => {
    const ok = await writeClipboard(text);
    setState(ok ? "copied" : "failed");
  };

  return (
    <button
      type="button"
      className="msg-copy"
      data-state={state}
      aria-label={state === "idle" ? "复制这段回复" : LABEL[state]}
      aria-live="polite"
      onClick={() => void copy()}
      onPointerLeave={() => setState("idle")}
      onBlur={() => setState("idle")}
    >
      {LABEL[state]}
    </button>
  );
}
