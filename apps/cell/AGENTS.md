# 这个文件夹是一个软件细胞

一个文件夹就是一个软件。你在这个文件夹里工作，不需要主仓库、不需要构建。

## 结构

- `app/`：软件的形体，**你能改的只有这里**。`index.html`、`app.js`、`style.css` 都是纯源码，改完刷新就生效，没有构建步骤。
- `core/`：运行时与固定外壳（对话、预览、健康检查）。改它会让细胞无法启动。
- `core/cli.js`：`status` / `verify` / `replay`。
- `agent.json`：清单。名字、端口、模型，以及出生时记录的 core 哈希。
- `.softlet/`：core 哈希状态。
- `data/sessions/`：会话日志；一细胞多会话。
- `vendor/`：依赖包。

## 工具

在对话里，agent 有四个工具，作用域都是 `app/`：

- `read`：读文件或列目录（`path` 相对 `app/`）。
- `write`：整文件写入；新建文件、大改用它。
- `edit`：局部替换，`oldString` 必须恰好出现一次；小改优先用它。
- `shell`：在 `app/` 里跑命令，默认 30 秒超时。它不是沙箱，不要把 `cd ..` 当边界。

路径守卫会拒绝 `core/`、`agent.json`、`vendor/`、绝对路径和 `..`。

## 怎么跑

```sh
pnpm install   # 只有第一次，或依赖变化时
pnpm start     # 默认 http://127.0.0.1:4319
pnpm status    # core 状态与会话数
pnpm replay    # 打印这一会话会发给模型的消息
```

`GET /health` 是状态；`POST /api/chat` 是流式对话；`GET /api/history` 是历史；
`/api/sessions` 是会话列表与切换；`/app/` 是预览。

## 密钥

密钥不在这个文件夹里。启动前在环境里提供 `DEEPSEEK_API_KEY`，或把它放在
`<home>/.config/softlet/credentials.env`。不要把密钥写进任何文件。

## 编辑与会话

写 `app/` 就是生效，没有候选、没有试运行、没有自动回滚。写坏了页面就坏了，
错误在浏览器控制台、服务端日志和工具结果里；再改一次或让使用者处理。

会话是记忆，不是软件状态：切换会话不会改变 `app/`。每个会话有完整的历史消息，
模型每轮都会收到；不截断、不摘要。上下文超限会报错，由使用者新建或切换会话。

core 哈希只用于识别“这是不是出生时的内核”，不阻止运行；不一致时 `/health` 会报
`core: "mismatch"`。
