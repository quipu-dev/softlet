# 热替换与热更新

这个 cell 的设计目标是：模型调一次 `apply`，然后**进程不退出、端口不变**，路由、工具、
runner、kernel、planner 和页面产物全部换新。换代码只有 `apply`；没有 `restart` 工具。进程换代只有用户端点 `POST /api/restart`，
它打断所有会话且不自动续跑（见下文「用户重启」）。
页面更新默认由读者触发：`apply` 只在**产物真的变了**时让 revision 加一，浮层提示「更新」，
点一下就地换新；设置页可改为自动（等流式回合结束后应用）。只有新进程才提示整页刷新。

## 结构

| 层 | 文件 | 是否热换 | 持有 |
|---|---|---|---|
| 启动层 | `packages/cell-host/src/main.ts` | 否 | HTTP 监听、端口、共享状态、生成登记与回收、`/api/events` 推送、`POST /api/restart`、构建与快照 |
| 生成 | `packages/cell-host/src/host.ts` 及其整张模块图 | 是 | 全部路由（除 `/api/events` 与 `/api/restart`）、工具、runner、配置逻辑 |
| 内核 / planner / session | `packages/kernel`、`packages/planner`、`packages/session` | 是 | 通过 `@softlet/*` 解析到当前生成的快照 |
| 页面产物 | `packages/cell-host/ui`、`packages/shell` → `dist/cell-host/shell/` | 是（更新后生效） | 静态文件从本代快照读取 |
| 启动器 | `start.js` | 否（但 `apply` 会启动新的 `node start.js --build-only` 进程，改动在下一次 apply 的构建里生效） | 依赖检查、构建、拉起入口、退出码 75 的换代循环 |

共享状态（字段清单以 `packages/cell-host/src/state.ts` 为准）放在一个普通对象上，由启动层创建、所有
生成共用：会话与当前会话、活动回合、收件箱、后台任务、附件、待交接回合队列都在这里。
`shared.protocol` 声明这份共享对象的形状版本（`GENERATION_PROTOCOL`）；带着不同
版本协议的新生成会被拒绝加载，旧生成继续服务，直到进程用两边都新的代码重启。
因此热换不会丢会话、不会杀后台任务，也不会打断页面正在轮询的 `/health`。

## 生成的生命周期

- **登记**：启动层为每次成功加载的生成记录序号、快照、摘要、工具表、耗时与请求计数（字段见
  `/api/contract` 与 `main.ts`）。`/api/generations` 返回登记表（含已退役的保留代）、当前执役序号、
  `bootId`、`revision`、进程内存读数，以及进程累计加载代数超过阈值时的 `restartSuggested` 提示
  （已加载的旧模块图无法卸载，重启进程是唯一回收方式）。
- **交接**：新生成接管时，旧生成进入 `retiring`；只有当前没有在处理的请求、也没有属于它的活动回合
  （`turn.generation === 序号`）时才变为 `retired`，并释放对 host 的引用。
- **回收**：只有 `retired` 的快照才会被清理；保留窗口内的代留下来供调试查看
  （窗口大小见 `main.ts` 的 `KEEP_RETIRED`）。
  被取代的代仍留在 Node 的 ESM 模块表里（内存随 apply 次数增长，`/api/generations` 可观察），
  长期运行的进程由外部重新拉起以回收。

## 一次 apply 发生什么

1. 启动层串行执行 `node start.js --build-only`（独立进程组，超时或关停整组终止）。
   启动器先比对构建戳，输入未变时直接成功退出；构建本身按包输入摘要复用未变的包，失败保留
   stage 与 `tsbuildinfo`。失败时把构建日志作为工具结果返回，旧生成继续服务。
2. 启动层计算 `dist/` 的内容摘要；与当前执役生成的摘要相同就返回 unchanged（响应字段见
   `/api/contract`）：不建快照、不导入、`revision` 不动、不交接回合。
   产物里的 `cell-host/main.js` 与运行中启动层的摘要不同时，结果带 `bootChanged:true` 并写明
   启动层改动要等 `POST /api/restart` 换进程才生效。
3. 摘要变化时，把 `dist/` 硬链接成新的不可变快照 `.softlet/generations/<seq>/`（跨设备回退拷贝）。
4. 启动层给 `createHost` 一个写缓冲的 `shared` 视图：构造期间的属性写先落 overlay。导入快照里的
   `cell-host/host.js`，调用 `createHost(view, boot)`，再调用可选的 `verify()`（工具提示词条目齐全、
   契约可构建、shell manifest 有入口 chunk、live 会话的 format 都在本构建的已知 format 集合内——
   `shared.sessions`、`shared.session` 与 `shared.turns` 里的活跃会话；不支持的 format 拒绝换代码并
   列出 session id 与 format）。任何一步抛错：删掉新快照、丢弃 overlay，旧生成与共享状态保持原样，
   返回 `{ok:false, log}`。
5. 成功则一次性提交 overlay，把请求处理器原子切到新生成，`shared.generation` 与 `shared.revision`
   递增，启动层向所有 `/api/events` 连接**立即推送** `update`。
6. **只有调用 apply 的那个回合被交接。** 工具 `apply` 把 `{session, turnId}` 交给宿主；产物变化且换代码
   成功时，宿主给这一轮打 `handoff` 标记并放进共享的 `pendingHandoffs` 队列，旧 runner 在观测记录边界上
   中止（不再多发一次模型请求），写 `turn/end {status:"interrupted", reason:"reload"}` 并退出。
   执役生成（`shared.adoptTurns` 指向的那一代）的观察器看到旧回合离开活动表后，以 `mode:"reload"`
   继续同一回合；处理前校验自己仍是当前代，所以连续两次 apply 时由最终执役的那一代恢复。
   其它会话的回合、以及页面发起的 `POST /api/apply` 都不被打断：它们留在旧生成里跑完，旧生成被引用到那时。
   旧回合超过等待上限（`host.ts` 的 `HANDOFF_WAIT_MS`）不退出时，观察器写一条读者可见的通知、再次 abort、从队列移除并记日志。
7. 交接续跑写 `turn/resume` 与一条带 `silent:true` 的 `message/notice`：读者在转录里看得到，
   模型上下文里没有——日志已经结束在 apply 的工具结果上。`apply` 的结果带回新生成的 `tools`
   与相对旧生成的 `addedTools` / `removedTools`，让模型下一步就知道新工具已经在请求 schema 里。

## 新增一个工具或路由

在 `packages/cell-host/src/wiring/` 加一个接线文件（或改已有的，如 `core.ts`），导出 `mount(ctx)`，
在返回的 `tools` / `routes` 里列出这次暴露的入口；实现写在哪都行（工具自带 `prompt`，路由自带
`describe`）。没有第二张清单要改，然后 `apply`：

- 宿主在 `createHost` 里扫 `wiring/`（按文件名，`core` 先）并调用每个 `mount(ctx)`；装配失败（工具重名、
  缺提示词、路由重复或遮蔽、limit 冲突）会让这一代拒绝接管，旧生成继续服务。
- 构建成功即热换生成，新回合（以及被交接的当前回合）的工具 schema 与路由来自新生成的模块。
- `blocks.ts` 对比工具名集合，在下一次请求前追加 `<softlet:update kind="tool_catalog">`，写明新增/移除；
  会话里工具目录块的摘要因此与请求里的 schema 一致。
- 旧生成里尚未结束的步骤仍用旧快照，这是有意为之：一次模型请求的工具集合在一个 step 内不漂移。

## 其他热更新

- **配置与密钥**：`PUT /api/model`、`PUT /api/defaults`、`DELETE /api/model` 在进程内重解析；每轮对话前重读密钥与 `config.json`。
  修改 `<home>/.config/softlet/*` 不需要任何操作，下一轮生效。
- **AGENTS.md**：下一轮请求前比对摘要，追加 `project_instructions` 更新块，不重载提示词。
- **端口**：`PUT /api/port` 先原子写回 `config.json` 的 `port`，再在目标端口起新监听；切换成功才关闭旧监听，失败回滚配置并保留旧监听。
- **后台任务**：热换成新生成不触碰 `JobService` 与已经启动的进程组。
- **页面产物**：每代快照带着自己的 `cell-host/shell/`，`GET /api/ui` 发布本代 entry/css/vendor。
  `/api/events` 由启动层提供（连接不再钉住任何一代，revision 变化即时推送）。
  就地更新是原子的：新样式以 `media="not all"` 预加载，新 entry chunk（内容哈希 URL，不附加查询串）导入
  成功后才启用新样式并移除旧样式；导入失败保留旧页面，下一次点击可重试。vendor 变化或新进程才整页刷新。
  就地更新会重挂载 `App`，但不会闪掉外壳：`CellShell` 在第一次提交就渲染浮层，新 `App` 的初始状态由
  `page-cache.ts`（`globalThis` 上的快照）从上一页带过来，配置、会话、转录、任务与待发消息首帧即有，
  随后再由常规请求刷新。进行中的输入与视图状态也跨更新保留：设置草稿与端口草稿、按会话的待发图片、
  聊天滚动位置、过程块/行的展开选择存在 `sessionStorage`（键见各组件），重挂载时恢复（见 ADR-W4VH1JR4）。

## 用户重启

`POST /api/restart` 是唯一的进程换代入口，面向用户而不是模型工具（接线不变）。
它是进程级动作，所以由启动层提供：

- **契约**：无参数。空 body 或 `{}` 之外的一切返回 400 `restart_takes_no_options`；沿用本地请求守卫；
  成功返回 202（响应字段见 `/api/contract`）。
- **语义**：打断**所有**会话的活动回合，不自动续跑。执役生成的 `prepareRestart()` 给每个活动回合
  打 `restart` 标记并 abort，runner 写 `turn/end {status:"interrupted", reason:"restart"}` 与
  「这一轮因重启结束；重启后不会自动续跑，可以手动继续」的 notice；超过等待上限（`host.ts` 的
  `RESTART_TURN_WAIT_MS`）未退出的回合由 `prepareRestart()` 补写悬空调用结果、`turn/interrupt` 与 `turn/end`。下次启动的
  `reclaimInterruptedTurns()` 跳过 `reason:"restart"`（与 `"user"` 并列），回合可用
  `POST /api/sessions/resume` 手动继续。
- **退出顺序**：置 shuttingDown（新请求 503 `restarting`）→ 关监听、中止并等待排队中的构建 →
  推 SSE `shutdown` → `prepareRestart()` → host/jobs shutdown → 以退出码 75 退出。
- **启动器**：收到 75 时对有输入变化的构建重建，再在同端口起新进程（新 pid、新 `bootId`）；
  同一时间窗内反复 75 视为启动循环，以 1 退出（阈值见 `start.js`）；重启不携带参数、不写意图文件、不续跑回合
  （见 ADR-F7QBSPRV）。
- **页面**：设置页「宿主」作用域有「重启进程」按钮（二次确认，说明写明打断所有会话、不自动续跑）
  调用它；页面靠 `/health.bootId` 变化判出 `restart`，继续提示「服务端已重启，这一页需要刷新」；
  转录里 `reason:"restart"` 的回合是「未续跑」而不是「等待续跑」。

`apply` 不谎称启动层已生效：产物里的 `cell-host/main.js` 与运行中启动层摘要不同时，结果带
`bootChanged:true`，日志末尾写明它要等 `POST /api/restart` 换进程才生效。

## 真的需要外部重新拉起进程的部分

启动层刻意保持很小，仍有几件事无法（或不应）在进程内热换，需要新的进程：软件内用
`POST /api/restart` 让启动器代劳，进程级故障（崩溃、`kill -9`）由外部拉起。
`node start.js` 每次启动都会重建并加载最新源码。

1. **`packages/cell-host/src/main.ts`（启动层）本身**：监听 socket、共享状态、生成登记与回收、
   更新流与快照钩子都在这里。改它要换进程才生效（`apply` 会返回 `bootChanged:true`）；
   所有产品行为都不应放在这一层。
2. **`start.js`（启动器）**：它负责依赖检查、构建与拉起入口。`apply` 每次都启动新的
   `node start.js --build-only` 进程，所以启动器的改动会在**下一次 apply 的构建里**生效，无需为此重启服务进程；
   只有启动器自身无法再构建/拉起时才需要外部修复。
3. **`node_modules/` 里的外部依赖**：升级依赖不在热替换范围内（`pnpm install` 后由下一次构建/启动加载；
   原生插件通常需要新进程）。
4. **进程级故障**：`kill -9`、未捕获的原生崩溃等，由外部启动器重新拉起；启动时的崩溃恢复会关闭未闭合回合并自动续跑。
5. **`agent.json` 的 `runtime.entry`**：指向启动层文件，改入口路径本身就是换启动方式，需要新进程。
6. **已创建的长生命周期对象实例**：跨代共享的 `SessionFile`、`JobService`、附件存储保持创建它们那一代的类实现
   （为了不丢写者唯一性、进程句柄与内容缓存）；新生成对新对象、新请求和后续调用使用新代码。继承来的
   会话对象只保证 `LiveSession` 的成员（`id` / `header` / `records()` / `refresh()` / `title()` / `append()`）；
   新代码不得对继承对象调用这一代新加的方法，写入走 `appendRecord()` / `appendCurrentRecord()`，读取走
   这些成员。共享状态与宿主辅助函数按 `LiveSession` 声明，越界调用在类型检查阶段就失败。
7. **共享状态协议变化**：`GENERATION_PROTOCOL` 变化时新生成拒绝加载，需要进程重启让两侧一起更新。
8. **已加载的代无法卸载**：被回收的是快照、登记与宿主引用，旧模块代码仍在 Node 模块表里直到进程退出。

## 验证

- `pnpm test packages/cell-host/src/turn.test.ts packages/cell-host/src/resume-notice.test.ts packages/cell-host/src/contract.test.ts packages/cell-host/src/conversation.test.ts`：续跑计数、交接通知、静默 notice 与契约事实。
- `pnpm test:e2e tests/e2e/hot-reload.e2e.ts tests/e2e/hot-reload-turn.e2e.ts`：真实启动层上的热换、无变化短路、失败保留旧代（含 `createHost` 中途失败不污染共享状态）、生成登记/回收、启动层 SSE 推送、交接、端口热切换与 `bootChanged`。
- `pnpm test:e2e tests/e2e/restart.e2e.ts`：`POST /api/restart` 无参数、`prepareRestart()` 收尾、退出 75 后启动器同端口起新进程与启动循环上限。
- `pnpm probe` / `pnpm probe --ui`：真实 cell 的 apply 与页面刷新提示。
