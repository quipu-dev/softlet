# 这个文件夹是一个软件细胞

一个文件夹就是一个软件。你在这个文件夹里工作，不需要主仓库。

## 结构

- `app/`：软件的形体，**你能改的只有这里**。`index.html`、`app.js`、`style.css` 都是纯源码，改完刷新就生效，没有构建步骤。
- `packages/`：运行时的源码（`kernel`、`planner`、`session`、`cell-host`）。可读、可改；改完由启动器重建。
- `dist/`：`packages/` 的构建产物，一个产物根，随时可删可重建。`runtime.entry` 是 `dist/cell-host/main.js`。
- `node_modules/`：依赖。复制 cell 时随文件夹一起走，断网也能启动。
- `agent.json`：清单（`manifestVersion: 2`）。名字、入口、端口、模型。
- `start.js`：唯一启动手势。检查依赖 → 重建过期产物 → 执行入口。
- `.softlet/`：运行痕迹。`run.json` 记 pid、端口、状态；`run.log` 是 stdout/stderr。
- `data/sessions/`：会话日志；一细胞多会话。

## 工具

在对话里，agent 有四个工具，作用域都是 `app/`：

- `read`：读文件或列目录（`path` 相对 `app/`）。
- `write`：整文件写入；新建文件、大改用它。
- `edit`：局部替换，`oldString` 必须恰好出现一次；小改优先用它。
- `shell`：在 `app/` 里跑命令，默认 30 秒超时。它不是沙箱，不要把 `cd ..` 当边界。

路径守卫会拒绝 `packages/`、`agent.json`、绝对路径和 `..`。

## 怎么跑

```sh
pnpm install     # 只有第一次，或依赖变化时
node start.js    # 默认临时端口；实际地址看 .softlet/run.json
pnpm status      # 会话数与记录数
pnpm replay      # 打印这一会话会发给模型的消息
```

`runtime.port` 缺省时绑定临时端口，把地址写进 `.softlet/run.json`；显式端口被占用
直接报错退出，不静默换端口。同一个 cell 的第二个实例会被拒绝。

`GET /health` 是状态；`POST /api/chat` 是流式对话；`GET /api/history` 是历史；
`/api/sessions` 是会话列表与切换；`/app/` 是预览。

## 密钥

密钥不在这个文件夹里。启动前在环境里提供 `DEEPSEEK_API_KEY`，或把它放在
`<home>/.config/softlet/credentials.env`。不要把密钥写进任何文件。

## 编辑与会话

写 `app/` 就是生效，没有候选、没有试运行、没有自动回滚。写坏了页面就坏了，
错误在浏览器控制台、`.softlet/run.log` 和工具结果里；再改一次或让使用者处理。

会话是记忆，不是软件状态：切换会话不会改变 `app/`。每个会话有完整的历史消息，
模型每轮都会收到；不截断、不摘要。上下文超限会报错，由使用者新建或切换会话。

`packages/` 是可改的源码，没有不可变内核。改坏了就由外部读源码修：启动器足够小，
可以被整个重写。
