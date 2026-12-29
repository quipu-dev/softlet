---
description: 用户用 POST /api/restart 让启动器换一个新进程：打断所有会话且不自动续跑，用来生效启动层改动与回收旧模块
---

# restart

入口：`POST /api/restart`（`packages/cell-host/src/main.ts` 启动层）；启动器 `start.js` 收到退出码 75 后重建并同端口起下一代。不是模型工具：`wiring/core.ts` 的接线里没有它。

- 无参数：空 body 或 `{}` 之外的一切（`resume`、`session`、`turnId` 等）返回 400 `restart_takes_no_options`；沿用本地请求守卫；成功返回 202（响应字段见 `/api/contract`）。
- 打断**所有**会话的活动回合：写 `turn/interrupt` 与 `turn/end {status:"interrupted", reason:"restart"}`（runner 的说明写「重启后不会自动续跑，可以手动继续」）；下次启动的回收跳过 `reason:"restart"`，不会自动续跑，读者可用 `POST /api/sessions/resume` 手动继续。
- 退出前顺序：关监听、中止并等待排队中的构建、推 SSE `shutdown`、调用执役生成的 `prepareRestart()`（超过等待上限 `RESTART_TURN_WAIT_MS` 未退出的回合由它补写收尾）、host/jobs shutdown，再以 75 退出。
- 启动器对时间窗内反复 75 判为启动循环并退出 1（阈值见 `start.js`）；页面靠 `/health.bootId` 变化提示「服务端已重启，这一页需要刷新」；转录里这类回合标「未续跑」。
- 什么时候用：改了启动层 `main.ts`（apply 会返回 `bootChanged:true`）、共享状态协议变化、依赖升级、旧模块图累积过多（`/api/generations` 的 `restartSuggested`）。只改 `host.ts` 及其模块图用 `apply`；改启动器 `start.js` 在下次 `apply` 的构建里生效，不需要重启。
- 设置页「宿主」作用域的「重启进程」按钮调用这个端点（二次确认），说明写明打断所有会话、不自动续跑；`onRestart` 由页面传给外壳，外壳只负责按钮。

验证：`pnpm test:e2e tests/e2e/restart.e2e.ts`。
