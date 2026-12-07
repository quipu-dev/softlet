# Cell 契约（manifestVersion 2）

一个文件夹就是一个软件：可读源码、可重建产物、一条命令启动。

## 目录

```text
<cell>/
  packages/        # 唯一源码实体：kernel、planner、session、cell-host
  dist/            # 唯一产物根；一个目录一个包，可随时删除重建
  data/            # 记忆：会话，明文
  node_modules/    # 依赖；平铺的真实文件，随文件夹复制
  agent.json       # 身份与启动契约
  start.js         # 启动器：依赖 → 重建 → 执行入口
  .softlet/        # 运行痕迹：run.json（pid/端口/状态）、run.log
  app/             # 可改的软件源码，无构建步骤
  AGENTS.md        # 给在这个文件夹里工作的 agent 的说明
```

## 清单

| 字段 | 必填 | 含义 |
|---|---|---|
| `manifestVersion` | 是 | `2` |
| `name` | 是 | 细胞名 |
| `version` | 否 | 软件版本 |
| `runtime.entry` | 是 | 产物里的入口，相对 cell 根，例如 `dist/cell-host/main.js` |
| `runtime.port` | 否 | 端口；缺省绑定临时端口并写运行痕迹 |
| `source` / `out` / `data` | 否 | 路径覆盖，默认 `packages` / `dist` / `data` |
| `model.*` | 否 | 模型 profile；不含密钥 |

没有 `check`、`core.hash`、`lineage`。

## 一条命令

```sh
node start.js
```

1. 依赖缺失：明确报错，并指出要跑 `pnpm install`；
2. `packages/` 比 `dist/` 新或产物缺失：按依赖顺序重建；
3. 执行 `runtime.entry`；
4. 写运行痕迹（pid、端口、启动时间）。

主代与子代使用同一个启动器；启动器是纯 ESM、只用 `node:` 内置模块，小到可以由外部整个重写。

## 构建

- 启动器对 `packages/*` 做拓扑排序，逐个运行该包自己的 `build` 脚本，并用 `OUT_DIR`
  指定产物位置；启动器不认识 `tsc`，也不认识 Vite。
- 默认产物落到 `dist/<包名>/`；`dist/<包名>/package.json` 保留包名，`exports` 指向编译后的入口。
- `node_modules/@softlet/*` 是指向 `../../dist/*` 的相对链接，Node 因此加载产物而不是源码。
- 源码比产物新即重建；构建失败时错误进入 `.softlet/run.log`，进程以非零码退出。

## 工具作用域

模型拿到四个工具：`read`、`write`、`edit`、`shell`。相对路径从 cell 根算起，不是从
`app/`：`packages/`、`agent.json`、`start.js`、`app/` 都能读写——没有只读内核。

绝对路径原样使用，所以一个 cell 可以直接读写另一个 cell 的源码（修复坏掉的细胞）。
没有路径守卫：`shell` 本来就能 `cd ..`、联网、删文件夹，保留一个能被绕过的阻断只是
假边界。真正的边界是 OS 权限。

`AGENTS.md` 会被读进 system prompt（拼在代码内建的协议之前），所以这份约定是
可执行的提示词，而不是装饰文档。它本身也是普通文件，可以改。

## 运行契约

1. **统一手势**：根目录固定有 `node start.js`。`start.js` 内部可改，但文件名与参数语义不变；外部工具只依赖这一个手势。
2. **端口**：`runtime.port` 可选。缺省绑定临时端口，把实际地址写入 `.softlet/run.json`；显式端口被占用时报错退出，不静默换端口。
3. **崩溃可见**：启动器与入口的 stdout/stderr（含构建失败）追加到 `.softlet/run.log`；`run.json` 记录 `starting / listening / exited` 与 exitCode/signal；同一 cell 的第二个实例拒绝启动。
4. **依赖自包含**：`pnpm-workspace.yaml` 里 `nodeLinker: hoisted`，`node_modules` 是真实文件；目录复制后断网仍能启动，不需要重装。

## 可选接口

软件可以选择提供，也可以不提供：

- `GET /health`：还活着吗，以及名字、模型、密钥状态；
- `POST /api/chat` + SSE：对话；
- `GET /api/history` / `/api/sessions`、`POST /api/sessions/{select,delete}`：会话；
- 任意业务 API。

会话是记忆，不是软件状态：切换会话不改变源码，两个会话的 `message/*` 互不可见。
一轮失败或被中止时，写一条 `message/notice`，同时写一行到 `.softlet/run.log`；
历史不截断、不摘要。

它们不是平台协议，只是这个软件的接口。

## 复制与自举

复制文件夹即可。可以裁剪、可以只取部分源码、可以带或清空 `data/`；不记录来源、不继承权限、不接受升级。

`pnpm cell:trim <dir>` 从主仓库裁出一个全能子代：带源码、文档与已装依赖，丢掉 VCS 元数据、
`dist/`、`instances/` 与 `.softlet/`，换新名字和临时端口，然后跑一次 `node start.js` 证明它能起。
子代与主代是同一个契约下的两个 cell。

写坏子代之后只有一条修复路径：外部读它的源码改好，再重启。没有内置恢复通道，也没有回滚。

## 与主仓库的关系

生成的 cell 满足本契约（`pnpm cell:new` → `pnpm cell:check` → `pnpm cell:detach`）。

主仓库本身也是同一契约下的 cell：根目录有 `agent.json`（`runtime.entry` 是
`dist/host/main.js`，显式端口 4319）与 `start.js`，源码在 `packages/`（运行时、宿主、web），
产物在 `dist/`。`pnpm start` 只是 `node start.js` 的别名；`pnpm dev` 仍用 `tsx` 直接跑源码。
旧 M 宿主冻结为 donor，行为不再演进。从主仓库裁出子代（自举）尚未实施。
