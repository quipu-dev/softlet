# Cell v1：现行实现契约

状态：现行实现。目标契约见 [cell-v2](cell-v2.md)。

一个 cell 是一个能脱离本仓库独立运行的文件夹。它是一个软件，不是一个实例。

## 目录

```text
<cell>/
  agent.json          # 清单：身份、入口、端口、模型 profile、core 版本与哈希
  core/main.js        # 预构建运行时：健康检查、对话、会话、工具循环
  core/runner.js      # 消息、工具与事件
  core/cli.js         # status / verify / replay / seal
  core/shell/         # 固定外壳：全屏 app 画布 + 悬浮球（对话、会话）
  app/                # 唯一可改的形体；纯源码，直接生效
  data/sessions/      # 会话日志：每会话一个 JSONL 与 current 指针
  .softlet/           # core 哈希状态
  vendor/*.tgz        # @softlet 运行时包，离线可装
  AGENTS.md           # 给 cell 里的 agent 的边界说明
  package.json        # 只有 file:vendor 依赖，没有 workspace:*
  pnpm-workspace.yaml # pnpm v11 的 overrides，把 @softlet/* 指到 vendor
```

`app/` 的当前内容就是软件的当前形态。没有世代、没有 `current` 符号链接、没有候选目录。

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

清单里没有检查命令：cell 不做每轮裁决。

## 命令与端点

```sh
pnpm install     # 首次或 vendor 变化时
pnpm start       # node core/main.js
pnpm status      # core 状态与会话数
pnpm replay      # 打印当前会话会发给模型的消息
node core/cli.js verify   # 只报告 core 哈希
node core/cli.js seal     # 写入 core 哈希（出生时）
```

- `GET /health` → `{ ok, cell, version, planner, model, key, tools, core }`
- `GET /api/history` → `{ cell, messages: [...] }`
- `GET /api/sessions` → `{ current, sessions: [{ id, createdAt, title?, records }] }`
- `POST /api/sessions` `{ title? }` → `{ current }`；新建并切换
- `POST /api/sessions/select` `{ id }` → `{ current }`；切换会话
- `POST /api/sessions/delete` `{ id }` → `{ ok }`；不能删当前会话
- `POST /api/chat` `{ text }` → SSE：`text` / `thinking` / `tool` / `app/changed` / `done` / `error`
- `GET /app/…` 提供可改的 app；其余 GET 从固定外壳提供；`/api/*` 未命中返回 404

## 编辑

- `read` / `write` / `edit` / `shell` 直接作用于 `app/`；写就是生效。
- 没有候选、没有试运行、没有自动回滚；写坏了页面会坏，错误在浏览器控制台、服务端日志与工具结果里。
- 检查、语法验证、测试都由使用者或模型自己运行，不是宿主的前置闸门。
- `core/`、`agent.json`、`vendor/`、`.softlet/` 不在工具作用域内；`shell` 仍可绕过，这一点不掩饰。

## 会话与上下文

- 一个 cell 可以有多个会话，`data/sessions/current` 指向当前会话；切换是显式动作，回合进行中拒绝切换。
- 会话日志写 `turn/*`、`tool/*` 与 `message/user`、`message/assistant`（reasoning / text / toolCalls）、`message/tool`、`message/notice`；模型上下文由消息投影而来。
- 每次模型调用发送完整历史；不截断、不摘要、不压缩。上下文超出模型窗口时返回错误，由使用者新建或切换会话。
- 工具调用保留 provider 的 `tool_call_id`；结果与调用成对进入下一轮。被拒绝或中止的回合写成 `message/notice`。

## 边界

- `app/` 可改；`core/`、`core/shell/`、`agent.json`、`vendor/`、`.softlet/` 不可改。
- 外壳（全屏画布、悬浮球、对话与会话）在 `core/shell/`，不可改；`app/` 是唯一可改的形体。
- 没有构建步骤：`app/` 是浏览器直接消费的源码。
- 密钥不在 cell 内：启动时从 `DEEPSEEK_API_KEY` 或细胞外的 `credentials.env` 读取。
- cell 不依赖本仓库：不出现 `workspace:*`、绝对仓库路径或指向仓库的符号链接。
- core 哈希只用于识别内核是否还是出生时的版本；不一致时 `/health` 报 `core: "mismatch"`，细胞继续服务。

## 生成与验收

```sh
pnpm cell:new <dir> [--name name] [--port 4319]
pnpm cell:check <dir>
pnpm cell:detach <dir> [--live] [--keep]
```

`cell:new` 打包 vendor、编译 core、安装依赖、写入 core 哈希，并做一次 `/health` 冒烟；
`cell:check` 再独立验证目录、清单、core 哈希、无泄漏，以及启动后的 `/health`、`/`、
`/app/`、`/api/history`、`/api/sessions`。

`cell:detach` 把 cell 复制到别处，在最小环境里重跑：复制后没有符号链接逃出文件夹、
没有文件提到主仓库；core 校验、直接编辑、坏文件仍被服务、宿主仍健康，全部在 bwrap
遮住主仓库路径的环境里通过。加 `--live` 时再跑一轮真模型改动。
