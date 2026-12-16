---
description: 让改完的源码在运行中的 cell 生效——apply 重建产物并热替换服务端，页面按读者选择就地更新
---

# apply

入口：工具 `apply`（`packages/cell-host/src/tools.ts`）；`POST /api/apply`（`packages/cell-host/src/host.ts`）。

- 重建产物（`start.js --build-only`）串行排队，构建失败时旧产物继续服务，错误作为工具结果回到模型。
- 构建成功后把 `dist/` 快照到 `.softlet/generations/<n>/` 并导入新的 `host.js` 生成：路由、工具、runner、kernel、planner 与静态页面产物全部热替换，进程与端口不变。
- 运行中的回合被交接：旧生成写 `turn/end {status:"interrupted", reason:"reload"}` 结束该步，新生成用新代码继续同一回合（同一回合下一步即可调用新工具）。后台任务与会话存活。
- 启动层本身不热换（见 `docs/hot-reload.md`）；revision 加一，`/api/events` 通知页面：默认浮层提示「更新」点击就地换新，设置页可选择自动更新（流式回合期间等到回合结束）；只有新进程才提示「刷新」。
- 构建按依赖层并行、TypeScript 增量、UI 输入未变时跳过 Vite；失败仍整体回滚旧产物。

验证：`pnpm test tools contract`；`pnpm test:e2e tests/e2e/hot-reload.e2e.ts tests/e2e/hot-reload-turn.e2e.ts`。
