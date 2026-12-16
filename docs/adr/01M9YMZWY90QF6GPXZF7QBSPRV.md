# 用户端点重启进程：不自动续跑，启动器以 75 重新拉起

- 状态：已接受
- 日期：2026-12-16
- 相关：ADR-3AZ90DG0（进程内热替换生成）、ADR-CWAR2FFJ（生成生命周期与单一回合交接）、ADR-AJD31W2D（旧的 75 重启契约）、ADR-AZKEYWBV（主动重启的强制续跑预算）
- 推翻：ADR-3AZ90DG0 第 6 条里“删除 `POST /api/restart` 与启动器退出码 75 循环”的部分；ADR-AJD31W2D 的其余形状（`resume` 参数、`.softlet/restart` 标记、双续跑预算）不恢复

## 背景

热替换把“改代码要重启”撑到了只剩启动层（`main.ts`）、共享状态协议、原生依赖与已加载模块图的内存增长。这几条都只有换进程能闭合，但软件里没有任何触发方式：`/api/generations` 只能提示 `restartSuggested`，改启动层也只能等外部重新拉起。与此同时，热替换本身刻意只交接调用 `apply` 的那一轮，而进程换代的语义本来就是「所有会话一起断开」——把它做成模型工具会让模型在 `apply` 与 `restart` 之间做选择，还带着自己把宿主换掉的能力。

## 决定

1. **只做用户端点，不做模型工具。** `POST /api/restart` 由稳定启动层提供（重启是进程级动作，不能放在可热换的生成里）。无参数：空 body 或 `{}` 之外的一切（`resume` / `session` / `turnId` 等）一律 400 `restart_takes_no_options`；沿用本地请求守卫；响应 202 `{ok:true, restarting:true, interrupted}`。`CELL_TOOL_NAMES` 不变。
2. **语义是「全员中断、不自动续跑」。** 启动层通过执役生成的 `prepareRestart()` 给每个活动回合打 `restart` 标记并 abort，runner 写 `turn/end {status:"interrupted", reason:"restart"}` 与明显说明「重启后不会自动续跑，可以手动继续」的 notice；2.5 秒内未退出的回合由 `prepareRestart()` 补写悬空调用结果、`turn/interrupt` 与 `turn/end`。下次启动的 `reclaimInterruptedTurns()` 跳过 `reason:"restart"`（与 `"user"` 并列），回合保持可手动续跑（`POST /api/sessions/resume` 不设上限）。
3. **退出码 75 是请求换代的信号。** 启动层先关监听与 SSE（推 `shutdown`）、中止并等待排队中的构建、调用 `prepareRestart()` 与 host/jobs shutdown，再以 75 退出。启动器看到 75：有输入移动就重建，然后同端口起新进程；10 秒内出现第 4 次 75 视为启动循环，直接退出 1。
4. **不恢复旧重启机制的其余部分**：没有 `restart` 工具、没有 `resume: "force"` 参数、没有 `.softlet/restart` 意图文件、没有强制/自动两套续跑预算（`turn.ts` / `resume-notice.ts` 里识别旧记录的 `force` 分支保留，只为读旧日志）。
5. **`apply` 不再对启动层改动撒谎。** 产物里 `cell-host/main.js` 与运行中启动层摘要不同时，`POST /api/apply` 的结果带 `bootChanged:true` 并在日志末尾写明它要等 `POST /api/restart` 换进程才生效；进度仍会热换（新启动层与新生成同在一份快照里）。
6. **页面与历史沿用 restart 语义。** 页面靠 `/health` 的 `bootId` 变化判出 `restart` 并继续提示「服务端已重启，这一页需要刷新」；转录里 `reason:"restart"` 的回合现在是 `stopped`（「未续跑」），不再假装会被自动续跑。

## 后果

- 正面：内存回收、启动层生效、共享状态协议升级、依赖换代都有一个人能按的入口，不必再靠敲命令或外部脚本。
- 正面：模型工具面与提示词不增加工具，也不复活强制续跑预算和意图标记；启动器循环只有退出码与一个窗口上限。
- 正面：用户重启后每个回合的日志有确定结局（`interrupted/restart`），不会在下次启动被当成崩溃自动续跑并消耗崩溃预算。
- 负面：重启打断所有会话是刻意选择，正在跑的回合必须读者手动继续；从旧启动层交接下来的回合若由改动前的生成托管，`reason` 可能记成 `"user"`（同样不自动续跑，只是显示为「已停止」）。
- 负面：启动层先回 202 再关监听，中间极短窗口的请求会得到 503 `restarting`；已结束的 SSE 由页面重连后的 `bootId` 差异兜底。
- 负面：`main.ts` 与 `start.js` 各多一段生命周期代码，`POST /api/restart` 本身要一次外部重启才能在这棵树里上线。

## 备选

- 把 `restart` 工具加回模型工具面：模型要在 `apply` / `restart` 之间选，提示词与目录都要写规则，还要防它把自己换掉；收益与端点相同。
- 不给触发方式，只让 `apply` 提示 `bootChanged` 并靠人工 `kill`/`node start.js`：零代码，但内存增长与启动层改动仍然没有软件内答案。
- 恢复 softlet 的整套 restart（意图文件、`resume: force`、双预算、页面按钮）：为早已不存在的高频重启场景付复杂度。

## 复看条件

模型在真实工作里频繁需要换进程（例如经常改 `main.ts`）以致每次都找外部操作；或页面需要一个可见的「重启进程」按钮（端点已就绪，只差设置页入口）。
