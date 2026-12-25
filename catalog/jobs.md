---
description: 宿主级后台任务：长命令不阻塞回合，可跨回合等待，热替换不打断，进程退出即结束
---

# jobs

入口：`packages/cell-host/src/jobs.ts`；工具 `job`；浮层的「任务」tab 看输出与停止。

- `shell` 的前台预算、转后台与进程组语义见 `catalog/shell.md`。
- `job start` 返回 id，可带一个短 `label`；没有 label 时任务行从命令里派生。
- `job start` / `job list` / `job read` / `job wait` / `job stop` 按 id 操作。
- 任务行第一行是标签（或派生标签），完整命令在第二行（与标签相同时不重复），展开后还有命令、任务 id 与日志。
- 页面名册是全宿主的；任务来自别的会话时，行上标出来源会话。模型的 `job list/read/wait/stop` 只认本会话
  的任务，跨会话 id 返回 `unknown_job`。
- 完整日志在 `.softlet/jobs/`；任务归宿主，跨回合存在，热替换不结束它，宿主进程退出时结束。
- 模型要结果用 `job wait`，不要 `sleep` 轮询。

验证：`pnpm test jobs`。

迁移注意：宿主必须有任务注册表与前台转后台的预算；只搬 UI 不搬 `shell` 的转后台逻辑，任务 tab 会是空的。`label` 只活在内存名册里，不写会话记录。

## 结束通知

- 任务结算时写一条 `message/context`（`mode: "event"`，块名 `job`）：`<softlet:event kind="job">` 里是一行状态（含退出码）、限长的输出尾部（`host.ts` 的 `JOB_EVENT_BYTES`）与“完整内容用 job read”。
- 不唤醒：回合在跑就搭下一次请求；回合不在跑就等下一条用户消息时作为历史被读到。
- 有 `job wait` 等待者的任务不产生事件（等待就是收集）；隐藏的 `shell` 也不通知。
- 不折叠（合并会让当次请求与下一回合的投影不一致，前缀缓存从合并点起失效一次）；并发上限（`CELL_LIMITS.jobs`）就是一次请求的事件上限。
- 界面显示一行“后台任务已结束”。

验证：`pnpm test jobs`、`pnpm test inbox`、`pnpm probe`（`job notice:` 开头的断言）。
