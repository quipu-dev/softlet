# Cell v1：目录与清单约定

一个 cell 是一个能脱离本仓库独立运行的文件夹。它是一个软件，不是一个实例。

## 目录

```text
<cell>/
  agent.json          # 清单：身份、入口、端口、模型 profile、core 版本与哈希
  core/main.js        # 预构建运行时：健康检查、对话、工具循环、事务
  core/transaction.js # 世代、检查、原子切换、回滚、core 哈希
  core/cli.js         # status / log / rollback / verify / replay
  core/shell/         # 固定外壳：全屏 app 画布 + 悬浮球（对话、会话、世代）
  app/current         # 符号链接，指向当前世代 gen/N
  app/gen/N/          # 每个世代一棵可运行的候选树
  .softlet/           # 事务账本 transactions.jsonl 与 core 哈希状态
  data/               # 运行时数据：sessions/<id>/session.v1.jsonl，不进 git
  vendor/*.tgz        # @softlet 运行时包，离线可装
  AGENTS.md           # 给 cell 里的 agent 的边界说明
  package.json        # 只有 file:vendor 依赖，没有 workspace:*
  pnpm-workspace.yaml # pnpm v11 的 overrides，把 @softlet/* 指到 vendor
```

`app/current` 是软件形态的唯一真相：任何时刻，页面由它指向的世代决定。

## 清单字段

| 字段 | 必填 | 含义 |
|---|---|---|
| `manifestVersion` | 是 | 当前为 `1` |
| `name` | 是 | 细胞名；同时是会话的 `instanceId` |
| `version` | 否 | 软件版本 |
| `core.version` | 否 | 运行时版本 |
| `core.hash` | 是 | 出生时记录的 `sha256:` 哈希，覆盖 `core/` 与清单其余字段 |
| `app.root` | 是 | 静态根，默认 `app` |
| `runtime.entry` | 是 | 入口，默认 `core/main.js` |
| `runtime.port` | 否 | 默认 4319；`PORT` 环境变量优先 |
| `model.provider` / `baseURL` / `model` / `reasoning` / `temperature` / `maxOutputTokens` | 否 | 模型 profile；不含密钥 |
| `check.command` | 否 | 候选世代里的附加检查命令（`bash -c`，cwd 为候选） |
| `check.timeoutMs` | 否 | 附加检查的超时，默认 60000 |
| `check.sandbox` | 否 | `auto`（默认）用 bwrap；`require` 缺 bwrap 即失败；`off` 不用 |

## 命令与端点

```sh
pnpm install     # 首次或 vendor 变化时
pnpm start       # node core/main.js
pnpm status      # 当前世代、core 状态、最近事务
pnpm log         # 逐行事务账本
pnpm rollback    # 回到上一个提交过的世代
node core/cli.js verify   # 只校验 core 哈希
node core/cli.js replay [session]   # 打印这一会话会发给模型的消息
```

- `GET /health` → `{ ok, cell, version, planner, model, key, tools, generation, core, transaction }`
- `GET /api/history` → `{ cell, messages: [{ role, text, thinking? }] }`
- `GET /api/sessions` → `{ current, sessions: [{ id, createdAt, title?, records }] }`
- `POST /api/sessions` `{ title? }` → `{ current }`；新建并切换
- `POST /api/sessions/select` `{ id }` → `{ current }`；切换会话
- `POST /api/sessions/delete` `{ id }` → `{ ok }`；不能删当前会话
- `GET /api/transactions` → `{ cell, current, generations, core, records: [...] }`
- `POST /api/rollback` `{ to? }` → `{ ok, from, to }`；缺省回到上一个提交过的世代
- `POST /api/chat` `{ text }` → SSE：`text` / `thinking` / `tool` / `transaction` / `app/changed` / `done` / `error`
- `GET /app/…` 从当前世代提供可改的 app；其余 GET 从固定外壳提供；`/api/*` 未命中返回 404

## 事务

一轮对话的写入全部落在候选世代 `app/gen/N+1`；整轮结束后按顺序检查：

1. `layout`：候选里必须有 `index.html`。
2. `syntax`：每个 `.js` 过 `node --check`，每个 `.json` 能解析。
3. `command`：清单声明了 `check.command` 时在候选里执行。
4. `health`：用当前 core 在临时根里启动候选，`/health`、`/app/` 必须可用。
5. `memory`：同一进程用当前 `data/` 的副本读 `/api/history`；读不了旧记忆就判失败。
6. `core`：检查前后重算 core 哈希，必须不变。

全部通过才把 `app/current` 原子地指向新世代并写账本；任何一项失败，候选留在
`app/gen/N+1`，`current` 不动。`core` 或清单哈希与 `agent.json` 不符时，
`/health` 报 `core: "mismatch"`，对话拒绝写入——判官变了，裁决无效。

检查在 bwrap 里执行（可用时）：整个根只读，只有候选世代与临时 `data/` 可写，
检查代码改不了真正的 `core/`；没有 bwrap 时退化为普通进程，`sandbox` 检查项
会写明 `none`。

启动时做一次恢复：删掉未完成的指针临时文件；`current` 丢失或指向不存在的
世代时，指回最近一次提交；删除没有任何事务记录的候选；账本末行撕裂则另起
一行，不让新记录粘在半行后面。

保留最近 5 个提交世代与最近 3 个被拒候选，其余目录清掉；账本只追加。

## 会话与上下文

- 一个 cell 可以有多个会话，`data/sessions/current` 指向当前会话；切换是显式动作，回合进行中拒绝切换。
- 会话日志除 `turn/*`、`tool/*` 外，还写 `message/user`、`message/assistant`（reasoning / text / toolCalls）、`message/tool`、`message/notice`；模型上下文由这些消息投影而来。
- 每次模型调用发送完整历史；不截断、不摘要、不压缩。上下文超出模型窗口时返回错误，由使用者新建或切换会话。
- 工具调用保留 provider 的 `tool_call_id`；结果与调用成对进入下一轮。被拒绝或中止的回合写成 `message/notice`，模型下一轮能看到。

## 边界

- `app/` 可改；`core/`、`core/shell/`、`agent.json`、`vendor/`、`.softlet/` 不可改。
- C2 工具：`read` / `write` / `edit` / `shell`，路径守卫只放行候选世代；`shell` 的 cwd 是候选目录，但它不是沙箱。
- 外壳（全屏画布、悬浮球、对话与世代面板）在 `core/shell/`，不可改；`app/` 是唯一可改的形体。
- 外壳不占布局：画布铺满窗口，球可拖到四边并记住位置；面板分「对话」「世代」两页，回滚是用户动作，不经 agent。
- 没有构建步骤：`app/` 是浏览器直接消费的源码，检查即运行时验证。
- 密钥不在 cell 内：启动时从 `DEEPSEEK_API_KEY` 或细胞外的 `credentials.env` 读取。
- cell 不依赖本仓库：不出现 `workspace:*`、绝对仓库路径或指向仓库的符号链接。

## 生成与验收

```sh
pnpm cell:new <dir> [--name name] [--port 4319]
pnpm cell:check <dir>
pnpm cell:detach <dir> [--live] [--keep]
```

`cell:new` 打包 vendor、编译 core、生成第 1 代、写入 core 哈希、安装依赖，并做一次
`/health` 冒烟；`cell:check` 再独立验证目录、清单、`app/current` 指针、core 哈希、
无泄漏，以及启动后的 `/health`、`/`、`/api/history`、`/api/transactions`。

`cell:detach` 把 cell 复制到别处，在最小环境里重跑：复制后没有符号链接逃出
文件夹、没有文件提到主仓库；core 校验、提交、拒绝、回滚、启动与 `/app/` 全部
在 bwrap 遮住主仓库路径的环境里通过。加 `--live` 时再跑一轮真模型改动。
