# M1 报告：Web MVP 的垂直切片

- 日期：2026-12-07 01:00（GMT+8）
- 结论：**M1 完成**，含真实模型验收。说一句话 → 模型长出页面 → 你审批 → 表单落库 → 重启后页面和数据都在。

## 验收（我实际跑出来的，不是设计稿）

| 命令 | 结果 |
|---|---|
| `pnpm verify` | build + typecheck + **314 个测试 / 35 个文件** + HTTP smoke，全绿 |
| `pnpm e2e:m1` | 生长 → **重启宿主** → 审批 → 落库 → 再重启 → 数据还在 |
| `pnpm e2e:live` | 真实 DeepSeek，**3 次全 PASS**；首次规划 2.5–3.1s，端到端 7.5s |
| `pnpm smoke` | 健康检查、建实例、跑一轮、UI 静态页 200 |

真实模型那三次的产物：

```
run A: 4 blocks [form, stat, table, chart]   tools: read_page, apply_page_patch
run B: 3 blocks [form, table, stat]          tools: apply_page_patch, ensure_columns
run C: 4 blocks [form, table, chart, stat]   tools: read_page, apply_page_patch, ensure_columns ×2, read_page
```

模型自动选了 `deepseek-flash`（`/models` 只返回 2 个 id，配置里的 `deepseek-v4-flash` 不在其中，启动时自动改选并在日志里打印）。

## 你现在就能用

```sh
pnpm install
pnpm start            # 构建后监听 http://127.0.0.1:4319
```

- 打开页面 → 右上「新建软件」→ 左边说「我想每天做 100 个俯卧撑，帮我记组数和时间」→ 出现审批卡 → 允许 → 右边长出表单、列表、图表、统计卡 → 填一条 → 刷新还在。
- 密钥在 `<home>/.config/softlet/credentials.env`（我已读到，未被写进仓库）。没有密钥时宿主仍能启动，规划器降级为脚本版，页面上会显示"脚本规划器"。
- 实例数据在 `instances/instances/<id>/`：`app.json`（页面）、`data.sqlite`（数据）、`history/`（每次生长前的快照）、`state/`（运行状态与日志）。这三个 live 实例留作证据，可直接删。

## 交付清单（对上路线图 M1 的每一行）

| M1 要求 | 落点 | 证据 |
|---|---|---|
| 实例目录 | `packages/store/src/instance.ts` | `instance.test.ts`；`instances/` 实测 |
| 通用 CRUD + 加法式 DDL | `packages/store/src/db.ts`、host 的 `/data/:table` | `db.test.ts`；只允许页面里出现过的表 |
| 槽位 v1 校验与渲染 | `packages/schema`、`packages/web/src/blocks.tsx` | `schema.test.ts`、`app.test.tsx` |
| 三个工具 + 审批 | `packages/host/src/tools.ts`、`runner.ts` | `growth.test.ts`（重启后审批仍可恢复） |
| Planner 接 AI SDK | `packages/planner/src/ai-planner.ts` | `e2e:live` 三次 |
| 重启恢复 | `FileStateStore`（原子快照 + JSONL 日志） | 上游 6 项契约 + 重启 e2e |
| 前端双栏 | `packages/web`（React + Vite，构建后由宿主同端口托管） | jsdom 渲染与提交测试；打包 230KB / gzip 72KB |

## 三个偏离，都写在这里而不是藏起来

1. **chart / stat 的渲染提前做了**（原计划 M3）。原因是真实模型第一次就吐了 chart 和 stat，留占位符等于演示时露馅。只做了渲染（浏览器端聚合），M3 的工具化与审批分级没动。
2. **数据层用 `node:sqlite`**（Node 24 内置，experimental）。为的是零原生编译、打包简单；适配器收在 `packages/store/src/db.ts`，换 better-sqlite3 只改一个文件。代价是控制台会有一行实验特性警告。
3. **审批只拦 `apply_page_patch`**。`ensure_columns` 只做加法 DDL（不会删列），所以直接执行；但它改的是表结构，`history/` 只快照页面、不快照表结构——这是 M2 要补的洞。

## 没验证 / 已知问题（醒来先看这段）

- **没有真实浏览器截图验收**：UI 只有 jsdom 渲染测试 + HTTP 冒烟。版式、滚动、移动端都可能不好看。
- **单进程假设**：同一实例并发两个 run 没有处理，锁与队列属于 M4。
- **没有撤销界面**：`history/` 已经在落盘，但 M2 才有"回到上一步"。
- **表结构没有快照**：页面能回滚，表结构不能。
- **规划器不稳定但可用**：同一句话的工具调用次数 2–5 次不等，时延 3–8s；`rangeDays` 偶尔仍会自己改（提示词压了一版，不保证）。
- **密钥只做了文件权限**（600、目录 700、不入库），没有 OS keychain。
- **图表在浏览器端聚合**：几千行以内没问题，再大要下推 SQL。
- **错误信息**：工具错误是中文，但 HTTP 层与模型失败仍是英文原文。

## 提交

```
233e1a6 feat(web): render chart and stat blocks; planner prompt fixes
55ad96a feat(host,web,planner): working M1 growth loop with a real model
9d28428 feat(schema,store): slot v1 schema and a durable per-instance store
```

## 下一步

M2 只有一件事：**让"长歪了"能退回去**——把 `history/` 接进界面，加时间线与撤销/重做，并把表结构变更也纳入快照。做完它，这东西才敢天天用（路线图里的判定没变）。
