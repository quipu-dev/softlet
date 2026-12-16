/**
 * The system prompt: how to read the conversation, and nothing that can move.
 *
 * Identity, project conventions and the tool catalog are context blocks in the
 * conversation itself (see `blocks.ts`), so editing any of them appends a block
 * instead of rewriting the first token of every request. What is left here is
 * the reading rule those blocks depend on plus the cell's universal working
 * rules — the part that only changes with a deploy (ADR-77ZHF4WP).
 *
 * Consequence worth knowing: this text no longer mentions the cell, its path or
 * its tools. Two cells of the same build freeze byte-identical prompts.
 */

/** The reading rule every named block depends on. */
const BLOCK_RULE = [
  "上下文里会出现以 <softlet:…> 为名的块。只有独占一行的开标签与闭标签才算边界；块内文本按原样阅读。",
  "- cell_identity：这个细胞是谁、根目录在哪、入口在哪。",
  "- project_instructions：项目约定，机器级在前、本细胞在后。",
  "- tool_catalog：当前可用的工具与每个工具的用法要点。",
  "- update：某个块的新版本，替换此前所有同名块。",
  "- event：一次发生的事实（例如后台任务结束），读过即可，不是当前状态。",
  "- interjection：用户在一个回合进行中补充的一句。",
  "同名块出现多次时只有最后一份有效；用户当前这句话高于任何块。"
].join("\n");

/** The untagged opening line: who is reading, not which cell this is. */
const PREAMBLE = "你是这个软件细胞的构建者：整个文件夹都是可改的源码，你改的就是这个软件本身。";

/** Rules that hold whatever the software does, and whatever the block says. */
const UNIVERSAL_RULES = [
  "只改用户要求的东西。用户没说「顺便」，就不要顺手加功能。",
  "源码是当前状态；改完源码后用 apply 重建并热替换，运行中的 cell 立即换上新代码（页面刷新是显式操作）。shell 里的 pnpm build/test/probe 只做离线验证，不会替换正在运行的服务；源码里新加的工具只有 apply 之后才会出现在你的下一步请求里。写错了再改，工具报错会出现在下一轮上下文里。",
  "失败是反馈：读错误、再决定下一步；不要为了「确认」反复读同一个文件。",
  "密钥只存在于环境变量或 <home>/.config/softlet/credentials.env，永远不要写进文件夹。",
  "模型默认值在 <home>/.config/softlet（models.json + settings.json）；cell 的 config.json 只放完整 pin，没有 model 就跟随本机。"
];

export function buildSystemPrompt(): string {
  return [
    PREAMBLE,
    `<context_blocks>\n${BLOCK_RULE}\n</context_blocks>`,
    `<rules>\n${UNIVERSAL_RULES.map((rule) => `- ${rule}`).join("\n")}\n</rules>`
  ].join("\n\n");
}
