/**
 * The system prompt is frozen per session, not rebuilt per turn.
 *
 * It sits at the very first token of every request, so any edit to `AGENTS.md`
 * or to a tool description invalidates the provider's whole prefix cache. That
 * is a one-off deploy cost when the software ships, but `AGENTS.md` is meant to
 * be edited while the cell runs — rebuilding it every turn would quietly turn a
 * one-line project note into a full re-read of a long conversation.
 *
 * Freezing makes the prompt append-only, like the rest of the history. A reader
 * who really wants the new text asks for it explicitly.
 */
import { createHash } from "node:crypto";
import type { SessionFile } from "@softlet/session";

/** The session record that owns the frozen text. */
const PROMPT_RECORD = "session/prompt";

export type FrozenPrompt = {
  text: string;
  /** Content hash, for comparing without keeping a second copy. */
  hash: string;
  /** When the snapshot was taken (ms since epoch), when recorded. */
  frozenAt?: number;
};

export function hashPrompt(text: string): string {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

/** The snapshot this session already committed, when there is one. */
export function frozenPrompt(session: SessionFile): FrozenPrompt | undefined {
  const record = session.records().filter((entry) => entry.type === PROMPT_RECORD).at(-1);
  if (record === undefined || typeof record.data.text !== "string") return undefined;
  const text = record.data.text;
  const hash = typeof record.data.hash === "string" ? record.data.hash : hashPrompt(text);
  return { text, hash, frozenAt: record.time };
}

/** The prompt this session uses: the frozen text, or a fresh one committed now. */
export function ensurePrompt(session: SessionFile, build: () => string): FrozenPrompt {
  const frozen = frozenPrompt(session);
  if (frozen !== undefined) return frozen;
  const text = build();
  const hash = hashPrompt(text);
  const record = session.append(PROMPT_RECORD, { text, hash });
  return { text, hash, ...(record === undefined ? {} : { frozenAt: record.time }) };
}

/**
 * Replace the snapshot with the freshly built prompt. Returns whether it moved,
 * so the caller can tell the reader "no change" instead of pretending it did.
 */
export function reloadPrompt(
  session: SessionFile,
  build: () => string
): { changed: boolean; hash: string; frozenAt?: number } {
  const next = build();
  const hash = hashPrompt(next);
  const current = frozenPrompt(session);
  if (current !== undefined && current.hash === hash) {
    return { changed: false, hash, ...(current.frozenAt === undefined ? {} : { frozenAt: current.frozenAt }) };
  }
  const record = session.append(PROMPT_RECORD, { text: next, hash });
  return { changed: true, hash, ...(record === undefined ? {} : { frozenAt: record.time }) };
}
