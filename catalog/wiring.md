---
description: 接线——`wiring/` 里每个文件导出 mount(ctx)，宿主扫描目录把 tools 与 routes 装配成自己的对外面，没有第二张注册清单
---

# wiring

入口：`packages/cell-host/src/wiring.ts`（类型、`assemble`、`discoverWiring`、`matchRoute`、`toolRegistry`）；
接线文件在 `packages/cell-host/src/wiring/`（`core.ts` 挂 read / write / edit / shell / job / apply）；
`host.ts` 在 `createHost` 里发现并挂载，`runner.ts` 把 tools 绑到每个回合（`{ sessionId, turnId }`）。

- 一个接线文件导出一个 `mount(ctx)`，返回 `{ tools?, routes? }`：`tools` 是给模型的入口（自带 `prompt`：
  `snippet` + `guidelines`，进 `<tool_catalog>` 块），`routes` 是给 HTTP 客户端的入口（`method` +
  `/api/…` 的 `:name` 路径模式，自带 `describe` 与可选 `limits`）。目录就是清单：`ls packages/cell-host/src/wiring/`。
- 扫描按文件名排序、`core` 先行；顺序无语义。`ctx` 只借出宿主本来就有的东西（`cellRoot`、`dataDir`、
  `configHome`、`jobs`、`attachments`、`apply`、`baseUrl`、`log`）；接线不承载实现，实现留在原处。
- 装配拒绝需要猜的情况：工具重名、缺 `snippet` 或 `description`、路由重复或能匹配同一路径、同一 `limit`
  两个值、模式不合法。加载/装配失败让这一代被拒绝接管，旧生成继续服务；`verify()` 换新代前再查一遍。
- `/health.tools`、`/api/contract`（`tools`、`endpoints`、`limits`）、`allowedTools` 与 `<tool_catalog>` 块
  都由装配结果派生；`apply` 返回的 `addedTools` / `removedTools` 是两代 `shared.toolNames` 之差。
- 页面不进接线：`.stage` 正文由 `ui/App.tsx` 自己 import；上下文块词表在 `blocks.ts` / `prompt.ts`。

验证：`pnpm test wiring tools blocks contract`。决策见 ADR-5XB230Y0。
