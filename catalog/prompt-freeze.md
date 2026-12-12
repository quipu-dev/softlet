---
description: 系统提示词按会话冻结（含机器级与 cell 级 AGENTS.md），改动需显式重载
---

# prompt-freeze

入口：`packages/cell-host/src/prompt.ts`、`packages/cell-host/src/prompt-snapshot.ts`。

- 会话首次运行时把拼装好的提示词冻结成一条 `session/prompt` 记录，之后每轮原样重发。
- 提示词读取两处 `AGENTS.md`：`<home>/.config/softlet/AGENTS.md`（机器级，先）与 cell 根目录的 `AGENTS.md`（后）；缺失的那段整个省略。
- 改任一 `AGENTS.md` 或提示词段不会自动生效；用 `POST /api/system/reload` 或新会话。
- 冻结是为了前缀缓存：提示词是请求的第一个 token，改写它会让整段缓存失效。

验证：`pnpm test -- prompt`。

迁移注意：如果目标没有 `session/prompt` 记录，先补快照再谈重载，否则会静默改变历史。
