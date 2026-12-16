# Softlet

自生长的软件：一个文件夹就是一个软件，它通过对话在运行时生长。

## 一个 cell

一个 cell 就是一个文件夹。`node start.js` 就是全部接口。

```sh
pnpm install
node start.js            # 重建 dist/，在 config.json 的端口（首次启动绑定的临时端口）提供服务
pnpm dev                 # 等同 node start.js
```

目录布局、清单、构建与运行契约：[docs/cell.md](docs/cell.md)。
`packages/` 存放全部源码（agent 内核、planner、会话记录、cell 宿主与 shell 包）；`dist/` 是产物根；`data/` 是记忆。没有 `app/` 目录，也没有实例管理器——文件夹就是软件。

## 你能做什么

- **对话**：可拖动的浮球打开对话记录。回复逐 token 流式输出；工具调用与推理是折叠卡片。点「停止」会中止当前回合；回合运行中，「插话」把一条消息送进正在运行的回合。点击浮层外部不会关闭它；`×` 才会。
- **会话**：每个 cell 可以有多个会话，可切换、重命名和删除。会话是记忆，不是软件状态——切换不会改变源码。
- **设置**：设置 tab 从本机模型目录选择 provider/model，并编辑 profile（思考强度、base URL、温度、最大输出 token）。字段按它们写入的文件分组：本 cell（`config.json`，含写成本机默认的 `settings.json` 一行）、这个浏览器（外观）、这个进程（宿主）。默认值在文件夹之外：`~/.config/softlet/models.json` + `settings.json`；`config.json` 只放完整的 pin。密钥留在文件夹之外。
- **编辑**：agent 工具作用于整个 cell。写入立即生效；没有候选、没有审批、没有回滚。`apply` 重建产物，页面就地更新（默认提示「更新」，可在设置页改为自动）——何时让变更可见由 agent 决定，而不是文件监听器。

## 能力

`catalog/` 是这个 cell 的能力地图：一个能力一个 Markdown 文件，带一行 `description`，正文按需阅读。它随 cell 一起走，因为它是被跟踪的；不同分支携带不同的 catalog。没有中心索引，也没有工具——`ls catalog/` 和 `grep '^description:'` 就是清单。

## 造另一个 cell

```sh
pnpm cell:new <dir> --name first          # 复制这个 cell 的 git 视图；在那边安装依赖
# 子代没有模型 pin，因此跟随本机的 ~/.config/softlet 默认值
pnpm cell:check <dir> [--live]            # 契约 + 启动（+ 真实模型回合）
pnpm cell:detach <dir>                    # 复制到别处、遮住本仓库、证明它能活
```

副本会丢弃版本控制内部文件、`dist/`、`data/`、`.softlet/` 和 `node_modules/`，铸一个新 id、取一个新名字和一个临时端口，并初始化一个全新的 git 仓库，其初始提交是外部修复的基线。副本就是 `git clone` 会交出来的东西：在它里面运行 `pnpm install`，然后 `node start.js` 做首次构建。不记录任何谱系。`cell:check` 是完整的验收。

## 验证

测试分层与命令分工见 [`tests/README.md`](tests/README.md)。

```sh
pnpm check        # 类型检查 + 源码类型检查 + ADR 检查
pnpm test         # 源码级测试；不依赖构建
pnpm test <path>  # 只跑匹配的测试文件或目录
pnpm test:e2e     # 复制 → 干净构建 → 启动（需要可用的工具链）
pnpm probe        # 临时实例 + 假模型，验证对话与计量
pnpm smoke        # HTTP 冒烟
pnpm walkthrough  # CDP 浏览器走查（需要运行中的 cell 和无头 Chrome）
pnpm verify       # 构建 + check + test + e2e + smoke + probe
```

## 仓库规则

- `packages/kernel` 是 `@agentic-kernel/core` 0.9.0 的 fork；上游是来源，不是被跟踪的基线。见 `packages/kernel/PROVENANCE.md` 和 ADR-JJKD3XG0。
- `dist/`、`data/`、`.softlet/` 和 `node_modules/` 被忽略；任何凭据都不进入 git。
- 决策记录在 `docs/adr/`。
