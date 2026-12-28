---
description: 进程不重启地热替换宿主生成：apply 后路由、工具、内核与页面产物换新，生成有登记/回收，启动层是唯一不可热换的部分
---

# hot-reload

入口：`packages/cell-host/src/main.ts`（稳定启动层与生成登记）；`packages/cell-host/src/host.ts`（可替换生成）；`PUT /api/port` 热切换监听端口。

- 启动层持有 HTTP 监听、端口、共享热状态（会话、回合、收件箱、任务、附件）、生成登记（序号/快照/摘要/工具/请求计数/状态）、更新流 `/api/events`（revision 变化即时推送）与构建/快照循环。
- 共享状态切换是事务性的：`createHost` 收到写缓冲视图，返回且 `verify()` 通过才提交；`SharedState.protocol` 不匹配的新生成被拒绝加载。生成失败/导入失败/自检失败都不改旧生成与共享状态。`verify()` 还校验 live 会话的 format 都在本构建已知集合内（不支持的 format 拒绝换代码并列出 session id 与 format）。
- 跨代共享的会话对象保留创建它的那一代的类：新代码只依赖 `LiveSession` 的成员（`id` / `header` / `records()` / `refresh()` / `title()` / `append()`），写入走 `appendRecord()` / `appendCurrentRecord()`；对继承对象调用这一代新加的方法在类型层就被挡住。
- 每次有变化的 apply 把 `dist/` 硬链接成独立快照 `.softlet/generations/<n>/`，用模块解析钩子把 `@softlet/*` 指向该快照，整个模块图都是新的。旧生成进入 retiring，没有请求与属于它的回合后 retired，只清理超出保留窗口（`main.ts` 的 `KEEP_RETIRED`）的 retired 快照。
- 交接只针对调用 apply 的回合，经共享的 `pendingHandoffs` 队列由当前执役的生成恢复；超过等待上限（`host.ts` 的 `HANDOFF_WAIT_MS`）不退出会写可见通知并再次 abort。
- `PUT /api/port` 先原子写回 `config.json` 再在新端口起监听（失败回滚配置、保留旧监听），成功后关闭旧监听，不需要重启。
- 页面产物每代随快照提供：`/api/ui` 发布 entry/css/vendor；页面默认提示「更新」后原子就地换 chunk（共享 vendor React，新样式预加载并在导入成功后启用），vendor 变化或新进程才整页刷新。
- 启动层改动不会被热换：产物里 `cell-host/main.js` 与运行中的启动层不同时，apply 结果带 `bootChanged:true` 并写明要换进程才生效。用户端点 `POST /api/restart`（无参数，见 `catalog/restart.md`）让启动器以退出码 75 起新进程；共享状态协议变化、外部依赖升级也走它。已加载的旧模块无法卸载，换进程是唯一的回收方式；见 `docs/hot-reload.md`。

验证：`pnpm test turn resume-notice contract conversation`；`pnpm test:e2e tests/e2e/hot-reload.e2e.ts tests/e2e/hot-reload-turn.e2e.ts tests/e2e/restart.e2e.ts`。
