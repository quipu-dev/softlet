# 命令跟着回合走，长活交给 job

- 状态：已接受
- 日期：2026-12-08
- 相关：ADR-NNWQEKG7（read 与 shell 分工）、ADR-AJD31W2D（重启语义）

## 背景

`shell` 只杀 bash：`spawn(command, {shell: "/bin/bash"})` 被 SIGTERM 后，管道里的孙进程继续
跑；`abortSignal` 就在 `ToolContext` 里，宿主却没有转给工具。回合被停止时命令还在跑，人只能
去关后端。运行中的输出要等整条命令结束才回到模型和页面；要起一个服务、之后再查日志，只能
自己拼 `nohup` + pid 文件 + 端口文件，且 `pkill -f` 会误杀自己的 shell。

## 决定

1. `shell` 以 `detached` 启动，abort 与超时对**进程组**发信号（SIGTERM，1 秒后 SIGKILL）。
2. 结果结构化：`exitCode` 之外有 `timedOut`、`timeoutMs`、`aborted`；中止记 130，超时记 124。
3. 运行期输出经 `ToolContext.reportProgress` → kernel `tool_progress` 事件 → SSE 实时显示，
   约 400ms 合并一次；会话只留最终结果，完整输出在 spill 文件。
4. 新增 `job` 工具：`start` 起后台任务并返回 id，`list`/`read`/`stop` 按 id 操作；日志在
   `.softlet/jobs/`，任务是宿主的子进程，宿主退出时一起消失。
5. `read` 对图片返回类型、字节与像素尺寸，不返回字节内容；页面经 `GET /api/raw?path=` 显示。

## 后果

- 正面：停止回合真的停止命令；长命令可看、可停、可后台。
- 正面：`pkill -f` 不再是唯一手段，误杀自己这类事故有了替代路径。
- 负面：`reportProgress` 在工具执行期间异步写事件，顺序靠一条链串行化，日志量仍受事件数影响。
- 负面：`job` 没有持久化；宿主重启后任务与句柄一起消失。
- 负面：图片只进页面不进模型——当前供应商只吃文本，这个限制写在工具结果里。

## 备选

- 只杀 bash 并在 UI 提示「可能残留」：等于把问题推给使用者。
- 后台任务用系统 `nohup`：不跨重启，也拿不到结构化句柄。

## 复看条件

接入支持图片输入的模型，或需要任务跨宿主重启存活时。

## 更新

2026-12-08：`deepseek-flash` 已支持图片输入，第 5 条（图片只给元数据）与“供应商只吃文本”
的代价作废；`read` 现在把图片准入为附件并送进上下文，见 ADR-JYXS44C5。
