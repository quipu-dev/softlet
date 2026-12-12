/**
 * The system prompt, assembled as named sections: an untagged preamble plus one
 * tagged block per concern, joined with blank lines.
 *
 * Tool semantics come from `tools.ts` and the cell's identity comes from
 * `agent.json`, so the prompt cannot drift from what the model can actually do.
 * `AGENTS.md` is a project section, not the preamble — it is the cell's own
 * convention, and it is loaded as project instructions. The machine's
 * `<home>/.config/softlet/AGENTS.md` is loaded first, so conventions shared by
 * every cell do not have to be copied into each one.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { configHome } from "./machine.js";
import { CELL_TOOL_NAMES, TOOL_PROMPTS } from "./tools.js";

export type PromptInput = {
  cellRoot: string;
  name: string;
  /** Tools the model is offered; defaults to every declared tool. */
  tools?: readonly string[];
  /** The machine config directory; tests pass a temp one instead of the real home. */
  configHome?: string;
};

export type Sections = Record<string, string>;

const MAX_CONVENTION = 40_000;

/** Rules that hold for the cell whatever the software does. */
const UNIVERSAL_RULES = [
  "只改用户要求的东西。用户没说「顺便」，就不要顺手加功能。",
  "写进去就是当前状态。写错了再改，工具报错会出现在下一轮上下文里。",
  "用中文回答，简短说明做了什么，不要复述工具参数。",
  "失败是反馈：读错误、再决定下一步；不要为了「确认」反复读同一个文件。",
  "密钥只存在于环境变量或 <home>/.config/softlet/credentials.env，永远不要写进文件夹。",
  "模型默认值在 <home>/.config/softlet（models.json + settings.json）；cell 的 config.json 只放完整 pin，没有 model 就跟随本机。"
];

const DOCS = [
  "`docs/cell-v2.md` 是这个细胞的契约（清单、构建、运行、接口）。",
  "`docs/adr/` 是决策记录，每条只回答当时的约束、选了什么、代价是什么。",
  "只在用户问起契约、决策或这个 harness 本身时读它们；改代码前先读相关的那一条。"
].join("\n");

/** Ordered sections; `preamble` is rendered untagged, everything else is tagged. */
export function buildSections(input: PromptInput): Sections {
  const tools = input.tools ?? CELL_TOOL_NAMES;
  const manifest = readManifest(input.cellRoot);
  const sections: Sections = {
    preamble: `你是「${input.name}」这个软件细胞的构建者。整个文件夹都是可改的源码：你改的就是这个软件本身。`
  };

  sections.tools = tools.map((name) => `- ${name}：${snippetOf(name)}`).join("\n");
  sections.rules = rules(tools);
  sections.cell = [
    `- 名字：${input.name}`,
    `- 根目录：${input.cellRoot}`,
    `- 入口：${manifest.entry ?? "dist/cell-host/main.js"}（产物根 dist/ 由 start.js 重建）`,
    `- 记忆：${manifest.data ?? "data/"}（会话 JSONL，明文）`,
    "- 界面：由入口和源码决定；不要假设一定存在浏览器外壳或某个固定的页面文件。"
  ].join("\n");

  const machinePath = join(input.configHome ?? configHome(), "AGENTS.md");
  const machine = readInstructions(machinePath);
  if (machine !== "") {
    sections.machine = `<machine_instructions path="${machinePath}">\n${machine}\n</machine_instructions>`;
  }

  const convention = readInstructions(join(input.cellRoot, "AGENTS.md"));
  if (convention !== "") {
    sections.project = `<project_instructions path="AGENTS.md">\n${convention}\n</project_instructions>`;
  }
  sections.docs = DOCS;
  return sections;
}

/** The prompt text, in section order. */
export function renderSections(sections: Sections): string {
  const parts: string[] = [sections.preamble ?? ""];
  for (const [name, text] of Object.entries(sections)) {
    if (name === "preamble" || text === "") continue;
    parts.push(`<${name}>\n${text}\n</${name}>`);
  }
  return parts.filter((part) => part !== "").join("\n\n");
}

export function buildSystemPrompt(input: PromptInput): string {
  return renderSections(buildSections(input));
}

function snippetOf(name: string): string {
  return TOOL_PROMPTS[name as keyof typeof TOOL_PROMPTS]?.snippet ?? name;
}

/** Per-tool guidelines, then the universal rules, with duplicates dropped. */
function rules(tools: readonly string[]): string {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const add = (rule: string): void => {
    const normalized = rule.trim();
    if (normalized === "" || seen.has(normalized)) return;
    seen.add(normalized);
    ordered.push(normalized);
  };

  for (const name of tools) {
    for (const rule of TOOL_PROMPTS[name as keyof typeof TOOL_PROMPTS]?.guidelines ?? []) add(rule);
  }
  for (const rule of UNIVERSAL_RULES) add(rule);
  return ordered.map((rule) => `- ${rule}`).join("\n");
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
