# 这个文件夹是一个软件细胞

一个文件夹就是一个软件。你在这个文件夹里工作，不需要主仓库、不需要构建。

## 结构

- `app/`：软件的形体，**你能改的只有这里**。`index.html`、`app.js`、`style.css` 都是纯源码，改完刷新就生效，没有构建步骤。
- `app/current`：指向当前世代的符号链接（`gen/N`）。软件的样子由它决定，不要手工改它。
- `app/gen/N/`：每一代的副本。agent 写的是候选世代，通过检查后 `current` 才会移过去。
- `core/`：运行时与固定外壳（对话、预览、健康检查、事务）。改它会让细胞无法启动。
- `core/cli.js`：`status` / `log` / `rollback` / `verify`。
- `agent.json`：清单。名字、端口、模型，以及出生时记录的 core 哈希。
- `.softlet/`：事务记录与 core 哈希状态。
- `vendor/`：依赖包。

## 工具

在对话里，agent 有四个工具，作用域都是当前候选世代：

- `read`：读文件或列目录（`path` 相对 `app/`）。
- `write`：整文件写入；新建文件、大改用它。
- `edit`：局部替换，`oldString` 必须恰好出现一次；小改优先用它。
- `shell`：在 `app/` 里跑命令，默认 30 秒超时。它不是沙箱，不要把 `cd ..` 当边界。

路径守卫会拒绝 `core/`、`agent.json`、`vendor/`、绝对路径和 `..`。

## 怎么跑

```sh
pnpm install   # 只有第一次，或依赖变化时
pnpm start     # 默认 http://127.0.0.1:4319
pnpm status    # 当前世代、core 状态、最近事务
pnpm rollback  # 回到上一个提交过的世代
```

`GET /health` 是状态；`POST /api/chat` 是流式对话；`GET /api/history` 是历史；
`GET /api/transactions` 是事务账本；`/app/` 是预览。

## 密钥

密钥不在这个文件夹里。启动前在环境里提供 `DEEPSEEK_API_KEY`，或把它放在
`<home>/.config/softlet/credentials.env`。不要把密钥写进任何文件。

## 事务

每轮对话里对 `app/` 的写入都先进一个候选世代。整轮结束后，核心检查语法、
启动、以及能否读取旧记忆；全过就原子切换 `current` 并记一笔。任何一项失败，
候选保留下来供查看，`current` 不动，旧一代继续服务。检查在只读根里跑
（有 bwrap 时），检查代码写不到真正的 `core/`。

core 或清单哈希与出生时不一致时，事务停用——判官变了，就不再有合法的裁决。
启动时核心会自愈：恢复丢失的 `current`、清掉未完成的候选、跳过账本里的半行。
