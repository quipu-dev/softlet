---
description: 宿主级后台任务：长命令不阻塞回合，可跨回合等待，重启即结束
---

# jobs

入口：`packages/cell-host/src/jobs.ts`；工具 `job`；浮层的「任务」tab 看输出与停止。

- `shell` 默认在前台等 60 秒，没结束就转后台并返回 `jobId`。
- `job start` 返回 id，可带一个短 `label`；没有 label 时任务行从命令里派生。
- `job start` / `job list` / `job read` / `job wait` / `job stop` 按 id 操作。
- 任务行第一行是标签（或派生标签），完整命令在第二行（与标签相同时不重复），展开后还有命令、任务 id 与日志。
- 名册是全宿主的；任务来自别的会话时，行上标出来源会话。
- 完整日志在 `.softlet/jobs/`；任务归宿主，跨回合存在，宿主退出或重启即结束。
- 模型要结果用 `job wait`，不要 `sleep` 轮询。

验证：`pnpm test -- jobs`。

迁移注意：宿主必须有任务注册表与前台转后台的预算；只搬 UI 不搬 `shell` 的转后台逻辑，任务 tab 会是空的。`label` 只活在内存名册里，不写会话记录。
