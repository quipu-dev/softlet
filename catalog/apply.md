---
description: 让改完的源码在运行中的 cell 生效——apply 重建产物并热替换服务端，页面刷新仍是显式操作
---

# apply

入口：工具 `apply`（`packages/cell-host/src/tools.ts`）；`POST /api/apply`（`packages/cell-host/src/host.ts`）。

- 重建产物（`start.js --build-only`）串行排队，构建失败时旧产物继续服务，错误作为工具结果回到模型。
- 构建成功后把 `dist/` 快照到 `.softlet/generations/<n>/` 并导入新的 `host.js` 生成：路由、工具、runner、kernel、planner 与静态页面产物全部热替换，进程与端口不变。
- 运行中的回合被交接：旧生成写 `turn/end {status:"interrupted", reason:"reload"}` 结束该步，新生成用新代码继续同一回合（同一回合下一步即可调用新工具）。后台任务与会话存活。
- 启动层本身不热换（见 `docs/hot-reload.md`）；revision 加一，页面不自动刷新，浮层提示「界面已更新，刷新后生效」。

验证：`pnpm test tools contract`；`pnpm test:e2e tests/e2e/hot-reload.e2e.ts tests/e2e/hot-reload-turn.e2e.ts`。
