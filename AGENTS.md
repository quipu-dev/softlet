# 这个文件夹是一个软件细胞

一个文件夹就是一个软件。主仓库本身也是 cell：`node start.js` 就是全部。

## 什么是什么

- `packages/`：唯一源码实体。`kernel`、`planner`、`schema`、`session`、`store` 是运行时；`host` 是本地宿主（HTTP API）；`web` 是 React 外壳。
- `dist/`：产物根，一个包一个目录。删掉可重建，不要手改。
- `node_modules/`：依赖，平铺的真实文件，随文件夹复制。
- `instances/`：记忆。实例、页面版本、行、回收站；明文，可以清空。
- `apps/cell/`：cell 模板。`cell:new` 把它物化成新 cell 的 `packages/cell-host`。
- `agent.json`：清单（`manifestVersion: 2`）。入口 `dist/host/main.js`，端口 4319。
- `start.js`：唯一启动手势。依赖检查 → 重建过期产物 → 执行入口。
- `.softlet/`：运行痕迹。`run.json` 记 pid、端口、状态；`run.log` 是 stdout/stderr。可删。
- `docs/`：契约与决策记录（`docs/cell-v2.md`、`docs/adr/`）。

## 怎么跑

```sh
pnpm install        # 只有第一次，或依赖变化时
node start.js       # 重建 dist/，起在 http://127.0.0.1:4319
pnpm dev            # 同一条宿主，从源码跑（tsx），不构建
pnpm verify         # build + typecheck + 测试 + smoke
```

## 造 cell

```sh
pnpm cell:new <dir> --name <name>    # 从模板生成一个新的 v2 cell
pnpm cell:trim <dir> --name <name>   # 从主仓库裁出一个全能子代
pnpm cell:check <dir> [--live]       # 契约 + 启动 + 可选真模型
pnpm cell:detach <dir>               # 复制到别处、遮住仓库、证明能活
```

`cell:trim` 复制源码与已装依赖，清空记忆，换成新名字，端口改为临时端口，然后跑一次
`node start.js` 证明它能起。子代和主代是同一个契约下的两个细胞。

## 没有谱系

复制就是复制。子代不记录来源、不继承权限、不接受升级、不汇报。改坏了由外部
（DSH、另一个 cell）读源码修：没有内置恢复通道，没有检查闸门，没有回滚。

## 工具与沙箱

对话里的四个工具（`read`、`write`、`edit`、`shell`）以 cell 根为工作目录，可以读写
整个文件夹和文件夹以外的地方——一个 cell 要能修另一个 cell。真正的边界是 OS 权限。

## 密钥

密钥不在这个文件夹里：`DEEPSEEK_API_KEY` 走环境，或放在 `<home>/.config/softlet/credentials.env`（600）。不要把密钥写进任何文件。
