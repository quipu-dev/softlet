# Cell 契约

一个文件夹就是一个软件：可读源码、可重建产物、一条命令启动。

本文件描述参考实现的运行契约；白皮书只规定性质，不规定具体命令、目录与记录格式。

## 目录

顶层只有几类角色，具体清单看目录本身（`ls`）：

- `packages/`：唯一源码实体（内核、planner、会话、宿主、外壳）；`dist/`：唯一产物根，可随时删除重建；
- `data/`：记忆（会话与附件，明文）；`.softlet/`：运行痕迹（`run.json`、`run.log`、`jobs/`、`generations/`、`stage/`、`cache/`）；
- `agent.json`（身份与启动契约，tracked）、`config.json`（本地配置，gitignored）、`start.js`（启动器）；
- `docs/`、`catalog/`、`tools/`、`tests/`、`node_modules/`（依赖镜像）。各目录的内容与分层由代码、`package.json#scripts` 与 `tests/README.md` 决定。

没有 `app/`：软件的界面由入口提供，源码就在 `packages/` 里（ADR-Y76VCBKG）。

## 清单

| 字段 | 必填 | 含义 |
|---|---|---|
| `format` | 是 | 清单格式 id：字段词表的标识，只做相等比较，不比较新旧（ADR-ZG2KTHRQ） |
| `id` | 是 | 细胞个体的身份：小写 UUID v4（ADR-7TWA2KZ9） |
| `name` | 是 | 易变标签：可重复、可修改；不是身份 |
| `runtime.entry` | 是 | 产物里的入口，相对 cell 根，例如 `dist/cell-host/main.js` |
| `source` / `out` / `data` | 否 | 路径覆盖，默认 `packages` / `dist` / `data` |

没有 `runtime.port`、`model`、`check`、`core.hash`、`lineage`、`manifestVersion`、`version`：端口与模型是本地配置，见下一节；`id` 是随机标识而不是来源或出生记录；形态就是源码，没有软件版本号。

`manifestVersion: 2`（没有 `format`）的旧清单被一次性认作当前格式 id；写方只写 `format`。`format` 与列表外的字段是破坏性变更，要铸新 id；`start.js` 与 `models.ts` 各有一个字面量，测试锁定二者一致。复制（`cell:new` / `cell:detach`）会铸新 `id` 并重写 `package.json` 的 `name` 为 `cell-<id>`。

## 本地配置

端口与模型是这台机器上的选择，不是软件的一部分。模型分三层，只有最后一层在 cell 里：

| 位置 | 内容 |
|---|---|
| `<home>/.config/softlet/models.json` | 服务目录：`providers.*` 的 `baseURL`、`apiKeyEnv`、可选的 `sessionHeader`、`models` 元数据；不含密钥 |
| `<home>/.config/softlet/settings.json` | 机器默认：`defaultProvider` / `defaultModel` / `defaultThinkingLevel` |
| `<cell>/config.json`（gitignored） | `port`；`maxFailures`（失败次数上限，正整数或 `"off"`，缺省 4）；可选的**完整** `model` pin |

解析顺序是「代码默认（官方）← 机器默认 ← cell 的 `config.json.model`」。没有 `model` 的 cell 跟随
机器默认；有 `model` 就是 pin，必须带 `baseURL` 和 `model`（非官方还要 `apiKeyEnv`），半截的 profile
视为错误，不拿默认值去补。`settings.json` 存在但选不到 provider/model 时 fail closed：聊天禁用，
`/health.error` 与 `/api/config.error` 报出原因，**不回落**到官方端点。

密钥只按 profile 的 `apiKeyEnv` 取：先看同名环境变量，再看 `<home>/.config/softlet/credentials.env`；
指名后取不到就是缺失。只有官方端点且没写 `apiKeyEnv` 时，才用旧的 `DEEPSEEK_API_KEY`。
provider 可选 `sessionHeader` 指定把会话 id 放进哪个请求头（OpenCode Go 用 `x-opencode-session`），
没写就不发；请求头名随完整 profile 一起保存。

写回路径（都是原子写，`agent.json` 运行期只读）：首启端口 pin、`PUT /api/port`、`PUT /api/max-failures`、
`PUT /api/model`（写 pin）、`DELETE /api/model`（删 pin，恢复跟随）、`PUT /api/defaults`（写 `settings.json`）。
删掉 `config.json` 等于跟随机器默认；删掉 `settings.json` 等于回到代码默认（官方）。

旧 cell 的 `agent.json` 里可能还留着 `runtime.port` / `model`（ADR-AHQYWCFN / ADR-AJD31W2D 的旧形状）：
它们不再被读取，启动时打一行警告。迁移就是把这两个字段搬进 `config.json` 并从 `agent.json` 删掉。

## 运行条件

依赖字节、外部工具、模型服务与机器级指令在闭包外：它们必须被声明、在缺失或版本不符时可见，不是软件形态的一部分；OS/架构与 Node 运行时是基底（ADR-NHZX82WV）。

- OS/架构、Node 与 pnpm 版本（根 `package.json` 的 `engines.node` / `engines.pnpm` 声明兼容范围，不精确 pin）；依赖由 `pnpm-lock.yaml` 声明，由这台机器的包管理器、包源或本地 store 物化。`pnpm install` 由使用者/环境执行；默认副本是可重建档，不带 `node_modules`。把依赖字节一并带上的副本是**封存档**（`cell:detach` 的副本即此形态），只有它承诺无网络启动。
- 清单声明的外部工具（如 ffmpeg、Chrome、Python/OpenCV）与模型服务属于运行条件；缺失时由启动器、检查工具或调用方明确报出。
- 机器级 `<home>/.config/softlet/AGENTS.md` 属于运行条件：存在时以 `<softlet:machine path="…">` 进入 `project_instructions` 块，路径与正文随会话记录可见；不存在时省略。它不属于 cell 闭包，也不改变 cell 的源码身份。

## 一条命令

```sh
node start.js               # 构建（产物过期时）并运行
node start.js --build-only  # 只构建，然后退出（运行中的 cell 也允许）
```

1. 依赖缺失：明确报错，并指出要跑 `pnpm install`；
2. `packages/` 比 `dist/` 新或产物缺失：按依赖顺序重建；
3. 执行 `runtime.entry`；
4. 写运行痕迹（pid、端口、启动时间）。

入口以退出码 75 退出表示请求换代（`POST /api/restart` 走这条路）：启动器重建输入已变的产物并在同端口起新进程；同一时间窗内反复换代视为启动循环并退出 1（阈值见 `start.js`）；其它退出码照旧跟着退出。`apply` 在同一个进程里热替换全部可变代码，进程换代只用于启动层改动、共享状态协议、依赖升级与回收旧模块图，详见 [`docs/hot-reload.md`](hot-reload.md)。

主代与子代使用同一个启动器；启动器是纯 ESM、只用 `node:` 内置模块，小到可以由外部整个重写。

## 构建

- 启动器对 `packages/*` 做拓扑排序，逐个运行该包自己的 `build` 脚本，并用 `OUT_DIR`
  指定产物位置；启动器不认识 `tsc`，也不认识 Vite。
- 默认产物落到 `dist/<包名>/`；`dist/<包名>/package.json` 保留包名，`exports` 指向编译后的入口。
- `cell-host` 的 `build` 先 `tsc` 再 `vite build`，外壳落到 `dist/cell-host/shell/`。
- `shell` 是源码包：没有独立产物，页面把它的源码打进同一个 bundle（`dist/cell-host/shell/`），
  Vite 与 TypeScript 各自通过 alias / `paths` 指向 `packages/shell/src`。
- `node_modules/@softlet/*` 在 `pnpm install` 后指向 `packages/*`；`start.js` 启动时把它们重指到
  `../../dist/*`，Node 因此加载产物而不是源码。两种链接都在 cell 内，复制后都能用。
- 构建输入（源文件集合、内容/时间戳、根 tsconfig 等）变化或产物缺失即重建；`--build-only` 在输入未变时直接成功退出。构建按包输入摘要（包内文件 + 工作区依赖闭包）复用未变的包，构建失败保留 stage 与 `tsbuildinfo`，错误进入 `.softlet/run.log`，进程以非零码退出。
- 产物只有一个来源（根 `dist/`）；`package.json#scripts.build` 只是 `start.js --build-only` 的别名。
- 生效由 agent 触发：`apply` 工具（或 `POST /api/apply`）重建产物，产物与当前生成逐字节相同则返回 `unchanged` 且不换代码；有变化时把 `dist/` 硬链接成新的不可变快照 `.softlet/generations/<n>/`，在写缓冲的共享状态视图上创建新生成并自检，成功后一次性提交并交换——路由、工具、runner、kernel、planner 与静态页面产物全部热替换，进程与端口不变，revision 加一。只有调用 `apply` 的那个回合被交接（旧生成以 `reload` 结束该步，执役的新生成用新代码继续同一回合，模型上下文会多出 apply 的工具结果；工具表变化时还会追加一条 `tool_catalog` 更新）；其它回合留在旧生成里跑完，旧生成在没有请求与回合持有时退役，最近几代快照仅作调试保留（保留窗口见 `main.ts` 的 `KEEP_RETIRED`）。会话、收件箱与后台任务存活。页面通过启动层的 `/api/events` 得知变化：默认提示「更新」后原地换新（不整页刷新，切换原子），设置页可改为自动（流式回合结束后应用）；只有新进程才提示刷新。**没有文件监听**——构建失败、新生成导入失败、`createHost` 中途失败或自检失败时旧生成与共享状态保持不变，错误作为工具结果回到模型上下文。启动层 `main.ts` 是唯一不可热换的部分：产物里的 `main.js` 与运行中启动层不同时 `apply` 返回 `bootChanged:true` 并写明要换进程才生效，换进程用用户端点 `POST /api/restart`（不是模型工具；打断所有会话，不自动续跑）。生成登记、回收、用户重启与页面更新的细节见 [`docs/hot-reload.md`](hot-reload.md)。

## 提示词与上下文块

系统提示词只放**元规则**，并在会话首次运行时冻结成一条 `session/prompt` 记录：之后每轮原样重发。
它由开头一句角色说明和两段带标签的规则组成：

| 段 | 内容 |
|---|---|
| `<context_blocks>` | 怎么读上下文里的命名块：`cell_identity` / `project_instructions` / `tool_catalog` / `update` / `event` / `interjection` 的含义，只有独占一行的开闭标签才算边界，同名块以最后一份为准，用户当前这句话高于任何块 |
| `<rules>` | 通用工作规矩（只改要求的、源码是当前状态、改完用 apply 重建并热替换、密钥不进文件夹……） |

它不提 cell 名字、根目录、工具或 `AGENTS.md`，所以同一构建的两个 cell 冻结出逐字节相同的提示词。
这么做是因为提示词是请求的第一个 token：会变的东西留在里面，任何一次编辑都会让整段前缀缓存失效。

会变的东西进**上下文块**。会话首条消息装载三个块，写成 `message/context` 记录，投影成一条 `user`
消息，文本原样发送（标签由宿主渲染，下游不解析）：

| 块 | 内容 |
|---|---|
| `<softlet:cell_identity>` | 名字、根目录、入口、记忆目录、文档指引、界面约定 |
| `<softlet:project_instructions>` | 机器级 `<home>/.config/softlet/AGENTS.md` 与 cell 自己的 `AGENTS.md`，通用在前、本细胞在后，各自有大小上限（`blocks.ts`）；机器级文件属于运行条件、标签带路径；两个文件都不存在时整块省略 |
| `<softlet:tool_catalog>` | 每个工具一行用法要点，加上全部使用规矩 |

同名块出现多次时只有最后一份有效：这句写在 system 的元规则里，每个块开头也自己声明一次。
装载只判断“会话里有没有这个名字”，所以旧会话在下一轮会自然补上。之后每次模型请求前比对正文摘要，
变了就追加一条 `<softlet:update kind="…">` 并搭这一趟请求送达 —— 改 `AGENTS.md` 或工具目录随下一次
请求生效，不需要重载提示词，也不随 system 冻结；同一份内容只发一次。工具目录块记得自己那一份工具名
集合，替换时写明哪些工具新增、哪些被移除。

机器级文件属于运行条件，不是 cell 闭包；存在时以 `<softlet:machine path="…">` 标记来源与路径，正文随会话记录可见；不存在时省略。它不改变源码身份，但会影响复制后的行为，因此必须按可检出的条件对待。

工具与路由以接线目录 `packages/cell-host/src/wiring/` 为准：宿主扫这个目录，逐个调用每个文件的
`mount(ctx)` 并合并 `tools` / `routes`（见 [`catalog/wiring.md`](../catalog/wiring.md)）。`/health.tools`、
`/api/contract.tools`、`allowedTools` 与 `<tool_catalog>` 块都从装配结果派生；每个工具自带 `prompt`
（`snippet` + `guidelines`），写在实现旁边。`/api/contract.endpoints` 是宿主基础端点加上接线里每条路由
的 `describe`；装配时发现重名、缺提示词或描述、路由重复/遮蔽、limit 冲突会直接失败。

作用域与用法要点在 `<tool_catalog>` 块里（源自每个工具的 `prompt`），本节不重复。跨工具边界与深层机制在
能力条目里，按需阅读：

- 文件工具的路径、文本/图片处理与大小边界见 [`catalog/files.md`](../catalog/files.md)。
- 命令执行、前台转后台与进程组见 [`catalog/shell.md`](../catalog/shell.md)；后台任务名册与生命周期见
  [`catalog/jobs.md`](../catalog/jobs.md)。`CELL_LIMITS` 仍由 `/api/contract.limits` 发布。

图片（png/jpeg/gif/webp）在准入时规范化（旋转、缩放、剥元数据、重编码，阈值与编码器见
`attachments.ts`）。规范化后的字节存进 `data/attachments/v1/<sha256>`（内容寻址、只写一次、永不改写），
工具结果只带引用；页面用 `/api/attachment/<id>` 画它，模型在请求装配时拿到同一串字节。再次读同一个
文件得到同一个引用，因此历史是「会话日志 + 不可变附件」的函数，前缀缓存不会被改写历史打断。
纯文本路由（`inputModalities` 不含 `image`）收到稳定的占位文本，历史仍然保留引用。
读者这一轮贴的图挂在 planner 自己补的那条 user 消息上——历史快照早于本轮落盘，只靠历史会漏掉当轮。

## 上下文投影

模型请求发送的是从会话日志投影出的历史，不是日志的逐字节复制（`conversation.ts`）。

- 来自别的模型的 `reasoning` 被丢弃，并写一条 `reasoning/dropped` 记录；同一模型的推理保留。
- 不按长度裁剪历史，不自动摘要、压缩或截断；声明了模型窗口时它只用于显示占用，未声明时只显示最新请求的 token 数（见 [`catalog/usage.md`](../catalog/usage.md)）。
- 上下文超出模型窗口时，这一轮请求失败并留下可见错误；由使用者新建或切换会话，本实现不自动裁剪旧历史。
- 未配对工具调用补「结果未知」、半截草稿续写等恢复规则见「运行契约」。

## 运行契约

1. **统一手势**：根目录固定有 `node start.js`。`start.js` 内部可改，但文件名与参数语义不变；外部工具只依赖这一个手势。`--build-only` 是附加参数，不带参数时行为不变。
2. **端口**：`config.json` 的 `port` 是一等字段。缺省时绑临时端口，启动层绑定成功后把实际端口写回 `config.json`，此后每次启动沿用同一个端口；用户可在设置页改，`PUT /api/port` 在新端口起监听后再关旧监听，立即生效、不需要重启。显式端口被占用时报错退出，不静默换端口（重启时旧进程释放端口有一瞬间，启动器会短暂重试，见 `start.js`）。
3. **崩溃可见**：启动器与入口的 stdout/stderr（含构建失败）追加到 `.softlet/run.log`，超过上限轮转成 `run.log.1`（上限见 `start.js`）；`run.json` 记录 `starting / listening / exited` 与 exitCode/signal；同一 cell 的第二个实例拒绝启动。进程消失（`kill -9`、崩溃）后，残留的 `run.json` 会被下一次启动接管；文件本身被写坏也不影响启动。
4. **依赖按声明物化**：`pnpm-workspace.yaml` 里 `nodeLinker: hoisted`，`node_modules` 是真实文件（`@softlet/*` 是 cell 内链接）；`pnpm-lock.yaml` 声明依赖。`node_modules` 不在默认复制集合内，由 `pnpm install` 物化；物化后的副本（含封存档或 `cell:detach` 的副本）复制后断网可启动，不需要重装。运行条件见「运行条件」。

## 可选接口

软件可以选择提供，也可以不提供。

**形状由机器可读的契约发布，本文件不复述**：`GET /api/contract` 给出这个 cell 的端点、请求/响应字段、
SSE 事件、游标、限制与错误码（`format` 是契约格式 id；它属于这个软件，不是平台协议）。定义在
`packages/cell-host/src/contract.ts`，`contract.test.ts` 锁定它与路由不漂移。下面只写契约表达不了的
东西：所有权、时序与语义约束。

- **存活与配置**：`/health` 供存活探针与页面换代判断（`bootId` 每次进程启动不同，`revision` 随生成递增）；
  `/api/config` 供设置页渲染，`port` 是 `config.json` 里 pin 的值、`actualPort` 是当前在听的端口，
  `contextWindow` 是声明式的（未声明就不给占用率）。冻结的元规则只作为会话里的 `session/prompt` 记录存在，
  不经接口回报（ADR-AR9DRZFD）；解析与回退规则见「本地配置」。
- **会话与聊天**：`/api/chat` 走 SSE，缺省落到当前 session；同一 session 已有回合时 409（这时想说话用
  `/api/steer`），不同 session 可以同时运行。`/api/history` 不静默截断：不带 `after` 返回整份日志
  （`head` + 全部 body），带 `after=<seq>` 只返回调用方已有前缀之后的尾段，前缀只切在已完成的 `turn/end`
  上，`cursor` 是这次覆盖到的最后一条记录（ADR-EAF57BB7）。`/api/session/stream` 让不是
  发送者的页面跟着跑：先一帧 `sync`（同 `history` 形状 + `running`），再发与 `/api/chat` 相同的事件，回合
  结束即关流。`/api/sessions/*` 选择、新建、删除、改名、续跑的是记忆，不是软件状态。
- **插话与停止**：`/api/steer` 不打断正在发出的请求、不新开回合：消息立即写进日志（带 `steer` 标记），
  在模型下一次请求前按到达顺序送达，包在 `<softlet:interjection>` 块里；该 session 没有回合在跑时 409。
  `/api/stop` 与 `/api/sessions/resume` 都以 session 为单位，没有可停/可续跑的回合或已有回合在跑时 409；
  `apply` 热替换交接的回合不走这两个端点。
- **配置写入**：`/api/model`、`/api/defaults`、`/api/port`、`/api/max-failures` 写回的文件与跟随/固定语义见「本地配置」；
  `/api/port` 探测占用（正在用的那个除外）后热切换监听，越界 400、被占用 409。设置页的「图片输入」
  写 `inputModalities`，缺省视为 `["text", "image"]`。`/api/max-failures` 接受正整数或 `"off"`（关闭
  `max_failures_reached`），写回 `config.json` 并在下次创建 runner 时生效。
- **任务与附件**：`/api/jobs*` 是宿主级后台任务的名册、日志读取与停止/清空（`foregroundSeconds` 是 shell
  转后台的预算）；`/api/attach` 与 `/api/attachment/<id>` 是内容寻址的不可变附件（同一 id 的字节永不改变，
  可长期缓存）；`/api/raw` 只返回 cell 根目录内的普通文件。
- **生成与进程**：`/api/apply` 重建并热替换正在服务的生成，构建串行排队、运行中的回合被交接给新生成继续；
  `/api/events` 只推变化通知，页面靠它或 `/health.revision` 判断要不要
  更新；`/api/restart` 是用户端点，让启动器换一个新进程（退出码 75），不带参数，打断所有会话且不自动续跑。
  细节见 [`docs/hot-reload.md`](hot-reload.md)。
- 任意业务 API。

**回合归宿主，不归连接**：页面关掉、刷新、换标签都不会中断正在跑的回合；宿主把流式正文按固定节流
（见 `runner.ts`）追加成 `assistant/partial` 草稿，页面重开或 `apply` 交接后靠 `/api/session/stream` 接流续看
（断线按 `cursor` 重新 attach，`sync` 帧是权威快照），不轮询整段历史。
一个宿主进程里，每个 session 最多一个活动回合；不同 session 各自独立，不共享全局 `busy`。

**回合有生命周期**：`turn/start` 开启，`message/*`、`tool/*`、`assistant/partial` 归它，`turn/end`
关闭；每次把收件箱交给模型请求时另写一条 `turn/request {turnId, seqs}` —— 它是"这句话到底被读到没有"
的凭据（插话送达到被读到之间可能隔着一整段答案，见 ADR-B3JT3QGH）。每次请求都写，`seqs` 为空也写：
这条记录存在，才说明这个会话的宿主会报告读过什么；它的**位置**还是那句话真正进入对话的地方——投影
把被带走的插话发在这里（而不是它被写下的位置），下一轮的 prompt 因此是上一次请求的延长；崩溃恢复会补写 `turn/interrupt {reason:"crash"}`；用户停止、用户重启与热替换交接写 `turn/end {status:"interrupted", reason}`（`user` / `restart` / `reload`）；续跑写 `turn/resume`（`mode: auto | manual | reload`，以及 `reason`）。记录只增
不改，旧代码读新日志仍能工作。`POST /api/stop` 是**暂停**：`turn/end` 记 `interrupted`，页面给
「继续」，用户停掉的回合宿主不自动续跑。`POST /api/restart` 同理不自动续跑；它写的
`reason:"restart"` 回合在下次启动被跳过，页面标「未续跑」，可手动继续。进程被杀或崩溃留下的未闭合回合，下次启动补一条
`turn/interrupt` 并自动续跑；所有 open 回合都会恢复，不设全局并发上限、不排队。`apply` 热替换
时正在运行的回合也被交接：旧生成写 `turn/end {status:"interrupted", reason:"reload"}`，新生成立刻用新代码
继续同一回合，不占崩溃预算。崩溃的自动续跑每回合有上限（`turn.ts` 的 `MAX_AUTO_RESUME`）；`POST /api/sessions/resume` 不设上限。续跑时未写完的正文是最后一条 assistant 消息，
后面跟一条 `role: "user"` 的运行时通知，通知会说明中断原因（热替换 / 崩溃 / 用户停止 /
达到上限）以及是续写半截还是继续回合，原 prompt 不重发。未配对的工具调用补一条「结果未知」的工具结果，恢复因此是**至多
一次**（ADR-DNN72HSH 无事务），不承诺恰好一次。

**后台任务结束会通知**：结算时写一条 `<softlet:event kind="job">`（状态、退出码、限长的输出尾部，见 `host.ts` 的 `JOB_EVENT_BYTES`），
回合在跑就搭下一次请求，不在跑就等下一条用户消息时作为历史被读到；有 `job wait` 等待者的任务不重复
通知，也从不为此开新回合；一次请求把队列里的事件全部带上，不折叠（折叠会让当次请求与下一回合的投影不是同一份历史）。

**回合进行中还能说话**：`POST /api/steer` 把一句用户消息写进日志、排在模型下一次请求前；它不打断
正在发出的请求，也不新开回合。回合结束后再说就是普通的新回合。页面在忙时把发送按钮变成「插话」：
这句话先作为普通用户气泡挂在末尾、标「插话中」；宿主的 202 只确认送达，气泡改为「等待模型读到」，
仍不进入记录流，也不是过程区的边界。成为**过程区的边界**要等一个请求真的把它带走：宿主随这次请求发
`steer` 事件，页面按 `seq` 把气泡插到当前末尾，之后的输出开一个新块（之前的过程行留在原块里，表头
只写「继续」，状态点、时长、步数、工具名只有第一个块有）；`history` 也把已读插话放在首次列出它的
`turn/request` 位置。页面不从思考、工具、上下文或正文事件的形状推断读到。没有任何请求读它
（模型正在写、写完了就结束）时它不劈开，运行中留在等待态，回合结束后显示在该回合**答案之后**、
标「插话 · 本轮未读到」（ADR-B3JT3QGH、ADR-CXHWE4YC）。409 表示回合已经结束，这句话自动改投
`/api/chat`，成为新回合的第一句；拒绝标「未送达」，连接断标「未确认」，失败或未确认的最后一条挂「重发」，
重发前先按日志对账。

**回复的渲染**：assistant 气泡按 GFM 渲染 markdown（raw HTML 保持文本，链接新开页），带完成时间
与复制按钮；思考留在可折叠的过程行里，与工具调用按发生顺序穿插。

**一句话就劈开**：模型在中途说的话**也是** assistant 气泡，不是过程区里的段落——所以一个回合可以是
"过程块 / 气泡 / 过程块 / 气泡"的交替。规则和插话完全一致：**任何气泡都结束当前过程块**，之后的行开
新块；第一个过程块带状态点、时长、步数、工具名，其余只写「继续」。这样做是因为流式时那句话本来就是
气泡，等下一个工具调用到达再把它降级成段落会让布局抖一下。运行中的计时器挂在最后一块的底部，最后
一段是气泡时它是气泡下面的一行。

**上下文看得见**：模型读到的每一块都是**过程区里的一行**，和思考、工具调用并列，跟着那个
「已完成 · 时长 · 步数 ⌄」一起展开——`系统提示词`、`细胞身份已装载`、`项目约定已更新`、
`工具目录已更新`（带「新增 x · 移除 y」摘要）、`后台任务已结束`，展开就是发给模型的那段原文。
装载发生在任何用户消息之前，所以它落在"第一个回合"里，显示在第一条用户话的上方；那个回合的
头部写「上下文装载 · N 块」，不写状态与时长。块一发生就由 `context` 事件推到页面——**装载也在内**，
不必等回合结束（否则一个回合从头到尾看不到那一块）；装载行插在当前 prompt 之上，更新与事件按发生
顺序追加。插话是用户气泡，标「插话」。

会话是记忆，不是软件状态：切换会话不改变源码，两个会话的 `message/*` 互不可见。
会话在首条用户消息落盘时自动取名（折叠空白后截断，长度见 `title.ts`），列表显示标题而不是 id。

会话的 format 是它自己的固定词表身份（`packages/session/src/index.ts` 的 `SESSION_FORMATS`，ADR-AGA35MQD）：一个构建认识一组 format，每个 format 声明自己允许的记录类型集合；新会话写当前 `SESSION_FORMAT`，已知旧 format 的会话原样读取、按它自己的词表继续追加，header 不重写、不自动迁移。唯一写入出口 `appendRecord()`（`SessionFile.append()` 同样校验）拒绝词表外的类型（不写这一行）；只属于当前写 format 的记录走 `appendCurrentRecord()`，旧 format 会话被它拒绝；日志里已混入词表外类型的会话只读（列表状态 `invalid-records`），拒绝追加与自动续跑。`apply` 换代码前校验 live 会话的 format 都在本构建的已知集合内，否则拒绝换代码并列出 session id 与 format。未知 format 的会话在列表里可见、不打开、不修改。
崩溃留下半行 JSON 时，读取跳过那一行并在 `run.log` 里说一句；下一次追加会另起一行，
不会把新记录粘到残行上。
一轮失败或被中止时，写一条 `message/notice`，同时写一行到 `.softlet/run.log`；
历史不截断、不摘要。

## 界面偏好

信息默认分层：先给概览与可操作面，细节按需展开；不是能力限制，也不是安全边界。

## 复制与自举

复制文件夹即可。可以裁剪、可以只取部分源码、可以带或清空 `data/`；不记录来源、不继承权限、不接受升级。

`pnpm cell:new <dir>` 复制的集合是 **git 会管理的顶层项**（已跟踪 + 未跟踪但未被忽略）：
被忽略的路径按定义是这台机器的临时状态，子代配置自己的（`config.json` 里的端口与模型同样
不复制）；需要时用 `--include a,b` 显式带回。两棵派生的树都不复制（也包括 `packages/*/dist`、`packages/*/node_modules` 这类嵌套树）：`dist/` 由启动器重建，
`node_modules/` 由使用者在子代里 `pnpm install` 物化，所以 `cell:new` 的产物与 `git clone`
一致（ADR-DSX5WM23）。子代继承源的 `.gitignore` 并补齐 cell 需要的条目，换新名字和临时端口，
做一次毫秒级结构检查（入口、源码包、身份、无嵌套仓库），再 `git init` 出一个新仓库并做初始
提交。被忽略而跳过的顶层项会打印出来。

源不是 git 仓库时退回原来的黑名单。`pnpm install`、首次构建和启动都交给使用者按顺序执行，
缺依赖时 `node start.js` 会明确报错。完整验收用 `pnpm cell:check <dir>`。`pnpm cell:detach <dir>` 用同一个
复制集合把 cell 搬到别处、遮住仓库路径、重建并启动，证明它脱离仓库也能活；它额外保留 `node_modules`
（唯一例外），以便不重装就启动（ADR-DSX5WM23）。`cell:new` 生成可重建档，`cell:detach` 生成封存档；
子代与主代是同一个契约下的两个 cell。

写坏子代之后只有一条修复路径：外部读它的源码改好（或 `git checkout -- <file>` 回到基线），
再让它的启动器重新拉起进程。没有内置恢复通道，也没有回滚。
