# ADR-0049：回合按 session 并发，重启恢复全部打开回合

- 状态：已接受
- 日期：2026-12-09
- 相关：ADR-0046（回合是持久实体）、ADR-0038（端口与重启契约）、ADR-0047（改核心会话流程的规矩）

## 背景

宿主原来只有一个 `busy` / `active`：同一时刻只能跑一个回合，切换 session、停止、续跑都被全局状态挡住。一个细胞有多个 session 时，这既不是日志要求，也不是用户要求；它只是单回合实现的副作用。

同时，重启后的自动续跑只续跑“当前 session”。两个 session 都在交互时，这会留下一个不稳定的 tie-break：哪个 session 继续，取决于时间戳；另一个看起来被暂停。用户必须先切过去再手动继续。

## 决定

1. **每 session 一个活动回合**。`turns: Map<sessionId, TurnController>`；同一 session 第二次 `chat` 返回 409 `session_busy`，不同 session 可以同时运行。
2. **一个宿主进程**。`SessionFile` 注册表保证每个 session 只有一个内存写者；跨进程仍由启动器的单实例检查拒绝。
3. **不设全局并发上限，不排队**。`reason: "user"` 以外的 open / interrupted 回合全部恢复；重启前开了多少 session 是用户的状态，宿主不替用户选择。provider 的 429、OS 的资源限制就是外部边界；失败按 session 可见。
4. **每回合 `MAX_AUTO_RESUME = 2`**。这是崩溃重试上限，不是并发策略：一个回合已经让进程崩了两次，就写 `turn/end interrupted` 和一条 notice，用户可手动 resume。
5. **重启标记**。`POST /api/restart` 在退出 75 前写 `.softlet/restart`；下次启动消费它，给 open 回合写 `turn/interrupt reason: "restart"`，没有标记则是 `crash`。不 abort 正在跑的 controller：abort 会写成 `reason: "user"`，反而让自动续跑跳过。
6. **幂等**。`turn/interrupt`、`turn/end`、`turn/resume` 带 `eventId`（`${turnId}:interrupt` 等）。启动扫描中途崩溃，下次不会重复写。
7. **每 session 错误隔离**。一个恢复失败写 notice 并关闭该回合，不阻塞其他 session。
8. **构建是全局写路径**。`apply` 的构建串行排队；运行中的回合继续使用旧产物，新产物由下一次启动加载。
9. **事实暴露**。`/health` 返回 `running`（当前 session）、`runningSessions` 和 `turns`；`/api/sessions` 每个 session 带 `running`；`/api/history` 带 `hasMore` / `nextCursor`，不做静默截断。
10. **`current` 是界面偏好**，不是回合路由。回合路由使用请求里的 session id，缺省才落到当前 session。

## 后果

- 正面：两个 session 同时交互时，重启后两个都继续；停止其中一个不影响另一个。
- 正面：同一 session 的写者仍然唯一；日志顺序和 `turn/*` 生命周期不变。
- 负面：多个 session 同时恢复会同时发起模型请求；这是用户状态，不是宿主可以静默裁剪的东西。
- 负面：没有全局 cap，宿主可能被大量并发恢复拖慢或 OOM；失败可见，外部修复或用户停掉 session。
- 负面：`apply` 在回合中会排队；构建慢时工具调用会等。

## 备选

- 只恢复最后活跃 session：并发下 tie-break 不稳定，用户体验不对称。
- 全局并发上限 + 队列：把资源策略做进宿主，替用户决定先恢复谁；与“尽力恢复”冲突。
- 全局 circuit breaker：同样替用户决定停止恢复；失败应可见，由用户停。

## 复看条件

真实部署出现大量 session 同时恢复导致宿主 OOM、provider 持续 429 且按 session 报错无法操作，或每回合重试上限在真实崩溃循环中仍然不够可见。届时先加用户可见的本地配置，默认关闭，不做自动选择。
