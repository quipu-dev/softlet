---
description: 回合进行中的插话：投递即写日志，在模型下一次请求前送达，并在读到位置把过程区劈开
---

# steering

入口：`packages/cell-host/src/inbox.ts`（收件箱）、`packages/cell-host/src/host.ts`（`POST /api/steer`）、`packages/planner/src/conversation.ts`（接纳与 `<softlet:interjection>`）、`packages/cell-host/src/runner.ts`（读到事件）、`packages/cell-host/src/history.ts`（读到投影）、`packages/shell/src/transcript.ts`（`said` 气泡）、`packages/shell/src/components/Turn.tsx`（劈开渲染）、`packages/cell-host/ui/App.tsx` 与 `live.ts`（发件箱、等待态与在线投影）。

## 宿主侧

- `POST /api/steer` 接收 `{session?, text, images?}`，返回 202 `{steered, session, turnId, seq}`；该 session 没有回合在跑时 409 `no_turn_is_running`（那种情况走 `/api/chat`）。
- 投递即写日志：一条 `message/user` 带 `steer: true` 与 `turnId`。界面、其它标签页、下一次投影都看得见。
- 被哪个请求带走，由 `turn/request {turnId, seqs}` 记下来：这是"读到"的唯一凭据。每次请求都写，`seqs` 为空也写——这条记录的存在本身是"这个会话的宿主会记请求"的证据，缺了它，一个"每句话都没被读到"的新会话会被当成旧日志。
- 提示词按 `turn/request` 的位置发出被带走的那句话（= 模型实际收到的末尾），未读到与旧日志才按送达位置。这样下一轮的 prompt 是上一次请求的延长，模型读到的历史等于它经历过的历史（ADR-B3JT3QGH）。
- 投影永远不改包装、不重发、不丢消息：同一段历史的文本必须稳定，否则前缀缓存从改动点起整段失效。
- 接纳点是每次请求前：planner 拼好这一轮消息（含工具结果）之后、发请求之前接上，按到达顺序；一次请求只取一次，重试不重放。
- 水位：只接本次运行历史基线之后的条目；更早的已被投影覆盖，丢弃以免送两遍。
- 被停止的回合不丢：已写日志的条目留在历史里；续跑时未读插话按送达位置作为普通历史消息发送（仍带 `<softlet:interjection>` 包装），不补记成 `turn/request`。
- 不打断当前请求；`stop` 与插话是两件独立的事。
- 投影包 `<softlet:interjection>`；块更新与任务事件不包（它们各自带自己的标签）。
- 请求携带插话时，宿主按请求顺序发 `{type: "steer", seq, text, time?, images?}`；同一次请求里的块更新仍发 `context`，两类事件保持请求内的相对顺序。这是在线页面唯一能据此放置插话边界的事实。

## 界面：先是一条消息，然后才是边界

- 点「插话」后，那句话先作为**普通用户气泡**挂在记录流末尾，标记「插话中」；此时它**不在** `items` 里，所以它不是历史、不算边界、不参与步数与状态判定。
- 202 只确认送达：气泡改为「等待模型读到」，仍不进入 `items`，不切过程块。等待条目带日志 `seq`，按 session 区分。
- 只有收到宿主的 `steer` 事件才把这句话插入转写末尾，成为过程分界；思考、工具、上下文事件都不是读到的证据。已有的过程行归属不变，读到之后的输出才进入新块（ADR-CXHWE4YC）。
- 送达 ≠ 读到：`history` 投影按首次列出该插话的 `turn/request` 位置放置；`read === false` 的那句不是边界，显示在该回合答案之后。运行中的回合标「插话 · 等待模型读到」，回合结束后标「插话 · 本轮未读到」——它没影响那段答案，所以不该画在答案前面。
- 页面在刷新、回合结束或收到路径结束后以 `history` 为准：日志里出现的等待条目（按 `seq`）清掉本地等待气泡，已读与未读都按日志位置显示。
- 过程块的第一个带状态点、时长、步数、工具名；插话开的那个只写「继续」，因为那些数字属于整个回合。
- 运行中的计时器挂在**最后一块**的底部；确认之后新块还没有行时，它是插话气泡下面的一条独立行。
- 失败落在气泡自己身上：409（回合已结束）自动改投 `/api/chat`，那句话成为新回合的第一句，标记消失；其它拒绝标「未送达」，连接断标「未确认」。失败或未确认的最后一条等待气泡挂「重发」。
- 重发之前先对账：日志里已经有一条同样的话（按文本与条数配对，时间在点击之后）就转正、不重发 —— 否则续跑会把同一句话读两遍。
- 对账只在三个时刻发生：`/health` 从断到连、`bootId` 变了（换了一代进程）、回合结束。没有定时器。
- 发件箱不参与历史合并（`applyHistory`）；等待中的气泡留在自己那一层，日志里已有对应 `seq` 时由日志行接替。刷新不会丢。
- 发起流的标签页通过自己的 SSE 收到读到事件；另一标签页跟着 `/api/session/stream` 收到同一批事件，回合结束后由 `history` 显示。

验证：`pnpm test inbox`、`pnpm test history`、`pnpm test live`、`pnpm test request-events`、`pnpm test transcript`、`pnpm probe`（`steer:` 开头的断言）。
