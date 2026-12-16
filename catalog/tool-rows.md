---
description: 工具行展开后按工具语义分段显示输入与结果，原始 JSON 折在末尾
---

# 工具行

入口：`packages/shell/src/tool-view.ts` 把工具参数与结果投成分段；`packages/shell/src/components/Turn.tsx` 的 `ToolBody` 渲染。

- 宿主仍把结果存成一个 JSON 字符串；分段只发生在页面，不改 `tool/result` 记录。
- `shell` 拆成退出码、stdout、stderr、完整输出路径；`read` 是文件文本；`write`/`edit` 把内容与替换两侧当代码块。
- 结果出现后只显示结果，不并列运行中的实时输出；实时输出只是尾部且不落盘。
- 每段限高并可滚动；末尾的“原始数据”保留无损形态。
- 分段信息的标签与值之间用 `border-left` 分隔，不把 `·` 当文本节点；展开状态按会话/回合/行位置存在 `sessionStorage`，就地更新后保持。
- 展开时才解析 JSON，关闭的行不付解析成本。

验证：`pnpm test tool-view`。

迁移注意：分段依赖 `preview` 的工具结果形状；换掉宿主的结果格式就要同步改 `tool-view.ts`，旧的纯文本结果会回退成原文。
