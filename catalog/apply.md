---
description: 让改完的源码在运行中的 cell 生效——apply 重建产物并按需热替换服务端，页面按读者选择就地更新
---

# apply

入口：工具 `apply`（`packages/cell-host/src/tools.ts`）；`POST /api/apply`、`POST /api/rollback`（`packages/cell-host/src/host.ts`）。

- 重建产物（`start.js --build-only`）串行排队；输入未变直接短路，失败保留 stage 与 `tsbuildinfo`，错误作为工具结果回到模型。
- 产物与当前生成内容摘要相同：返回 unchanged（字段见 `/api/contract`），不建快照、不导入、revision 不动、不打断任何回合。
- 有变化时硬链接快照到 `.softlet/generations/<n>/`，在写缓冲的共享状态视图上创建新生成并 `verify()`，成功后一次性提交并交换：路由、工具、runner、kernel、planner 与静态页面产物全部热替换，进程与端口不变。
- 只交接调用 apply 的那个回合：旧生成写 `turn/end {status:"interrupted", reason:"reload"}`，执役的新生成经共享的待交接队列用新代码继续同一回合（`silent` 通知不进模型上下文）；其它会话的回合与页面发起的 apply 不被打断，旧生成跑完后退役。
- 被取代的代无请求、无回合时退役；保留窗口内的快照留给 `POST /api/rollback`（重新硬链接成新序号再导入，窗口见 `main.ts` 的 `KEEP_RETIRED`）。`GET /api/generations` 暴露代际状态与内存。
- 更新流 `/api/events` 在启动层：revision 变化立即推送，连接不钉住任何一代；页面默认提示「更新」后原子就地换新（新样式预加载，chunk 导入成功才启用），失败保持旧页面；设置页可选择自动更新（流式回合期间等到回合结束）。
- 产物里的 `cell-host/main.js` 与运行中的启动层不同时返回 `bootChanged:true` 并在日志写明：热换仍然发生，但启动层的改动要等 `POST /api/restart` 换进程才生效。

验证：`pnpm test tools contract conversation`；`pnpm test:e2e tests/e2e/hot-reload.e2e.ts tests/e2e/hot-reload-turn.e2e.ts`。
