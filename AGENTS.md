# 这个文件夹是一个软件细胞

一个文件夹就是一个软件。`node start.js` 就是全部。

## 什么是什么

- `packages/`：唯一源码实体。`kernel` 是 agent 运行时，`planner` 是 DeepSeek 规划，`session` 是追加式会话记录，`cell-host` 是 HTTP 宿主与外壳（对话、设置、悬浮球）。
- `dist/`：产物根，一个包一个目录。删掉可重建，不要手改。
- `node_modules/`：依赖，平铺的真实文件，随文件夹复制。
- `data/`：记忆。会话 JSONL，明文，可以清空；不进 git。
- `agent.json`：清单（`manifestVersion: 2`）。入口 `dist/cell-host/main.js`。
- `start.js`：唯一启动手势。依赖检查 → 重建过期产物 → 执行入口。
- `.softlet/`：运行痕迹。`run.json` 记 pid、端口、状态；`run.log` 是启动器与入口的 stdout/stderr。可删。
- `docs/`：契约与决策记录（`docs/cell-v2.md`、`docs/adr/`）。
- `tools/`：造 cell 的手势——`cell:new`（复制自己）、`cell:check`、`cell:detach`、`smoke`。
- `tests/`：端到端测试。

没有 `app/`、`apps/`、`instances/`：软件的界面就在 `packages/` 里，由入口提供。

## 怎么跑

```sh
pnpm install        # 只有第一次，或依赖变化时
node start.js       # 重建 dist/，起在 4319（子代用临时端口）
pnpm dev            # 同一条宿主，从源码跑（tsx），不构建
pnpm dev:shell      # 只跑 Vite 开发服务器，代理 /api 到 4319
pnpm test           # 单元测试；源码坏了也跑得动
pnpm verify         # build + typecheck + 测试 + HTTP smoke
```

## 造 cell

```sh
pnpm cell:new <dir> --name <name>        # 复制自己：源码、文档、tools、tests、依赖
pnpm cell:new <dir> --name <name> --drop tools,tests
pnpm cell:new <dir> --name <name> --no-git
pnpm cell:check <dir> [--live]           # 契约 + 启动 + 可选真模型
pnpm cell:detach <dir>                   # 复制到别处、遮住仓库、证明能活
```

`cell:new` 清空记忆、换新名字、改成临时端口，并 `git init` 出一个新仓库；初始提交
是外部修复的基线。子代与主代是同一个契约下的两个 cell。

## 没有谱系

复制就是复制。子代不记录来源、不继承权限、不接受升级、不汇报。改坏了由外部
（DSH、另一个 cell）读源码修，或者 `git checkout -- <file>` 回到基线：没有内置
恢复通道，没有检查闸门，没有回滚。

## 工具与沙箱

对话里的四个工具（`read`、`write`、`edit`、`shell`）以 cell 根为工作目录，可以读写
整个文件夹和文件夹以外的地方——一个 cell 要能修另一个 cell。真正的边界是 OS 权限。

## 重启

改完 `packages/` 需要重启才生效：设置页有「退出并重建」，或者 Ctrl-C 再
`node start.js`。没有守护进程。

## 密钥

密钥不在这个文件夹里：`DEEPSEEK_API_KEY` 走环境，或放在 `<home>/.config/softlet/credentials.env`（600）。不要把密钥写进任何文件。
