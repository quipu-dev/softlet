# 页面跟着回合的流看，历史按回合边界增量拉

- 状态：已接受
- 日期：2026-12-21
- 相关：ADR-923PNTNW（流式草稿落盘、刷新后轮询续看）、ADR-WHQ1V4C9（接口契约是事实）、ADR-GYFSASF8（冻结系统提示）、ADR-X8944PNQ（改核心会话流程的规矩）

## 背景

远程连到细胞（SSH 端口转发）时带宽能到每秒十几兆。一个页面在回合运行时每 700ms 拉一次 `/api/history`，
响应是整段会话的投影（实测 2.7MB 的日志投影成 1.29MB，未压缩）：O(会话体积) × 1.43/s，每个标签页各一份。
`apply` 交接还会把页面的 chat 流打断：页面没有重新接流的路径，只能退化成这条轮询直到回合结束。

## 决定

1. **回合边界是投影边界**：`turn/end` 之前的 body items 不会再变。`historyDelta(records, after)` 只重算
   最后一个已完成回合之后的尾段；边界只在该处没有半配对状态（`unnamed` 结果、待消费的 `batch`）时才用。
   系统提示词单独放 `head`，永远整份返回（它会被新快照移动，不进前缀）。
2. **一个游标、一个合并**：`/api/history` 增加 `after=<seq>`，响应为 `{cell, session, head, prefix, items, cursor, hasMore, nextCursor}`；
   不带 `after` 时 `prefix` 为 0、`items` 是全部 body。页面 `mergeHistory` 只有一处：`[...head, ...已有.slice(0, prefix), ...items]`。
3. **跟随走会话流**：新增 `GET /api/session/stream?session=&after=`，先发一帧 `sync`（与 `/api/history` 同形状 + `running`），
   再发与 `/api/chat` 相同的事件；回合结束（`chat` / `resumeTurn` 的 finally）关闭所有订阅者。页面不再轮询 `history`：
   `running && !streaming` 时接流，断了按 `cursor` 重新 attach（`sync` 是权威快照），失败按 200ms 起退避重试（上限 5s）。
4. **订阅者集合在 `shared` 上**：交接后新生成仍能把事件送到旧生成打开的流；一个 follower 只是闭包在自己响应上的 `{send, close}`。
5. **JSON 压缩**：`send()` 对 `accept-encoding: gzip` 且 ≥1KB 的 JSON 压一次（SSE 不经过它，流不缓冲）。
6. **契约**：铸新 `CONTRACT_FORMAT`；`history.cursor` 由 `"none"` 改为 `"seq"`；新增端点与 `sync` 事件。
7. **任务日志按 offset 增量读**：展开的运行中任务行用已有的 `offset/next` 只取新增部分，不再每次重读尾部。

## 后果

- 正面：跟随时只有增量事件；重挂、重连、回合结束的补拉只覆盖当前回合；整段 history 只在首屏与切会话时出现（且 gzip）。
- 正面：`apply` 交接后页面自动重接，不再掉回全量轮询。
- 负面：游标只能切在 `turn/end`，一个很长的回合每次重挂都会重传该回合的尾段。
- 负面：`history` 响应形状变了（`messages` 拆成 `head` / `items` 加 `prefix` / `cursor`），所有消费者随之更新。

## 备选

- 记录级增量（宿主发原始记录，页面自己 fold）：两套投影漂移。
- 只降频（700ms→3s）：仍是 O(会话体积)。
- 事件缓冲 + 按事件序号重放：多一个游标与一份缓冲；记录 `seq` 已经够用，断线用 `after=` 补拉即可。

## 复看条件

一个回合的尾段大到每次重挂都心疼时（回合内再切分投影边界）；或出现第三个客户端需要不靠 `/api/history` 也能重建会话。
