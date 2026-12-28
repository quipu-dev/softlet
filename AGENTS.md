# 这个文件夹是一个软件细胞

一个文件夹就是一个软件。`node start.js` 是唯一入口。

## 项目约定

- 用户说「页面」时指 `App.tsx` 的 `.stage` 正文，不是浮层里的第四个 tab；只有说「浮层 / 面板 / tab」时才指 `packages/shell/src/`。
- `.stage` 要能整块替换：里面不放 harness 的自述（名字、版本、使用说明、欢迎屏），那些属于设置页；空着的正文才是可改的正文。
- 页面与浮层、宿主 `src/` 与页面 `ui/` 的依赖方向分别由 `packages/shell/src/boundary.test.ts`、`packages/cell-host/src/boundary.test.ts` 锁定；改前端先读测试和 ADR-MJYW513X。
- 开子 cell 时不要复制父代的 `config.json`，也不要给子代写 `model`；让它跟随本机默认（`<home>/.config/softlet`），否则子代可能被悄悄 pin 到官方端点。
- 子代是 peer：`cell:new` 复制出独立的一份，身份由它自己的 `agent.json` 决定，初始提交是它的基线；修复在外部改源码，或用 `git checkout -- <file>` 回到基线。
- 能力变化与 `catalog/` 同一次提交：增加、删除或修改能力时，同时新增、删除或修改对应条目；格式见 `catalog/README.md`。
- 改完 `packages/` 要用 `apply` 才会进入正在运行的 cell（包括让自己下一步用上新工具）；`pnpm build` / `pnpm test` / `pnpm probe` 只是离线验证，不替换活的服务。
- 改核心会话流程（`runner.ts`、`conversation.ts`、chat 路由）前先读 ADR-X8944PNQ：顺序固定、只增不改、不重启验证（`probe` / `loop:replay` / `test:e2e` / 副 cell），改前提交并备份 `data/`。
- 迁移能力前读 `docs/horizontal-migration.md`。
- 文档层级与入口见 `docs/README.md`。

## 验证

- 改一块先跑 `pnpm test <path>`；全部源码级测试用 `pnpm test`；静态检查用 `pnpm check`；合并前跑 `pnpm verify`。分层与归属见 `tests/README.md`。

## 维护

- 这里只写代码、测试、配置和 git 里读不出的约定；系统提示词、工具目录、`docs/`、`catalog/` 和测试已有的行为规则只留指针，不复述正文。
- 本文件与代码、测试或配置冲突时，以它们为准，并报告过期条目；命令、路径或边界变化时，同一次提交更新本文件。
