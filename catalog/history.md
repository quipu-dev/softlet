---
description: 会话转写按回合边界增量拉（/api/history?after=），运行中的回合由 /api/session/stream 接流跟随
---

# history

入口：`packages/cell-host/src/history.ts`（投影与增量）、`packages/cell-host/src/host.ts`（`/api/history`、`/api/session/stream`、事件广播）、`packages/cell-host/ui/App.tsx` 与 `live.ts`（接流与合并）。

- `turn/end` 是投影边界：它之前的 body items 不会再变。`historyDelta(records, after)` 只重算最后一个已完成回合之后的尾段；边界处还有半配对状态（未命名的工具结果、待消费的调用 id）时不切。
- `/api/history` 不带 `after` 返回整份日志（`head` + 全部 body）；带 `after=<seq>` 返回调用方已有前缀之后的尾段：`{head, prefix, items, cursor}`。`head` 是系统提示词，永远整份返回（新快照会移动它，不进前缀）。不静默截断。
- 页面只有一个合并（`live.ts` 的 `mergeHistory`）：`[...head, ...已有.slice(0, prefix), ...items]`；游标是记录 `seq`，只有权威快照（`/api/history` 或 `sync` 帧）推进它，在线事件不推进。
- 跟随：`GET /api/session/stream?session=&after=` 先发一帧 `sync`（同 `history` 形状 + `running`），再发与 `/api/chat` 相同的事件；回合结束（`chat` / `resumeTurn` 的 finally）关闭订阅者。订阅者集合在共享状态上，交接后新生成仍能送到旧生成打开的流。
- 页面在 `running && !streaming` 时接流，断了按 `cursor` 重新 attach（`sync` 是权威快照），失败按 200ms 起退避重试（上限 5s）；不再每 700ms 拉整段历史。`apply` 重挂后从 page-cache 的 `cursor` 续拉。
- JSON 响应在 `accept-encoding` 含 gzip 且 ≥1KB 时压缩；SSE 不经过 `send()`，不缓冲。

验证：`pnpm test history`、`pnpm test live`、`pnpm test contract`、`pnpm probe`（`follow:` 与 `history:` 开头的断言）。
