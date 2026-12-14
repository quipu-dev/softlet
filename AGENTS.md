# 这个文件夹是一个软件细胞

一个文件夹就是一个软件。`node start.js` 是唯一入口。

## 目录

- `packages/`：唯一源码根。
  - `kernel/`：agent 运行时（planner 接口、工具注册、策略、事件）。
  - `planner/`：DeepSeek 规划、conversation 投影、reasoning 回放。
  - `session/`：追加式 JSONL 会话记录。
  - `cell-host/`：HTTP 宿主（`src/`）与页面（`ui/`）。页面拥有传输（`api.ts`）、文档主题（`theme.ts`）、调色板（`tokens.css`）与 `.stage` 正文。
  - `shell/`：浮层外壳——浮球、面板、四个 tab、设置、用量，以及浮层里的对话、过程行、任务与会话。只依赖 React 和自身；样式只消费页面的 token，不定义调色板（ADR-MJYW513X）。
- `dist/`：产物根，一个包一个目录；`dist/cell-host/shell/` 是外壳。
- `data/`：记忆。会话 JSONL 与 `attachments/`（图片附件），明文，可以清空；进 `.gitignore`。
- `agent.json`：清单（`manifestVersion: 2`），入口 `dist/cell-host/main.js`。
- `config.json`：本地配置（端口、可选的完整模型 pin），gitignored；`agent.json` 只放身份与入口契约。
- `start.js`：依赖检查 → 重建过期产物 → 执行入口。
- `.softlet/`：`run.json`（pid、端口、状态）与 `run.log`（启动器与入口的 stdout/stderr）。可删。
- `docs/`：`cell-v2.md` 是契约，`adr/` 是决策记录。
- `catalog/`：这个 cell 的能力地图。一个能力一个 Markdown 文件，front matter 的 `description` 是路由行，正文按需读；与代码同一次提交更新，不同分支各自维护。
- `tools/`：`cell:new`、`cell:check`、`cell:detach`、`smoke`、`walkthrough`、`probe`。
- `tests/`：端到端测试。

## 命令

```sh
pnpm install             # 第一次，或依赖变化时
node start.js            # 重建 dist/ 并启动；端口取自 config.json（缺省时随机后写回）
node start.js --build-only  # 只构建（pnpm build 就是它；cell 在跑时也能用）
pnpm dev                 # 同一条宿主，从源码跑（tsx），不构建
pnpm dev:shell           # Vite 开发服务器，代理 /api 到 4319
pnpm test                # 单元测试；构建坏了也跑得动
pnpm typecheck:source    # 按源码解析 @softlet/*（不读 dist），抓跨包类型漂移
pnpm probe               # 临时实例 + 假模型，验证一轮对话与计量，不花钱
pnpm test:e2e            # 复制 → 干净构建 → 启动
pnpm verify              # build + typecheck + 源码 typecheck + 测试 + e2e + smoke + probe
```

## 造一个 cell

```sh
pnpm cell:new <dir> --name <name>        # 复制 git 视图（已跟踪 + 未跟踪未忽略），不带依赖
pnpm cell:new <dir> --name <name> --drop tools,tests
pnpm cell:new <dir> --name <name> --include .env.example  # 被忽略但确实要带走
pnpm cell:new <dir> --name <name> --no-git
pnpm cell:check <dir> [--live]           # 契约 + 启动 + 可选真模型
pnpm cell:detach <dir>                   # 复制到别处、遮住仓库、证明能活
```

`cell:new` 只做结构检查；`pnpm install`、首次构建和启动由使用者在子代里执行（缺依赖时 `node start.js` 会报错）。

## 房子规矩

- 界面分两层。用户说「页面」默认指 `App.tsx` 的 `.stage` 正文，不是浮层里的第四个 tab；只有用户说「浮层 / 面板 / tab」时才去 `packages/shell/src/`。
- 前端依赖单向：`cell-host/ui` 可以 import `@softlet/shell`，反过来不行。主题归页面（`data-theme` + `theme.ts`），shell 只渲染控件；调色板只在 `ui/tokens.css` 定义，shell 的样式只消费变量。边界由 `packages/shell/src/boundary.test.ts` 与 `packages/cell-host/src/boundary.test.ts` 锁住：前者管 shell 不反向依赖页面，后者管宿主侧（`src/`，Node）与页面侧（`ui/`，浏览器）互不越界，浏览器依赖也不再挂在宿主清单上。
- `App.tsx` 的 `.stage` 要能随时被整个换掉：里面不放 harness 的自述（名字、版本、使用说明、欢迎屏），那些属于设置页；空着的正文才是可改的正文。
- 端口在 `config.json`（gitignored），`agent.json` 只放身份与入口契约；保存设置不会脏工作树。
- 模型默认值在文件夹外：`<home>/.config/softlet/models.json`（服务与模型目录）与 `settings.json`（默认 provider/model/thinkingLevel）。cell 的 `config.json` 只放**完整** pin；没有 `model` 就跟随本机默认，半截的 pin 视为错误。
- 机器级约定在 `<home>/.config/softlet/AGENTS.md`：它和 cell 自己的 `AGENTS.md` 一起进 `project_instructions` 上下文块（机器级在前），改动随下一次请求生效，不用重载提示词。系统提示词只放元规则。
- 写进去就是当前状态：改 `packages/` 直接生效，写错了再改。
- 改完 `packages/` 用 `apply` 生效（对话里让 agent 调，或 `POST /api/apply`）；它重建产物并把构建日志返回。页面不自动刷新，只在界面里提示「界面已更新」，由使用者点刷新。
- 后台任务归宿主：`job` 跨回合存在，`shell` 默认在前台等 60 秒、超过就转后台并返回 `jobId`；浮层的「任务」tab 看输出/停止，重启会结束它们；模型要结果用 `job wait`，不要 `sleep` 轮询。
- 回合是持久的：`turn/start` / `turn/end` 写在会话记录里。`POST /api/restart` 之后，被上一代进程打断的回合会被补一条 `turn/interrupt` 并**自动续跑**（崩溃/普通重启每回合最多 2 次）；带 `resume: "force"` 的重启按强制续跑计数（每回合最多 8 次，不占崩溃预算），模型可以用 `restart` 工具走这条路。`POST /api/stop` 是**暂停**，不自动续跑，页面给「继续」，也可以 `POST /api/sessions/resume`。
- 改核心会话流程（`runner.ts`、`conversation.ts`、chat 路由）之前先读 ADR-X8944PNQ：顺序固定、只增不改、不重启验证（`probe` / `loop:replay` / `test:e2e` / 副 cell），改前提交并备份 `data/`。
- 改了服务端路由或入口还要重启：模型用 `restart` 工具，或 `POST /api/restart`，或设置 tab 的「重启并重建」——启动器重建产物并自己起下一代；默认续跑当前回合，页面连回来后提示刷新，由使用者点。
- 没有文件监听：什么时候生效由 agent 决定，不是文件一动就重载。
- 回合归宿主：页面关掉不会中止正在跑的回合，重开后靠轮询续看；停止是 `POST /api/stop`。每个 session 最多一个回合，不同 session 可以同时跑；重启/崩溃后所有未完成回合都自动续跑，用户停掉的除外。
- 改 `dist/` 会在下次启动时被源码重建覆盖。
- 密钥只在文件夹外：环境变量，或 `<home>/.config/softlet/credentials.env`。profile 用 `apiKeyEnv` 指名变量；指名后取不到就是缺失，**不回落**到 `DEEPSEEK_API_KEY`。
- 开子 cell 时不要复制父代的 `config.json`，也不要给子代写 `model`；让它跟随本机默认（见 `machines/`），否则子代可能被悄悄 pin 到官方端点。
- 子代是 peer：`cell:new` 复制出独立的一份，身份由它自己的 `agent.json` 决定，初始提交是它的基线。修复在外部完成——读源码改好，或 `git checkout -- <file>` 回到基线。
- 能力变化与 `catalog/` 同一次提交：加、删、改一个能力，就加、删、改对应文件；不建索引、不做 lint、不写跨分支指针。
- 迁移能力前读 `docs/horizontal-migration.md`。
