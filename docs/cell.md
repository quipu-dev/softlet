# Cell 契约

一个文件夹就是一个软件：可读源码、可重建产物、一条命令启动。

本文件描述参考实现的运行契约；白皮书只规定性质，不规定具体命令、目录与记录格式。

## 目录

```text
<cell>/
  packages/        # 唯一源码实体：kernel、planner、session、cell-host、shell
  dist/            # 唯一产物根；一个目录一个包，可随时删除重建
  data/            # 记忆：会话与附件，明文
  node_modules/    # 依赖；平铺的真实文件，@softlet/* 是 cell 内相对链接
  agent.json       # 身份与启动契约（tracked）
  config.json      # 本地配置：端口与模型（gitignored）
  start.js         # 启动器：依赖 → 重建 → 执行入口
  .softlet/        # 运行痕迹：run.json（pid/端口/状态）、run.log、jobs/、generations/、stage/、cache/
  docs/            # 契约与决策记录
  tools/           # 造 cell 与验证的手势（见 package.json#scripts）
  tests/           # 跨包集成、工具与端到端测试（分层见 tests/README.md）
  .git/            # 可选；默认由 cell:new 初始化
```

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
| `<home>/.config/softlet/models.json` | 服务目录：`providers.*` 的 `baseURL`、`apiKeyEnv`、`models` 元数据；不含密钥 |
| `<home>/.config/softlet/settings.json` | 机器默认：`defaultProvider` / `defaultModel` / `defaultThinkingLevel` |
| `<cell>/config.json`（gitignored） | `port`；可选的**完整** `model` pin |

解析顺序是「代码默认（官方）← 机器默认 ← cell 的 `config.json.model`」。没有 `model` 的 cell 跟随
机器默认；有 `model` 就是 pin，必须带 `baseURL` 和 `model`（非官方还要 `apiKeyEnv`），半截的 profile
视为错误，不拿默认值去补。`settings.json` 存在但选不到 provider/model 时 fail closed：聊天禁用，
`/health.error` 与 `/api/config.error` 报出原因，**不回落**到官方端点。

密钥只按 profile 的 `apiKeyEnv` 取：先看同名环境变量，再看 `<home>/.config/softlet/credentials.env`；
指名后取不到就是缺失。只有官方端点且没写 `apiKeyEnv` 时，才用旧的 `DEEPSEEK_API_KEY`。

写回路径（都是原子写，`agent.json` 运行期只读）：首启端口 pin、`PUT /api/port`、`PUT /api/model`
（写 pin）、`DELETE /api/model`（删 pin，恢复跟随）、`PUT /api/defaults`（写 `settings.json`）。
删掉 `config.json` 等于跟随机器默认；删掉 `settings.json` 等于回到代码默认（官方）。

旧 cell 的 `agent.json` 里可能还留着 `runtime.port` / `model`（ADR-AHQYWCFN / ADR-AJD31W2D 的旧形状）：
它们不再被读取，启动时打一行警告。迁移就是把这两个字段搬进 `config.json` 并从 `agent.json` 删掉。

## 一条命令

```sh
node start.js               # 构建（产物过期时）并运行
node start.js --build-only  # 只构建，然后退出（运行中的 cell 也允许）
```

1. 依赖缺失：明确报错，并指出要跑 `pnpm install`；
2. `packages/` 比 `dist/` 新或产物缺失：按依赖顺序重建；
3. 执行 `runtime.entry`；
4. 写运行痕迹（pid、端口、启动时间）。

入口以退出码 75 退出表示请求换代（`POST /api/restart` 走这条路）：启动器重建输入已变的产物并在同端口起新进程，10 秒内第 4 次 75 视为启动循环并退出 1；其它退出码照旧跟着退出。`apply` 在同一个进程里热替换全部可变代码，进程换代只用于启动层改动、共享状态协议、依赖升级与回收旧模块图，详见 [`docs/hot-reload.md`](hot-reload.md)。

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
- `pnpm build` 就是 `node start.js --build-only`，所以产物只有一个来源（根 `dist/`）。
- 生效由 agent 触发：`apply` 工具（或 `POST /api/apply`）重建产物，产物与当前生成逐字节相同则返回 `unchanged` 且不换代码；有变化时把 `dist/` 硬链接成新的不可变快照 `.softlet/generations/<n>/`，在写缓冲的共享状态视图上创建新生成并自检，成功后一次性提交并交换——路由、工具、runner、kernel、planner 与静态页面产物全部热替换，进程与端口不变，revision 加一。只有调用 `apply` 的那个回合被交接（旧生成以 `reload` 结束该步，执役的新生成用新代码继续同一回合，模型上下文只多出 apply 的工具结果）；其它回合留在旧生成里跑完，旧生成在没有请求与回合持有时退役，最近 4 代保留供 `POST /api/rollback` 使用。会话、收件箱与后台任务存活。页面通过启动层的 `/api/events` 得知变化：默认提示「更新」后原地换新（不整页刷新，切换原子），设置页可改为自动（流式回合结束后应用）；只有新进程才提示刷新。**没有文件监听**——构建失败、新生成导入失败、`createHost` 中途失败或自检失败时旧生成与共享状态保持不变，错误作为工具结果回到模型上下文。启动层 `main.ts` 是唯一不可热换的部分：产物里的 `main.js` 与运行中启动层不同时 `apply` 返回 `bootChanged:true` 并写明要换进程才生效，换进程用用户端点 `POST /api/restart`（不是模型工具；打断所有会话，不自动续跑）。生成登记、回收、回滚、用户重启与页面更新的细节见 [`docs/hot-reload.md`](hot-reload.md)。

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
| `<softlet:project_instructions>` | 机器级 `<home>/.config/softlet/AGENTS.md` 与 cell 自己的 `AGENTS.md`，通用在前、本细胞在后，各自 40k 上限；两个文件都不存在时整块省略 |
| `<softlet:tool_catalog>` | 每个工具一行用法要点，加上全部使用规矩 |

同名块出现多次时只有最后一份有效：这句写在 system 的元规则里，每个块开头也自己声明一次。
装载只判断“会话里有没有这个名字”，所以旧会话在下一轮会自然补上。之后每次模型请求前比对正文摘要，
变了就追加一条 `<softlet:update kind="…">` 并搭这一趟请求送达 —— 改 `AGENTS.md` 或工具目录随下一次
请求生效，不需要重载提示词，也不随 system 冻结；同一份内容只发一次。工具目录块记得自己那一份工具名
集合，替换时写明哪些工具新增、哪些被移除。

工具清单以 `packages/cell-host/src/tools.ts` 的 `CELL_TOOL_NAMES` 为准；`/health.tools`、
`allowedTools` 与 `<tool_catalog>` 块都从它派生。文案在同文件的 `TOOL_PROMPTS`，测试比对
注册表与清单、清单与文案，三者不会各自漂移。

模型拿到的工具是 `read`、`write`、`edit`、`shell`、`job`、`apply`，作用域是整个 cell 根目录——
`packages/`、`agent.json`、`start.js` 都能读写。相对路径从 cell 根算起，绝对路径原样
使用，所以一个 cell 可以直接读写另一个 cell 的源码（修复坏掉的细胞）。

`read` 只读文件；列目录用 `shell`。它支持 `offset`/`limit`，单次输出有行/字节上限，截断时附带续读位置。

图片（png/jpeg/gif/webp）在准入时规范化——EXIF 旋转、长边 ≤2048、剥元数据、编码为
无损 WebP（超预算退到有损），源文件 ≤50 MiB、≤6400 万像素。规范化后的字节存进
`data/attachments/v1/<sha256>`（内容寻址、只写一次、永不改写），工具结果只带引用；
页面用 `/api/attachment/<id>` 画它，模型在请求装配时拿到同一串字节。再次读同一个文件得到
同一个引用，因此历史是「会话日志 + 不可变附件」的函数，前缀缓存不会被改写历史打断。
纯文本路由（`inputModalities` 不含 `image`）收到稳定的占位文本，历史仍然保留引用。
读者这一轮贴的图挂在 planner 自己补的那条 user 消息上——历史快照早于本轮落盘，只靠历史会漏掉当轮。

`shell` 从第一个字节起就是一个后台任务，只是还在前台预算里时不进名册：默认等 60 秒，命令没结束
就提升为可见任务并返回 `{background, jobId, tail, ...}`；传 `timeout` 秒表示硬上限，到点结束、
不转后台。运行中输出会陆续推给页面；回合被停止时，未提升的命令连同整个进程组一起结束。结果里带
`timedOut`/`timeoutMs`/`aborted`/`background`，不用靠退出码猜。

`job` 操作宿主级任务：`start` 返回 id，`list`/`read`/`wait`/`stop` 按 id 操作，完整日志在
`.softlet/jobs/`。任务归宿主，跨回合存在；热替换不会结束它，只有宿主进程退出时结束。`wait` 最多等 120 秒（上限 600），
到点返回仍在运行，模型不必用 `sleep` 轮询。

`shell` 和 `job` 都在 cell 根目录执行，边界是 OS 权限：它们可以 `cd ..`、联网、删文件夹。

## 运行契约

1. **统一手势**：根目录固定有 `node start.js`。`start.js` 内部可改，但文件名与参数语义不变；外部工具只依赖这一个手势。`--build-only` 是附加参数，不带参数时行为不变。
2. **端口**：`config.json` 的 `port` 是一等字段。缺省时绑临时端口，启动层绑定成功后把实际端口写回 `config.json`，此后每次启动沿用同一个端口；用户可在设置页改，`PUT /api/port` 在新端口起监听后再关旧监听，立即生效、不需要重启。显式端口被占用时报错退出，不静默换端口（重启时旧进程释放端口有一瞬间，启动器会重试约 2 秒）。
3. **崩溃可见**：启动器与入口的 stdout/stderr（含构建失败）追加到 `.softlet/run.log`，超过 1 MiB 轮转成 `run.log.1`；`run.json` 记录 `starting / listening / exited` 与 exitCode/signal；同一 cell 的第二个实例拒绝启动。进程消失（`kill -9`、崩溃）后，残留的 `run.json` 会被下一次启动接管；文件本身被写坏也不影响启动。
4. **依赖自包含**：`pnpm-workspace.yaml` 里 `nodeLinker: hoisted`，`node_modules` 是真实文件（`@softlet/*` 是 cell 内链接）；目录复制后断网仍能启动，不需要重装。

## 可选接口

软件可以选择提供，也可以不提供：

- `GET /health`：还活着吗，以及 `id`（UUID v4）、名字、模型、`provider`、`baseURL`、`modelSource`（cell/machine/code）、密钥状态与变量名、`revision`、`running`（当前 session）、`runningSessions`、`turns` 与 `bootId`（每次进程启动不同，页面据此判定“换了一代”）；
- `GET /api/contract`：这个 cell 的接口事实（`format` 契约格式 id、`cell.id`/`cell.name`、端点、事件、游标、限制、错误码）；它属于这个软件，不是平台协议；
- `POST /api/chat` + SSE：对话；body 可带 `session`，缺省落到当前 session；同一 session 已有回合时 409 `session_busy`（这时想说话用 `/api/steer`），不同 session 可以同时运行；
- `GET /api/history` / `/api/sessions`、`POST /api/sessions`（新建，可带 `title`）、`POST /api/sessions/{select,delete,rename}`：会话；history 带 `hasMore`/`nextCursor`，当前始终返回完整日志（`hasMore: false`、`nextCursor: null`），不静默截断；
- `GET /api/jobs`：宿主级后台任务名册与 `foregroundSeconds`（shell 转后台的预算）；`GET /api/jobs/output?id=&offset=` 读日志尾部或指定偏移；`POST /api/jobs/stop`、`POST /api/jobs/clear` 停止与清空已结束任务；
- `GET /api/catalog`：`models.json` 的 provider/model 目录、每个 provider 的密钥状态（不含值）与机器默认；
- `GET /api/config`：外壳渲染设置 tab 需要的 `id`、名字、模型 profile、`modelSource`、密钥状态（`status/name/source`）、机器默认、`error`、`port`（`config.json` 里 pin 的值）、`actualPort`（当前在听的端口）、`contextWindow`（声明式，未声明就不给占用率）。冻结的元规则只作为会话里的 `session/prompt` 记录存在，不经接口回报（ADR-AR9DRZFD）；
- `PUT /api/model`：校验并写回 `config.json` 的完整 `model` pin；下一轮对话生效。设置页的「图片输入」写的是 `inputModalities`，缺省视为 `["text", "image"]`；
- `DELETE /api/model`：删掉 pin，恢复跟随机器默认；
- `PUT /api/defaults`：校验并写回 `<home>/.config/softlet/settings.json` 的 provider/model/thinkingLevel；影响所有未 pin 的 cell；
- `PUT /api/port`：校验 1…65535 并探测占用（正在用的那个除外），原子写回 `config.json` 的 `port` 并热切换监听；越界 400，被占用 409；
- `POST /api/apply`：重建产物并热替换正在服务的生成，返回 `{ok, revision, log, generation?, reloaded?, tools?, addedTools?, removedTools?, bootChanged?}`；构建串行排队，运行中的回合被交接给新生成继续；页面靠 `/api/events` 推送（`/health.revision` 兜底）判断要不要更新；
- `POST /api/restart`：用户端点，让启动器换一个新进程（退出码 75）。无参数（带 `resume`/`session`/`turnId` 等返回 400 `restart_takes_no_options`），返回 202 `{ok, restarting, interrupted}`；打断所有会话的活动回合且不自动续跑（写 `turn/end {status:"interrupted", reason:"restart"}`，可用 `/api/sessions/resume` 手动继续）；
- `POST /api/steer`：回合进行中插一句话；body `{session?, text, images?}`，返回 202 `{steered, session, turnId, seq}`。它不打断正在发出的请求、不新开回合：消息立即写进日志（`message/user` 带 `steer` 标记），并在模型下一次请求前按到达顺序送达，包在 `<softlet:interjection>` 块里。该 session 没有回合在跑时 409 `no_turn_is_running`；
- `POST /api/stop`：停止指定（缺省当前）session 的回合；该 session 没有回合在跑时返回 409；
- `POST /api/sessions/resume`：继续指定（缺省当前）session 被停止的回合；没有可续跑的回合、或该 session 已有回合在跑时返回 409；不同 session 可以同时续跑；
- `GET /api/attachment/<id>`：按内容 id 返回附件字节，可长期缓存（同一 id 的字节永不改变）；
- `POST /api/attach`：接收图片字节，规范化并存为附件，返回引用；聊天时用 `{text, images: [id]}` 引用它；
- `GET /api/raw?path=`：把 cell 里的普通文件按类型返回；路径必须落在 cell 根目录内；
- 任意业务 API。

**回合归宿主，不归连接**：页面关掉、刷新、换标签都不会中断正在跑的回合；宿主把流式正文按
≤400ms 追加成 `assistant/partial` 草稿，页面重开后靠 `/health.runningSessions` 轮询续看。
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
继续同一回合，不占崩溃预算。崩溃的自动续跑每回合最多 2 次；`POST /api/sessions/resume` 不设上限。续跑时未写完的正文是最后一条 assistant 消息，
后面跟一条 `role: "user"` 的运行时通知，通知会说明中断原因（热替换 / 崩溃 / 用户停止 /
达到上限）以及是续写半截还是继续回合，原 prompt 不重发。未配对的工具调用补一条「结果未知」的工具结果，恢复因此是**至多
一次**（ADR-DNN72HSH 无事务），不承诺恰好一次。

**后台任务结束会通知**：结算时写一条 `<softlet:event kind="job">`（状态、退出码、2KB 输出尾部），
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
会话在首条用户消息落盘时自动取名（折叠空白后的前 20 个码点），列表显示标题而不是 id。
崩溃留下半行 JSON 时，读取跳过那一行并在 `run.log` 里说一句；下一次追加会另起一行，
不会把新记录粘到残行上。
一轮失败或被中止时，写一条 `message/notice`，同时写一行到 `.softlet/run.log`；
历史不截断、不摘要。

## 复制与自举

复制文件夹即可。可以裁剪、可以只取部分源码、可以带或清空 `data/`；不记录来源、不继承权限、不接受升级。

`pnpm cell:new <dir>` 复制的集合是 **git 会管理的顶层项**（已跟踪 + 未跟踪但未被忽略）：
被忽略的路径按定义是这台机器的临时状态，子代配置自己的（`config.json` 里的端口与模型同样
不复制）；需要时用 `--include a,b` 显式带回。两棵派生的树都不复制：`dist/` 由启动器重建，
`node_modules/` 由使用者在子代里 `pnpm install` 物化，所以 `cell:new` 的产物与 `git clone`
一致（ADR-DSX5WM23）。子代继承源的 `.gitignore` 并补齐 cell 需要的条目，换新名字和临时端口，
做一次毫秒级结构检查（入口、源码包、身份、无嵌套仓库），再 `git init` 出一个新仓库并做初始
提交。被忽略而跳过的顶层项会打印出来。

源不是 git 仓库时退回原来的黑名单。`pnpm install`、首次构建和启动都交给使用者按顺序执行，
缺依赖时 `node start.js` 会明确报错。完整验收用 `pnpm cell:check <dir>`。`pnpm cell:detach <dir>` 用同一个
复制集合把 cell 搬到别处、遮住仓库路径、重建并启动，证明它脱离仓库也能活；它额外保留 `node_modules`
（唯一例外），以便不重装就启动（ADR-DSX5WM23）。子代与主代是同一个
契约下的两个 cell。

写坏子代之后只有一条修复路径：外部读它的源码改好（或 `git checkout -- <file>` 回到基线），
再让它的启动器重新拉起进程。没有内置恢复通道，也没有回滚。
