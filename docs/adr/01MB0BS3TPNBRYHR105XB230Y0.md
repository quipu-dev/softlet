# 接线目录取代工具与路由的注册清单

- 状态：已接受
- 日期：2026-12-29
- 相关：ADR-77ZHF4WP（上下文块与冻结提示词）、ADR-MJYW513X（外壳与页面边界）、ADR-SSF2QWMF（内核按用例裁剪，删过能力注册表）

## 背景

一个能力要在宿主里活起来，今天得同时改四处共享文件：`tools.ts` 的 `CELL_TOOL_NAMES`、`TOOL_PROMPTS`
与 `createCellTools` 的注册表，`host.ts` 的 `route()` if 链，`contract.ts` 的 `ENDPOINTS`，以及
`ui/App.tsx` 的页面接线。这些文件是所有能力共用的，每加一个能力都要改它们：一个能力一份改动，就多一个
冲突面；同一份事实又在两处出现（路由与 `ENDPOINTS`、工具与 `TOOL_PROMPTS`），只能靠测试和人工对齐。

`catalog/` 与 `docs/adr/` 已经采用另一种形态：一个能力/决定一个文件、没有中心索引、`ls` 就是清单，
唯一性靠检查器（`pnpm adr:check`）而不是一张必须被所有人写的表。代码装配层没有跟上。

## 决定

1. **`packages/cell-host/src/wiring/` 是接线目录**：一个文件一条接线，导出
   `mount(ctx): { tools?, routes? }`。宿主在 `createHost` 里扫这个目录（按文件名，`core` 先）并逐个挂载，
   没有第二张清单。`apply` 的新生成重新扫描，因此增删接线不需要重启。
2. **接线只接线**：它列出宿主对外暴露的东西并指向实现；实现留在原处（`tools.ts`、能力自己的目录、别的包）。
   `ctx` 只借出宿主本来就有的东西（`cellRoot`、`dataDir`、`configHome`、`jobs`、`attachments`、`apply`、
   `baseUrl`、`log`），不加注册、回调、生命周期、顺序、依赖、权限或配置 schema。
3. **`facts` 并入路由**：一条路由自带 `describe`（`request?` / `response`）与可选 `limits`；
   `/api/contract` 的 `endpoints` 与 `limits` 由基础事实加上接线路由投影而来，`ENDPOINTS` 不再手抄。
   宿主自己的端点（health、会话、chat、apply 等）仍留在 `host.ts` 与 `contract.ts`。
4. **工具自带 `prompt`**（`snippet` + `guidelines`），与实现写在一起；`TOOL_PROMPTS` 与
   `CELL_TOOL_NAMES` 删除。`<tool_catalog>` 块、`/health.tools`、`allowedTools` 与
   `/api/contract.tools` 都从装配结果派生。工具执行额外接收本回合的 `{ sessionId, turnId }`。
5. **页面不进 wiring**：`.stage` 是 cell 自己的正文，`ui/App.tsx` 想 import 哪个组件就 import 哪个，
   不做 UI 槽位。上下文块词表也留在 `blocks.ts` / `prompt.ts`。
6. **装配拒绝需要猜的情况**（`wiring.ts` 的 `assemble`）：工具重名、缺 `snippet` / `description`、
   路由重复、两条路由能匹配同一路径（遮蔽）、同一 `limit` 两个值、模式不合法。顺序按文件名、无语义；
   `verify()` 在换新代前再查提示词与契约。加载或装配失败让这一代拒绝接管，旧生成继续服务。
7. `createHost` 多一个可选的 `wiring` 参数：测试直接传装配好的接线，运行中的宿主从目录发现。

## 后果

- 正面：`host.ts`、`contract.ts`、`tools.ts`、`App.tsx` 不再是能力的注册清单；一个能力只加自己的文件。
- 正面：契约不再双写——端点存在是因为路由存在，描述就在 handler 旁边。
- 正面：`ls packages/cell-host/src/wiring/` 就是宿主对外暴露面的清单，与 `ls catalog/`、`ls docs/adr/` 同构。
- 负面：`CellToolName` 这类编译期字面量联合没有了（工具名是 `string`，靠装配检查）；工具与路由的顺序
  不再有语义，需要顺序的地方得自己表达，不能靠数组位置。
- 负面：工具与契约在 `createHost` 时依赖 wiring 目录存在；`wiring/` 为空会拒绝接管（核心工具也在里面）。
- 中性：`/api/contract` 的字段不变，只多出接线路由投影的那部分。

## 复看条件

能力多到接线目录本身成为冲突点；或者有 cell 需要一种不经过目录扫描的装配方式（例如没有文件系统的打包目标）。
