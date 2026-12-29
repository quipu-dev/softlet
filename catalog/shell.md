---
description: 在 cell 根目录执行 bash 命令；前台预算后转后台任务，超时硬停，输出只保留尾部
---

# shell

入口：`packages/cell-host/src/tools.ts` 的 `shell`；后台任务与日志在 `packages/cell-host/src/jobs.ts`
（见 `catalog/jobs.md`）；模型每轮看到的用法在 `shell` 工具自带的 `prompt`。

- 每次调用都是一个新进程：`/bin/bash`、cwd 为 cell 根、stdin 为 `/dev/null`、没有 TTY。`cd`、环境变量与
  shell 状态不跨调用保留；交互式命令要用非交互参数。
- 命令从第一字节起就是一个隐藏任务：在前台预算 `SHELL_FOREGROUND_SECONDS` 内结束则直接返回
  stdout/stderr/exitCode；否则提升为 `job` 名册里的后台任务，返回 `jobId` 与 `log`。
- 显式 `timeout`（秒）是硬上限：到点结束、不转后台；范围见 `tools.ts` 的
  `MAX_SHELL_TIMEOUT_SECONDS`。
- 输出超过 `MAX_SHELL_LINES` 行或 `MAX_SHELL_BYTES` 时只保留尾部；被截断的前台结果带
  `fullOutputPath`，转后台后的完整日志在 `log`。运行中的输出只是推送，不是完整日志。
- 回合被停止时，尚未转后台的命令连同整个进程组一起结束；已转成 `job` 的任务继续存在（生命周期见
  `catalog/jobs.md`）。
- 没有沙箱：可以 `cd ..`、联网、删除文件；边界是 OS 权限。

验证：`pnpm test tools jobs`。

迁移注意：前台转后台依赖宿主 `JobService`、日志文件与进程组终止；只搬 `shell` 函数而不搬任务注册表，
转后台、停止与日志路径都会失效。
