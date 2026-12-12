# Cell 契约（manifestVersion 2）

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
  .softlet/        # 运行痕迹：run.json（pid/端口/状态）、run.log
  docs/            # 契约与决策记录
  tools/           # 造 cell 的手势（cell:new / cell:check / cell:detach / smoke / walkthrough）
  tests/           # 端到端测试
  .git/            # 可选；默认由 cell:new 初始化
```

没有 `app/`：软件的界面由入口提供，源码就在 `packages/` 里（ADR-0029）。

## 清单

| 字段 | 必填 | 含义 |
|---|---|---|
| `manifestVersion` | 是 | `2` |
| `name` | 是 | 细胞名 |
| `version` | 否 | 软件版本 |
| `runtime.entry` | 是 | 产物里的入口，相对 cell 根，例如 `dist/cell-host/main.js` |
| `source` / `out` / `data` | 否 | 路径覆盖，默认 `packages` / `dist` / `data` |

没有 `runtime.port`、`model`、`check`、`core.hash`、`lineage`：端口与模型是本地配置，见下一节。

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

旧 cell 的 `agent.json` 里可能还留着 `runtime.port` / `model`（ADR-0032 / 0038 的旧形状）：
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

入口以 `75` 退出是「重建后回来」的信号：启动器看到它就重新读 `agent.json`、重建产物、再起一代，端口沿用、`.softlet/run.json` 里的 pid 换新。`POST /api/restart` 走的就是这条路，所以设置 tab 的「重启并重建」是重启而不是关机。连续 5 次在 3 秒内要求重启会被当作重启循环，启动器放弃并以非零码退出。其它退出码的行为不变：启动器跟着退出。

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
- 源码比产物新即重建；构建失败时错误进入 `.softlet/run.log`，进程以非零码退出。
- `pnpm build` 就是 `node start.js --build-only`，所以产物只有一个来源（根 `dist/`）。
- 生效由 agent 触发：`apply` 工具（或 `POST /api/apply`）重建产物并让 revision 加一。页面不自动刷新，只把变化记成「界面已更新」并给出刷新按钮。**没有文件监听**——构建失败时页面保持旧版本，错误作为工具结果回到模型上下文。

## 提示词与工具

系统提示词按段拼装，并在会话首次运行时冻结成一条 `session/prompt` 记录：之后每轮原样重发，
不再重读磁盘上的项目指令。会话中途的改动要显式 `POST /api/system/reload` 才生效（设置页“项目指令”
里有按钮，并写明下一轮会重读整段历史）。这样做是因为提示词是请求的第一个 token，改写它会让
前缀缓存整段失效。

系统提示词按段拼装：

| 段 | 内容 |
|---|---|
| `preamble` | 你是谁：这个细胞的构建者，整个文件夹都是可改源码 |
| `tools` | 每个工具一行，从工具定义生成 |
| `rules` | 每工具的规则 + 通用规则，去重 |
| `cell` | 名字、根目录、入口、记忆目录（来自 `agent.json`） |
| `machine` | `<home>/.config/softlet/AGENTS.md` 包成 `<machine_instructions path="…">`；机器级约定 |
| `project` | cell 自己的 `AGENTS.md` 包成 `<project_instructions path="AGENTS.md">` |
| `docs` | 契约与决策记录的路径，以及“什么时候读” |

两处项目指令各读各的文件，各自上限 40k 字符；文件不存在时整段省略。`machine` 先于 `project`
出现：通用约定在前，cell 自己的约定在后。提示词不强制冲突时的优先级，只固定这个顺序。

除 `preamble` 外每段都有同名标签，段与段之间空一行；提示词因此可以逐段替换与 diff。
工具清单以 `packages/cell-host/src/tools.ts` 的 `CELL_TOOL_NAMES` 为准；`/health.tools`、
`allowedTools` 与提示词都从它派生。文案在同文件的 `TOOL_PROMPTS`，测试比对注册表与清单、
清单与文案，三者不会各自漂移。

模型拿到的工具是 `read`、`write`、`edit`、`shell`、`job`、`apply`、`restart`，作用域是整个 cell 根目录——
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
`.softlet/jobs/`。任务归宿主，跨回合存在；宿主退出或重启时结束。`wait` 最多等 120 秒（上限 600），
到点返回仍在运行，模型不必用 `sleep` 轮询。

`shell` 和 `job` 都在 cell 根目录执行，边界是 OS 权限：它们可以 `cd ..`、联网、删文件夹。

## 运行契约

1. **统一手势**：根目录固定有 `node start.js`。`start.js` 内部可改，但文件名与参数语义不变；外部工具只依赖这一个手势。`--build-only` 是附加参数，不带参数时行为不变。
2. **端口**：`config.json` 的 `port` 是一等字段。缺省时绑临时端口，入口绑定成功后把实际端口写回 `config.json`，此后每次启动沿用同一个端口；用户可以在设置页改，改完重启生效。显式端口被占用时报错退出，不静默换端口（重启时旧进程释放端口有一瞬间，启动器会重试约 2 秒）。
3. **崩溃可见**：启动器与入口的 stdout/stderr（含构建失败）追加到 `.softlet/run.log`，超过 1 MiB 轮转成 `run.log.1`；`run.json` 记录 `starting / listening / exited` 与 exitCode/signal；同一 cell 的第二个实例拒绝启动。进程消失（`kill -9`、崩溃）后，残留的 `run.json` 会被下一次启动接管；文件本身被写坏也不影响启动。
4. **依赖自包含**：`pnpm-workspace.yaml` 里 `nodeLinker: hoisted`，`node_modules` 是真实文件（`@softlet/*` 是 cell 内链接）；目录复制后断网仍能启动，不需要重装。

## 可选接口

软件可以选择提供，也可以不提供：

- `GET /health`：还活着吗，以及名字、模型、`provider`、`baseURL`、`modelSource`（cell/machine/code）、密钥状态与变量名、`revision`、`running`（当前 session）、`runningSessions`、`turns` 与 `bootId`（每次进程启动不同，页面据此判定“换了一代”）；
- `GET /api/contract`：这个 cell 的接口事实（协议版本、端点、事件、游标、限制、错误码）；它属于这个软件，不是平台协议；
- `POST /api/chat` + SSE：对话；body 可带 `session`，缺省落到当前 session；同一 session 已有回合时 409 `session_busy`，不同 session 可以同时运行；
- `GET /api/history` / `/api/sessions`、`POST /api/sessions/{select,delete}`：会话；history 带 `hasMore`/`nextCursor`，默认返回完整日志，不静默截断；
- `GET /api/jobs`：宿主级后台任务名册与 `foregroundSeconds`（shell 转后台的预算）；`GET /api/jobs/output?id=&offset=` 读日志尾部或指定偏移；`POST /api/jobs/stop`、`POST /api/jobs/clear` 停止与清空已结束任务；
- `GET /api/catalog`：`models.json` 的 provider/model 目录、每个 provider 的密钥状态（不含值）与机器默认；
- `GET /api/config`：外壳渲染设置 tab 需要的名字、版本、模型 profile、`modelSource`、密钥状态（`status/name/source`）、机器默认、`error`、`port`（`config.json` 里 pin 的值）、`actualPort`（当前在听的端口）、`contextWindow`（声明式，未声明就不给占用率）与 `system`（本会话冻结的提示词 hash/时间，以及磁盘是否已改动）；
- `PUT /api/model`：校验并写回 `config.json` 的完整 `model` pin；下一轮对话生效。设置页的「图片输入」写的是 `inputModalities`，缺省视为 `["text", "image"]`；
- `DELETE /api/model`：删掉 pin，恢复跟随机器默认；
- `PUT /api/defaults`：校验并写回 `<home>/.config/softlet/settings.json` 的 provider/model/thinkingLevel；影响所有未 pin 的 cell；
- `PUT /api/port`：校验 1…65535 并探测占用（正在用的那个除外），原子写回 `config.json` 的 `port`，重启后生效；越界 400，被占用 409；
- `POST /api/model/test`：用请求里的 profile 解析同名密钥并请求 `/models`，只测连接，不写配置；端点不返回模型列表时仍算连通；
- `POST /api/system/reload`：重新渲染系统提示词并替换本会话的快照，返回 `{changed, hash}`；下一轮生效；
- `POST /api/apply`：重建产物，返回 `{ok, revision, log}`；构建串行排队，运行中的回合继续使用旧产物，新产物由下一次启动加载；页面靠 `/health.revision` 判断要不要提示刷新；
- `POST /api/stop`：停止指定（缺省当前）session 的回合；该 session 没有回合在跑时返回 409；
- `POST /api/sessions/resume`：继续指定（缺省当前）session 被停止的回合；没有可续跑的回合、或该 session 已有回合在跑时返回 409；不同 session 可以同时续跑；
- `POST /api/restart`：以 `75` 退出，启动器据此重建并起下一代；被别的进程直接启动时，就只是一次退出。body 可带 `resume: "force"`（缺省 `"auto"`），以及可选的 `session` / `turnId` 把强制续跑限定到某个活动回合；响应 `{ok, note, resume, durable, turns}`。页面把请求记成“重启中”，等 `/health.bootId` 变化后提示刷新；
- `GET /api/attachment/<id>`：按内容 id 返回附件字节，可长期缓存（同一 id 的字节永不改变）；
- `POST /api/attach`：接收图片字节，规范化并存为附件，返回引用；聊天时用 `{text, images: [id]}` 引用它；
- `GET /api/raw?path=`：把 cell 里的普通文件按类型返回；路径必须落在 cell 根目录内；
- 任意业务 API。

**回合归宿主，不归连接**：页面关掉、刷新、换标签都不会中断正在跑的回合；宿主把流式正文按
≤400ms 追加成 `assistant/partial` 草稿，页面重开后靠 `/health.runningSessions` 轮询续看。
一个宿主进程里，每个 session 最多一个活动回合；不同 session 各自独立，不共享全局 `busy`。

**回合有生命周期**：`turn/start` 开启，`message/*`、`tool/*`、`assistant/partial` 归它，`turn/end`
关闭；被中断另有 `turn/interrupt`（`user` / `restart` / `crash`），续跑写 `turn/resume`（`mode: auto | force | manual`，以及 `reason`）。记录只增
不改，旧代码读新日志仍能工作。`POST /api/stop` 是**暂停**：`turn/end` 记 `interrupted`，页面给
「继续」，用户停掉的回合宿主不自动续跑。进程被杀或崩溃留下的未闭合回合，下次启动补一条
`turn/interrupt` 并自动续跑；`restart` / `crash` 的所有 open 回合都会恢复，不设全局并发上限、
不排队。续跑按触发方式分开计数：崩溃/普通重启的自动续跑每回合最多 2 次；`POST /api/restart`
带 `resume: "force"` 时，它打断的回合按强制续跑计数，每回合最多 8 次，不占崩溃预算；手动
`POST /api/sessions/resume` 不设上限。`POST /api/restart` 在退出 75 前把意图原子写进
`.softlet/restart`，下次启动据此区分 `restart` 与 `crash`，并只对标记里点名的活动回合强制
续跑一次；意图不粘滞，下一次重启要重新声明。续跑时未写完的正文是最后一条 assistant 消息，
后面跟一条 `role: "user"` 的运行时通知，通知会说明中断原因（请求重启 / 崩溃 / 用户停止 /
达到上限）以及是续写半截还是继续回合，原 prompt 不重发。未配对的工具调用补一条「结果未知」的工具结果，恢复因此是**至多
一次**（ADR-0024 无事务），不承诺恰好一次。

**回复的渲染**：assistant 气泡按 GFM 渲染 markdown（raw HTML 保持文本，链接新开页），带完成时间
与复制按钮；思考留在可折叠的过程行里，与工具调用按发生顺序穿插。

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
一致（ADR-0051）。子代继承源的 `.gitignore` 并补齐 cell 需要的条目，换新名字和临时端口，
做一次毫秒级结构检查（入口、源码包、身份、无嵌套仓库），再 `git init` 出一个新仓库并做初始
提交。被忽略而跳过的顶层项会打印出来。

源不是 git 仓库时退回原来的黑名单。`pnpm install`、首次构建和启动都交给使用者按顺序执行，
缺依赖时 `node start.js` 会明确报错。完整验收用 `pnpm cell:check <dir>`。`pnpm cell:detach <dir>` 用同一个
复制集合把 cell 搬到别处、遮住仓库路径、重建并启动，证明它脱离仓库也能活。子代与主代是同一个
契约下的两个 cell。

写坏子代之后只有一条修复路径：外部读它的源码改好（或 `git checkout -- <file>` 回到基线），
再重启。没有内置恢复通道，也没有回滚。
