# 端口与模型是本地配置

- 状态：已接受
- 日期：2026-12-08
- 相关：ADR-AHQYWCFN（模型 profile 存在 agent.json，已取代）、ADR-AJD31W2D（端口是 manifest 状态，已取代）、ADR-Y76VCBKG（一个源码根）、ADR-1SNQ5HMZ（复制集合是 git 视图）

## 背景

`agent.json` 同时装身份（`manifestVersion` / `name` / `version` / `runtime.entry`）和本地状态
（`runtime.port` / `model.*`）。写回只有三条路径，但三条都会改 tracked 文件：

- `cell:new` 出来的子代首启，入口绑临时端口后把端口写回 `agent.json`，子代一启动就有一行未提交；
- 设置页保存模型（`PUT /api/model`）后工作树变脏；
- 设置页改端口（`PUT /api/port`）后工作树变脏。

ADR-AHQYWCFN / ADR-AJD31W2D 自己把这两条写进了“负面”。身份是软件的一部分，端口和模型是“这台机器上
这个人怎么跑它”；两者混在一个 tracked 文件里，复制、提交、回滚都会带上别人的机器设置。

## 决定

1. `agent.json` 只放身份与入口契约：`manifestVersion` / `name` / `version` / `runtime.entry` /
   `source` / `out` / `data`。运行期只读。
2. 新增根目录 `config.json`（`.gitignore` 里 `/config.json`），放 `port` 和 `model.*`。解析顺序是
   「代码默认值 ← `config.json`」；缺失或损坏时用默认值并打一行日志。
3. 写回只写 `config.json`：首启 pin 端口、`PUT /api/port`、`PUT /api/model`。原子写（临时文件 →
   rename）。
4. **不做自动迁移**：旧 cell 的 `agent.json` 里残留的 `runtime.port` / `model` 不再读取，启动时
   打一行警告；由那个 cell 的 agent 自己把字段搬进 `config.json`。
5. `cell:new` 不复制 `config.json`（它在 git 视图之外），子代首启写自己的；结构检查断言
   `agent.json` 里没有 `port` / `model`。
6. 端口稳定性不退化：`config.json` 跨重启保留，页面重连、启动器端口重试都按原样工作。

## 后果

- 正面：`cell:new`、保存模型、改端口之后 `git status` 都干净；工作树只反映软件本身。
- 正面：复制 cell 不再带别人的端口和模型；模型选择是操作者本地的。
- 正面：`agent.json` 不会再被入口覆盖，外部编辑与运行期写回不再竞争。
- 负面：`config.json` 被 `git clean -xdf` 或手工删除后回到默认（模型回到默认 profile、端口重新
  分配），需要重新设置。
- 负面：旧 cell 必须自己迁移一次，否则模型和端口静默回到默认（有警告，但不阻断）。
- 负面：`cell:new` 的子代不继承父代的模型选择；要继承得显式 `--include config.json`（同时也会
  继承端口，通常不想要）。

## 备选

- 放 `data/config.json`：`data/` 是记忆、可清空，清空记忆会静默丢模型和端口 pin；语义错配。放弃。
- 放 `.softlet/config.json`：`.softlet/` 是运行痕迹、可删，且不可发现。放弃。
- 双层（`agent.json` 存默认 + `config.json` 覆盖）：复制能带默认值，但两个来源、两个写者，当前
  没有共享 profile 的需求。保留为将来选项。
- 整体改名 `config.json`：断掉所有读者，manifest 的身份/契约语义丢失。放弃。

## 复看条件

出现多 cell 共享模型 profile 的需求，或需要把 `config.json` 纳入版本控制以复现一套环境时。
