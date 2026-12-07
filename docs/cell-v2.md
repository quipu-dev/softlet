# Cell v2：目标契约（未实现）

状态：设计稿。现行实现仍是 [cell-v1](cell-v1.md)；本文件描述白皮书 3.0 的方向。

## 目录

```text
<cell>/
  packages/        # 唯一源码实体（运行时、harness、软件本体）
  dist/            # 产物根；内部结构自由，可删除重建
  data/            # 记忆：会话与数据，明文
  node_modules/    # 依赖；随 cell 复制或按 lock 重装
  agent.json       # 身份与启动契约
  start.js         # 种子：检查依赖 → 重建过期产物 → 执行入口
```

`core/` 与 `app/` 只是默认模板在 `dist/` 里的子目录，不是契约。

## 清单

| 字段 | 必填 | 含义 |
|---|---|---|
| `manifestVersion` | 是 | `2` |
| `name` | 是 | 细胞名 |
| `version` | 否 | 软件版本 |
| `runtime.entry` | 是 | 产物里的入口，相对 `dist/` |
| `runtime.port` | 否 | 端口；缺省可用临时端口并写运行痕迹 |
| `source` / `out` / `data` | 否 | 路径覆盖，默认 `packages` / `dist` / `data` |
| `model.*` | 否 | 模型 profile；不含密钥 |

没有 `check`、`core.hash`、`lineage`。

## 一条命令

```sh
node start.js
```

1. 依赖缺失：明确报错，或按配置离线安装；
2. `packages/` 比 `dist/` 新：重建；
3. 执行 `runtime.entry`；
4. 写运行痕迹（pid、端口、启动时间）。

主代与子代使用同一个启动器；启动器本身必须小到可以由外部重写。

## 运行契约

1. **统一手势**：根目录固定有 `node start.js`。`start.js` 是薄启动器，内部可改，但文件名与参数语义不变；外部工具只依赖这一个手势。
2. **端口**：`runtime.port` 可选。缺省绑定临时端口，把实际地址写入 `.softlet/run.json`；显式端口被占用时报错退出，不静默换端口。
3. **崩溃可见**：入口的 stdout/stderr 追加到 `.softlet/run.log`；`run.json` 记录 `starting / listening / exited` 与 exitCode/signal；同一 cell 的第二个实例拒绝启动。
4. **依赖自包含**：`node_modules` 必须是真实文件或可由 cell 内离线材料重建；不依赖指向全局 store 的符号链接，保证目录复制后断网仍能启动。

## 可选接口

软件可以选择提供，也可以不提供：

- `GET /health`：还活着吗；
- `POST /api/chat` + SSE：对话；
- `GET /api/history` / `/api/sessions`：会话；
- 任意业务 API。

它们不是平台协议，只是这个软件的接口。

## 复制

复制文件夹即可。可以裁剪、可以只取部分源码、可以带或清空 `data/`；不记录来源、不继承权限。

## 与 v1 的差异

- 不再有 `core/`、`app/` 固定位置；不再有 `app/current`、世代、事务、回滚。
- 不再有 `vendor/*.tgz`；运行时源码在 `packages/`。
- 启动包含构建；构建由 agent 或启动器触发。
- 恢复依赖外部读源码，不内建通道。
