---
description: 多会话切换、按标题搜索、二次确认删除
---

# sessions

入口：`packages/cell-host/src/history.ts`、`packages/shell/src/components/Sessions.tsx`；记录在 `data/` 下的会话 JSONL。

- 一个 cell 多个会话，显式切换；切换不改变源码。
- 首条用户消息落盘时自动取名（折叠空白后的前 20 个码点）。
- 列表可搜索；每行「⋯」菜单可复制 Session ID；删除要二次确认。
- 会话是记忆，不是软件状态；删除只删记录，不动 `packages/`。
- 续跑按 `auto`（崩溃/普通重启，最多 2 次）、`force`（显式强制，最多 8 次）、`manual`（不设上限）分开计数；stop 的回合只允许手动继续。

验证：`pnpm test -- sessions`。

迁移注意：会话格式有身份（ULID），读不懂的格式要报出来，不要静默跳过。
