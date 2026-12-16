---
description: 系统提示词按会话冻结，只含元规则（块阅读规则与通用规矩）
---

# prompt-freeze

入口：`packages/cell-host/src/prompt.ts`、`packages/cell-host/src/prompt-snapshot.ts`。

- 会话首次运行时把拼装好的提示词冻结成一条 `session/prompt` 记录，之后每轮原样重发。
- 提示词只剩元规则：开头一句角色说明，加 `<context_blocks>`（块的阅读规则与权威顺序）与 `<rules>`（通用工作规矩）。它不提 cell 名、路径、工具或 `AGENTS.md` —— 那些在上下文块里（见 `context-blocks`）。
- 因此冻结的文本与 cell 无关：同一构建的两个 cell 冻结出逐字节相同的提示词。
- 改提示词本身（元规则）只对新会话生效：没有重载入口（ADR-AR9DRZFD）。改 `AGENTS.md` 或工具目录不进提示词，它们随上下文块下次请求生效。
- 冻结是为了前缀缓存：提示词是请求的第一个 token，改写它会让整段缓存失效。

验证：`pnpm test prompt`。

迁移注意：如果目标没有 `session/prompt` 记录，会话开始时补一条；不要事后改写已有快照，否则会静默改变历史。
