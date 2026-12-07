# Cell v1：目录与清单约定

状态：冻结（C1，2026-12-07）。

一个 cell 是一个能脱离本仓库独立运行的文件夹。它是一个软件，不是一个实例。

## 目录

```text
<cell>/
  agent.json          # 清单：身份、入口、端口、模型 profile、核心版本
  core/main.js        # 预构建运行时：健康检查、对话、工具循环
  core/shell/         # 固定外壳：对话、转录、app 预览
  app/                # 可改的形体；纯源码，无构建
  data/               # 运行时数据：会话与聊天记录，不进 git
  vendor/*.tgz        # @softlet 运行时包，离线可装
  AGENTS.md           # 给 cell 里的 agent 的边界说明
  package.json        # 只有 file:vendor 依赖，没有 workspace:*
  pnpm-workspace.yaml # pnpm v11 的 overrides，把 @softlet/* 指到 vendor
```

## 清单字段

| 字段 | 必填 | 含义 |
|---|---|---|
| `manifestVersion` | 是 | 当前为 `1` |
| `name` | 是 | 细胞名；同时是会话的 `instanceId` |
| `version` | 否 | 软件版本 |
| `core.version` | 否 | 运行时版本 |
| `app.root` | 是 | 静态根，默认 `app` |
| `runtime.entry` | 是 | 入口，默认 `core/main.js` |
| `runtime.port` | 否 | 默认 4319；`PORT` 环境变量优先 |
| `model.provider` / `baseURL` / `model` / `reasoning` / `temperature` / `maxOutputTokens` | 否 | 模型 profile；不含密钥 |

## 命令与端点

```sh
pnpm install     # 首次或 vendor 变化时
pnpm start       # node core/main.js
```

- `GET /health` → `{ ok, cell, version, planner, model, key }`
- `GET /api/history` → `{ cell, messages: [{ role, text, thinking? }] }`
- `POST /api/chat` `{ text }` → SSE：`text` / `thinking` / `tool` / `app/changed` / `done` / `error`
- `GET /app/…` 提供可改的 app；其余 GET 从固定外壳提供；`/api/*` 未命中返回 404

## 边界

- `app/` 可改；`core/`、`core/shell/`、`agent.json`、`vendor/` 不可改。
- C2 工具：`read` / `write` / `edit` / `shell`，路径守卫只放行 `app/`；`shell` 的 cwd 是 `app/`，但它不是沙箱，C3 之后再上隔离。
- 外壳（对话、转录、预览）在 `core/shell/`，不可改；`app/` 是唯一可改的形体。
- 没有构建步骤：`app/` 是浏览器直接消费的源码。
- 密钥不在 cell 内：启动时从 `DEEPSEEK_API_KEY` 或细胞外的 `credentials.env` 读取。
- cell 不依赖本仓库：不出现 `workspace:*`、绝对仓库路径或指向仓库的符号链接。

## 生成与验收

```sh
pnpm cell:new <dir> [--name name] [--port 4319]
pnpm cell:check <dir>
```

`cell:new` 打包 vendor、编译 core、安装依赖，并做一次 `/health` 冒烟；`cell:check`
再独立验证目录、清单、无泄漏、以及启动后的 `/health`、`/`、`/api/history`。
