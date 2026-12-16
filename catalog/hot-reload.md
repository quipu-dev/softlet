---
description: 进程不重启地热替换宿主生成：apply 后路由、工具、内核与页面产物换新，页面按读者选择就地更新，启动层是唯一不可热换的部分
---

# hot-reload

入口：`packages/cell-host/src/main.ts`（稳定启动层）与 `packages/cell-host/src/host.ts`（可替换生成）；`PUT /api/port` 热切换监听端口。

- 启动层持有 HTTP 监听、端口、共享热状态（会话、回合、收件箱、任务、附件）。
- 每次 apply 把新产物复制到独立快照目录 `.softlet/generations/<n>/`，用模块解析钩子把 `@softlet/*` 指向该快照，整个模块图都是新的，不从 ESM 缓存里复用旧模块。
- 旧快照保留最近几代，供仍在运行的旧回合继续使用；新请求立即落到新生成。
- `PUT /api/port` 先原子写回 `config.json` 再在新端口起监听（失败回滚配置、保留旧监听），成功后关闭旧监听，不需要重启。
- 页面产物每代随快照提供：`/api/ui` 发布 entry/css/vendor，`/api/events`（SSE）推送 revision 变化；页面默认提示「更新」后原地换 chunk（共享 vendor React），设置页可开启自动更新；vendor 变化或新进程才整页刷新。
- 唯一需要重启（由外部拉起进程）的是启动层 `main.ts` 自身或 `start.js` 的启动流程；见 `docs/hot-reload.md`。

验证：`pnpm test turn resume-notice contract`；`pnpm test:e2e tests/e2e/hot-reload.e2e.ts tests/e2e/hot-reload-turn.e2e.ts`。
