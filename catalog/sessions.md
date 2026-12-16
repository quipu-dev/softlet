---
description: 多会话切换、按标题或 session id 搜索、改名、最后修改时间倒序、二次确认删除
---

# sessions

入口：`packages/cell-host/src/history.ts`、`packages/shell/src/components/Sessions.tsx`；记录在 `data/` 下的会话 JSONL。

- 一个 cell 多个会话，显式切换；切换不改变源码。
- 首条用户消息落盘时自动取名（折叠空白后截断，长度见 `title.ts`）。
- 列表按最后修改时间倒序：最新被修改的会话在最上面；读不懂格式的会话按文件 mtime 排序。
- 列表可按标题或 session id 搜索；每行「⋯」菜单可复制 Session ID、改会话名（追加 `session/title`，最新的一条生效，只有空格的名字拒绝写入）；删除要二次确认。
- 会话是记忆，不是软件状态；删除只删记录，不动 `packages/`。当前会话和最后一个会话不能删除，界面会禁用该行的删除。
- Session ID 是会话目录名，不接受路径形态；删除、选择、打开都在 session 包内做边界校验。
- 续跑按 `auto`（崩溃后自动，次数上限见 `turn.ts` 的 `MAX_AUTO_RESUME`）、`reload`（热替换交接，不设上限）、`manual`（不设上限）分开计数；stop 的回合只允许手动继续。

验证：`pnpm test sessions`。

迁移注意：会话格式有身份（ULID），读不懂的格式要报出来，不要静默跳过。
