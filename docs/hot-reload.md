# 热替换与热更新

这个 cell 的设计目标是：模型调一次 `apply`，然后**进程不退出、端口不变**，路由、工具、
runner、kernel、planner 和页面产物全部换新。只提供 `apply`：没有 `restart` 工具或 `POST /api/restart`。
页面刷新仍然是显式操作：`apply` 只让 revision 加一，浮层提示「界面已更新」，由读者决定何时刷新。

## 结构

| 层 | 文件 | 是否热换 | 持有 |
|---|---|---|---|
| 启动层 | `packages/cell-host/src/main.ts` | 否 | HTTP 监听、端口、共享状态、构建与快照加载 |
| 生成 | `packages/cell-host/src/host.ts` 及其整张模块图 | 是 | 全部路由、工具、runner、配置逻辑 |
| 内核 / planner / session | `packages/kernel`、`packages/planner`、`packages/session` | 是 | 通过 `@softlet/*` 解析到当前生成的快照 |
| 页面产物 | `packages/cell-host/ui`、`packages/shell` → `dist/cell-host/shell/` | 是（刷新后生效） | 静态文件从活 `dist/` 读取 |
| 启动器 | `start.js` | 否（但 `apply` 会启动新的 `node start.js --build-only` 进程，改动在下一次 apply 的构建里生效） | 依赖检查、构建、拉起入口 |

共享状态（`packages/cell-host/src/state.ts`）放在一个普通对象上，由启动层创建、所有生成共用：
`revision`、`generation`、会话注册表、当前会话指针、活动回合表、收件箱表、后台任务服务和附件存储。
因此热换不会丢会话、不会杀后台任务，也不会打断页面正在轮询的 `/health`。

## 一次 apply 发生什么

1. 启动层串行执行 `node start.js --build-only`；失败直接把构建日志作为工具结果返回，旧生成继续服务。
2. 成功后把整个 `dist/` 复制到 `.softlet/generations/<seq>/`——一个不可变的产物快照。
3. 启动层用 Node 的 `module.registerHooks` 解析 `@softlet/*`：父模块位于某个快照里时，把它们指向**同一快照**下的包入口。
   相对导入天然落在快照内；外部依赖沿目录向上解析到 cell 的 `node_modules`。因此新一代的整张模块图都是新地址，
   不会命中 Node 的 ESM 缓存。
4. 导入快照里的 `cell-host/host.js` 并调用 `createHost(shared, boot)`。构建错误、语法错误、模块初始化异常都在这里被捕获，
   失败时删除新快照、旧生成保持不变，`/api/apply` 返回 `{ok:false, log}`。
5. 成功则把请求处理器原子切到新生成，`shared.generation` 与 `shared.revision` 递增。
6. 快照外的旧生成仍在内存里：调用 `apply` 的宿主在 `boot.apply()` 返回后给活动回合（按创建时的 generation 过滤，只交接旧生成的回合）
   打上 `handoff` 标记并 `abort` 它的控制器；旧生成在 `apply` 观察记录的边界上中止，写 `turn/end {status:"interrupted", reason:"reload"}` 并退出，不再多发一次模型请求；
   新生成创建时把自己的 `adoptTurns` 放到共享状态上，等旧回合从活动表移除后以 `mode:"reload"` 继续同一回合，
   后续模型请求直接带新工具和新代码。页面发起的 `POST /api/apply` 走同一个函数。
7. `revision` 变化由 `/health` 暴露；页面只是提示「界面已更新，刷新后生效」。`apply` 的结果带回新生成的 `tools` 与相对旧生成的 `addedTools` / `removedTools`，
   让模型下一步就知道新工具已经在请求 schema 里。

## 新增一个工具

改 `packages/cell-host/src/tools.ts` 的 `CELL_TOOL_NAMES` / `TOOL_PROMPTS` 和注册表，然后 `apply`：

- 构建成功即热换生成，新回合（以及被交接的当前回合）的工具 schema 来自新生成的模块。
- `blocks.ts` 对比工具名集合，在下一次请求前追加 `<softlet:update kind="tool_catalog">`，写明新增/移除；
  会话里工具目录块的摘要因此与请求里的 schema 一致。
- 旧生成里尚未结束的步骤仍用旧快照，这是有意为之：一次模型请求的工具集合在一个 step 内不漂移。

## 其他热更新

- **配置与密钥**：`PUT /api/model`、`PUT /api/defaults`、`DELETE /api/model` 在进程内重解析；每轮对话前重读密钥与 `config.json`。
  修改 `<home>/.config/softlet/*` 不需要任何操作，下一轮生效。
- **AGENTS.md**：下一轮请求前比对摘要，追加 `project_instructions` 更新块，不重载提示词。
- **端口**：`PUT /api/port` 先原子写回 `config.json` 的 `port`，再在目标端口起新监听；切换成功才关闭旧监听，失败回滚配置并保留旧监听。
- **后台任务**：热换成新生成不触碰 `JobService` 与已启动的进程组。
- **页面产物**：`dist/cell-host/shell/` 随构建替换，`GET /` 从活 `dist/` 读取；旧页面继续可用直到读者刷新。

## 真的需要外部重新拉起进程的部分

启动层刻意保持很小，仍有几件事无法（或不应）在进程内热换，需要外部让进程重新启动——例如崩溃后的
自动拉起、手动终止后重启、或宿主环境本身变化。`node start.js` 每次启动都会重建并加载最新源码。

1. **`packages/cell-host/src/main.ts`（启动层）本身**：监听 socket、共享状态、快照与钩子都在这里。
   改它要重启进程才生效；所有产品行为都不应放在这一层。
2. **`start.js`（启动器）**：它负责依赖检查、构建与拉起入口。`apply` 每次都启动新的
   `node start.js --build-only` 进程，所以启动器的改动会在**下一次 apply 的构建里**生效，无需为此重启服务进程；
   只有启动器自身无法再构建/拉起时才需要外部修复。
3. **`node_modules/` 里的外部依赖**：升级依赖不在热替换范围内（`pnpm install` 后由下一次构建/启动加载；
   原生插件通常需要新进程）。
4. **进程级故障**：`kill -9`、未捕获的原生崩溃等，由外部启动器重新拉起；启动时的崩溃恢复会关闭未闭合回合并自动续跑。
5. **`agent.json` 的 `runtime.entry`**：指向启动层文件，改入口路径本身就是换启动方式，需要新进程。
6. **已创建的长生命周期对象实例**：跨代共享的 `SessionFile`、`JobService`、附件存储保持创建它们那一代的类实现
   （为了不丢写者唯一性、进程句柄与内容缓存）；新生成对新对象、新请求和后续调用使用新代码。

## 验证

- `pnpm test packages/cell-host/src/turn.test.ts packages/cell-host/src/resume-notice.test.ts packages/cell-host/src/contract.test.ts`：续跑计数、交接通知与契约事实。
- `pnpm test:e2e tests/e2e/hot-reload.e2e.ts tests/e2e/hot-reload-turn.e2e.ts`：真实启动层上的热换、失败回滚、回合交接与端口热切换。
- `pnpm probe` / `pnpm probe --ui`：真实 cell 的 apply 与页面刷新提示。
