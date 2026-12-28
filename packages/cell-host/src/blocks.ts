/**
 * The context blocks a session loads.
 *
 * The system prompt keeps only the rules for reading these (see `prompt.ts`).
 * Everything that can move — who the cell is, its project conventions, the tool
 * catalog — enters the conversation as a named block, and a later block with
 * the same name replaces every earlier one. The log stays append-only: "latest
 * wins" is a reading rule, not a rewrite (ADR-77ZHF4WP).
 *
 * A block is one `message/context` record holding finished text: the host
 * renders the tags, the projection sends them verbatim, and the UI may show
 * them as a single collapsed row. Nothing downstream parses them.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { appendRecord, type LiveSession } from "@softlet/session";
import { configHome } from "./machine.js";
import { hashPrompt } from "./prompt-snapshot.js";
import { CELL_TOOL_NAMES, TOOL_PROMPTS } from "./tools.js";

/** Block names. The system prompt's reading rule names these too. */
export const BLOCKS = {
  identity: "cell_identity",
  project: "project_instructions",
  tools: "tool_catalog"
} as const;

export type BlockName = (typeof BLOCKS)[keyof typeof BLOCKS];

/** The record a block is written as: one message, one named context. */
export const BLOCK_RECORD = "message/context";

const MAX_CONVENTION = 40_000;

/** Every block opens with this, so an old block never wins by being older. */
const LATEST = "以下是本会话的最新一份；与更早的同名内容冲突时，以此为准。";

export type BlockInput = {
  cellRoot: string;
  name: string;
  /** Tools the model is offered; defaults to every declared tool. */
  tools?: readonly string[];
  /** The machine config directory; tests pass a temp one instead of the real home. */
  configHome?: string;
};

/** Which version of a block this is: the first one, or a replacement. */
export type BlockMode = "load" | "update";

/** Wrap a body as one named block. `update` names the block it replaces. */
export function renderBlock(name: BlockName, body: string, mode: BlockMode = "load"): string {
  const head = mode === "update" ? `<softlet:update kind="${name}">` : `<softlet:${name}>`;
  const tail = mode === "update" ? "</softlet:update>" : `</softlet:${name}>`;
  return `${head}\n${body}\n${tail}`;
}

/**
 * One block's current content. `names` is the set a block is *about*, when it
 * has one: the tool catalog carries its tool names so a replacement can say
 * which tools appeared and which are gone instead of leaving the model to diff
 * two lists.
 */
export type BlockContent = { name: BlockName; body: string; names?: string[] };

/** The blocks a session holds, in load order. */
export function blockBodies(input: BlockInput): BlockContent[] {
  const tools = input.tools ?? CELL_TOOL_NAMES;
  const blocks: BlockContent[] = [{ name: BLOCKS.identity, body: identityBody(input) }];
  const project = projectBody(input);
  if (project !== undefined) blocks.push({ name: BLOCKS.project, body: project });
  blocks.push({ name: BLOCKS.tools, body: toolsBody(tools), names: [...tools] });
  return blocks;
}

function identityBody(input: BlockInput): string {
  const manifest = readManifest(input.cellRoot);
  return [
    LATEST,
    `- 名字：${input.name}`,
    `- 根目录：${input.cellRoot}`,
    `- 入口：${manifest.entry ?? "dist/cell-host/main.js"}（产物根 dist/ 由 start.js 重建）`,
    `- 记忆：${manifest.data ?? "data/"}（会话 JSONL，明文）`,
    "- 文档：`docs/cell.md` 是契约；`docs/adr/` 是决策记录（约束、选了什么、代价）；改代码前先读相关那条，别的不用读。",
    "- 界面：由入口和源码决定；不要假设一定存在浏览器外壳或某个固定的页面文件。"
  ].join("\n");
}

/** Machine-level conventions first, the cell's own second; absent files drop out. */
function projectBody(input: BlockInput): string | undefined {
  const machinePath = join(input.configHome ?? configHome(), "AGENTS.md");
  const machine = readInstructions(machinePath);
  const cellPath = join(input.cellRoot, "AGENTS.md");
  const convention = readInstructions(cellPath);
  if (machine === "" && convention === "") return undefined;
  const lines = [LATEST, "机器级在前，本细胞在后。"];
  if (machine !== "") lines.push(`<softlet:machine path="${machinePath}">\n${machine}\n</softlet:machine>`);
  if (convention !== "") lines.push(`<softlet:cell path="${cellPath}">\n${convention}\n</softlet:cell>`);
  return lines.join("\n");
}

/**
 * The catalog the model is told about. The callable half lives in the request's
 * tool schemas; this is the part a schema cannot carry — when to reach for a
 * tool, and what not to do with it.
 */
function toolsBody(tools: readonly string[]): string {
  const lines = [LATEST, "工具由接口提供，调用方式见每个工具自己的描述。"];
  for (const name of tools) lines.push(`- ${name}：${snippetOf(name)}`);
  const guidelines = dedupe(
    tools.flatMap((name) => TOOL_PROMPTS[name as keyof typeof TOOL_PROMPTS]?.guidelines ?? [])
  );
  if (guidelines.length > 0) {
    lines.push("", "怎么用：");
    for (const rule of guidelines) lines.push(`- ${rule}`);
  }
  return lines.join("\n");
}

export type LoadedBlock = {
  name: string;
  /** The finished text last written for this name. */
  text: string;
  /**
   * Identity of the body, tags excluded. Comparing digests is how a later
   * version is detected without re-rendering the previous one in a different
   * shape; a record written before digests existed has none and is replaced
   * once.
   */
  digest?: string;
  /** The set this block was about, for a diff on the next version. */
  names?: string[];
  /** Where in the log it sits, for the "already projected" watermark. */
  seq: number;
};

/** The newest block per name already in the log. */
export function latestBlocks(session: LiveSession): Map<string, LoadedBlock> {
  const blocks = new Map<string, LoadedBlock>();
  for (const record of session.records()) {
    if (record.type !== BLOCK_RECORD) continue;
    const name = string(record.data.block);
    if (name === "") continue;
    const names = Array.isArray(record.data.names)
      ? (record.data.names as unknown[]).filter((entry): entry is string => typeof entry === "string")
      : undefined;
    blocks.set(name, {
      name,
      text: string(record.data.text),
      ...(typeof record.data.digest === "string" ? { digest: record.data.digest } : {}),
      ...(names === undefined ? {} : { names }),
      seq: record.seq
    });
  }
  return blocks;
}

/**
 * Write the blocks this session has never held. Returns the texts appended.
 *
 * Presence is the only test here: a session that already carries a name keeps
 * it until a later version replaces it. Deciding that a version is stale is the
 * update path's job, and it compares what the files say, not what the log has.
 */
/** A block this call installed, in load order. */
export type InstalledBlock = { block: BlockName; text: string };

/**
 * Write the blocks a session does not hold yet, and return them so the caller
 * can say so while the turn runs: a session's first turn would otherwise carry
 * them invisibly until it ended.
 */
export function ensureBlocks(session: LiveSession, input: BlockInput): InstalledBlock[] {
  const held = latestBlocks(session);
  const appended: InstalledBlock[] = [];
  for (const block of blockBodies(input)) {
    if (held.has(block.name)) continue;
    const text = renderBlock(block.name, block.body, "load");
    appendRecord(session, BLOCK_RECORD, {
      block: block.name,
      text,
      mode: "load",
      digest: blockDigest(block.body),
      ...(block.names === undefined ? {} : { names: block.names })
    });
    appended.push({ block: block.name, text });
  }
  return appended;
}

/** What moved in a block's set of names, kept for the reader as well. */
export type NameChange = { added: string[]; removed: string[] };

/** A block whose body no longer matches the version the session holds. */
export type BlockUpdate = {
  block: BlockName;
  /** The body as it stands, for whoever needs to compare or re-render it. */
  body: string;
  /** The rendered replacement, ready to be written and sent. */
  text: string;
  digest: string;
  /** The set the replacement is about, so the next replacement can diff it. */
  names?: string[];
  change?: NameChange;
};

/**
 * Which blocks changed since they were loaded, in load order.
 *
 * Called before each model request, so an edited `AGENTS.md` reaches the model
 * on the next step instead of waiting for a new session — there is nothing to
 * reload and nothing to click. The comparison is over the body, not the
 * record: a valid update always renders differently from the block it
 * replaces, so the digest is the only thing that can tell "same" from "new".
 *
 * Writing the replacement is the caller's job, because the same queue carries
 * it to the request that is about to be made.
 */
export function pendingBlockUpdates(session: LiveSession, input: BlockInput): BlockUpdate[] {
  const held = latestBlocks(session);
  const updates: BlockUpdate[] = [];
  for (const block of blockBodies(input)) {
    const previous = held.get(block.name);
    // A block the session never had is `ensureBlocks`' job, not this one's.
    if (previous === undefined) continue;
    const digest = blockDigest(block.body);
    if (previous.digest === digest) continue;
    const change = nameChange(previous.names, block.names);
    const summary = summaryOf(change);
    const body = summary === "" ? block.body : `${summary}\n${block.body}`;
    updates.push({
      block: block.name,
      body: block.body,
      text: renderBlock(block.name, body, "update"),
      digest,
      ...(block.names === undefined ? {} : { names: block.names }),
      ...(change === undefined ? {} : { change })
    });
  }
  return updates;
}

/**
 * The line that says what moved in a block's set of names.
 *
 * A tool that appears or disappears is the one change a reader must not have to
 * infer: the catalog body lists whatever exists now, so a removal is invisible
 * in it. Absent history (a block written before names were kept) yields nothing
 * rather than a guess.
 */
function nameChange(previous: string[] | undefined, current: string[] | undefined): NameChange | undefined {
  if (previous === undefined || current === undefined) return undefined;
  const before = new Set(previous);
  const after = new Set(current);
  const added = current.filter((name) => !before.has(name));
  const removed = previous.filter((name) => !after.has(name));
  if (added.length === 0 && removed.length === 0) return undefined;
  return { added, removed };
}

/** The lines the model reads at the top of a replacement. */
function summaryOf(change: NameChange | undefined): string {
  if (change === undefined) return "";
  const lines: string[] = [];
  if (change.added.length > 0) lines.push(`- 新增：${change.added.join("、")}`);
  if (change.removed.length > 0) lines.push(`- 移除：${change.removed.join("、")}（不要再调用它）`);
  return lines.join("\n");
}

/** The body's identity, independent of the tags a version happens to use. */
function blockDigest(body: string): string {
  return hashPrompt(body);
}

function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function snippetOf(name: string): string {
  return TOOL_PROMPTS[name as keyof typeof TOOL_PROMPTS]?.snippet ?? name;
}

/** Same rule text from two tools is one line. */
function dedupe(rules: readonly string[]): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const rule of rules) {
    const normalized = rule.trim();
    if (normalized === "" || seen.has(normalized)) continue;
    seen.add(normalized);
    ordered.push(normalized);
  }
  return ordered;
}

function readManifest(cellRoot: string): { entry?: string; data?: string } {
  const path = join(cellRoot, "agent.json");
  if (!existsSync(path)) return {};
  try {
    const manifest = JSON.parse(readFileSync(path, "utf8")) as {
      runtime?: { entry?: string };
      data?: string;
    };
    return {
      ...(manifest.runtime?.entry === undefined ? {} : { entry: manifest.runtime.entry }),
      ...(manifest.data === undefined ? {} : { data: manifest.data })
    };
  } catch {
    return {};
  }
}

function readInstructions(path: string): string {
  try {
    const text = readFileSync(path, "utf8").trim();
    return text.length > MAX_CONVENTION ? `${text.slice(0, MAX_CONVENTION)}\n…（已截断）` : text;
  } catch {
    return "";
  }
}
