---
description: 多会话切换与新建
---

# sessions

入口：`packages/cell-host/src/history.ts`、`packages/cell-host/ui/components/Sessions.tsx`；记录在 `data/` 下的会话 JSONL。

- 一个 cell 多个会话，显式切换；切换不改变源码。
- 首条用户消息落盘时自动取名（折叠空白后的前 20 个码点）。
- 只保留列表、切换与新建；没有搜索和删除。
- 会话是记忆，不是软件状态；切换不动 `packages/`。

验证：`pnpm test -- sessions`。

迁移注意：会话格式有身份（ULID），读不懂的格式要报出来，不要静默跳过。
