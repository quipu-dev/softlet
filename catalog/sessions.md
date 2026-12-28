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
- 会话的 format 是它自己的固定词表身份：`packages/session/src/index.ts` 的 `SESSION_FORMATS` 列出本构建认识的 format 与每个 format 允许的记录类型集合；新会话写当前 `SESSION_FORMAT`，已知旧 format 的会话原样读取、按它自己的词表继续追加，header 不重写、不自动转换。
- 唯一写入出口是 `appendRecord()`（`SessionFile.append()` 同样校验）：记录类型不在该会话 format 的词表里就抛 `SessionVocabularyError` 且不写这一行；只属于当前写 format 的记录走 `appendCurrentRecord()`，旧 format 会话被它拒绝；日志里已出现词表外类型的会话只读（列表状态 `invalid-records`，带 `unknownTypes`），拒绝追加与自动续跑。
- 未知 format 的会话仍是 `unreadable-format`：列表可见、不打开、不修改。
- Session ID 是会话目录名，不接受路径形态；删除、选择、打开都在 session 包内做边界校验。
- 续跑按 `auto`（崩溃后自动，次数上限见 `turn.ts` 的 `MAX_AUTO_RESUME`）、`reload`（热替换交接，不设上限）、`manual`（不设上限）分开计数；stop 的回合只允许手动继续。

验证：`pnpm test sessions`。

迁移注意：会话格式有身份（ULID），读不懂的格式要报出来，不要静默跳过。新增记录类型或改变已有类型的含义/形状必须铸新 format 并写进 `SESSION_FORMATS`；旧 format 的会话只能用自己的词表，旧 format 的词表在测试里冻结（ADR-AGA35MQD）。
