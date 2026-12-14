# 外壳独立成包，主题归页面

- 状态：已接受
- 日期：2026-12-12
- 相关：ADR-Z7YN2088（两层浮层）、ADR-1EWENJWR（可拖动浮球 + 设置 tab）、ADR-W4XZB8G5（四段浮球）、ADR-VJ8HREXK（源码与产物）、ADR-WHQ1V4C9（接口契约是事实）

## 背景

外壳的目录边界和它的定义不一致。`ui/shell/` 只有浮球、面板骨架、设置与用量；浮层里的对话、
过程行、任务与会话列表在 `ui/components/`，它们的样式在 `ui/styles.css`。结果是：

- 改 `.stage` 正文要读一份混着 shell 面板样式的 649 行样式表；
- 外壳的 17 个设计 token 由页面的 `:root` 定义，`shell.css` 一个都不定义却引用 75 次；
- 文档主题有两个写者（入口首屏前与 `CellShell` 的 layout effect），状态在浮层组件里；
- 外壳直接 import 页面的传输（`attachImage`、`getJobOutput`）与视图类型。

“外壳只是浮层”这句话在运行时成立（`App → CellShell` 单向），在源码层不成立。只把目录搬成
一个包，会把错误边界一起搬过去。

## 决定

1. **`packages/shell` 是源码包**，拥有浮层外壳与它的全部内容：浮球、面板、四个 tab、设置、
   用量条、对话、过程行、任务、会话，以及它们的纯视图逻辑（`geometry`、`activity`、`ball`、
   `usage`、`transcript`、`scroll`、`clipboard`、`sessions`、`jobs`、`host-status`、`stale`）
   和 `shell.css`。公开入口是 `CellShell` 与视图类型。
2. **页面拥有其余一切**：`packages/cell-host/ui` 的 `App.tsx`（`.stage` 正文与接线）、
   `main.tsx`（入口）、`api.ts`（传输）、`theme.ts`（文档主题状态）、`tokens.css`（调色板）、
   `stage.css`（页面框架）。依赖单向 `page → shell`，反向由测试禁止。
3. **主题归页面**。`<html data-theme>` 在首屏前由入口应用；`App` 持有状态，通过 `theme` /
   `onTheme` 传下去，设置 tab 只渲染 segmented 控件。调色板只在 `tokens.css` 定义（明暗两套），
   shell 的样式只消费变量，不定义 `:root` 调色板。
4. **浏览器产物仍然只有一个**：`dist/cell-host/shell`，由 `cell-host` 的 Vite 从 shell 源码打。
   shell 没有独立 build，Vite 用 `resolve.alias`、TypeScript 用 `paths` 指向 `packages/shell/src`。
   不引入共享 protocol 包（ADR-WHQ1V4C9）。
5. **边界由测试锁住**（`packages/shell/src/boundary.test.ts`）：shell 不 import 页面；shell 的
   `var(--*)` 都在 `tokens.css` 里；shell 不定义调色板。

## 后果

- 正面：改 UI 只碰 `.stage` 与 `stage.css`，只认 token 名；外壳可以整体替换或复用到另一个页面宿主。
- 正面：主题状态只有一个持有者（`App`），首屏预应用也走同一个 `theme.ts`；设置 tab 仍是唯一入口。
- 正面：`pnpm -r typecheck` 分别检查两个包，跨包漂移在 CI 前就暴露。
- 负面：shell 是源码包，不能单独发布；改动它的 props 会同时落在两个包里。
- 负面：Vite alias 与 tsconfig `paths` 是两份解析配置，需要一起改。
- 负面：`dist/shell` 只有 `package.json` 桩，没有可被 Node 加载的入口；这是“单产物”的直接代价。

## 备选

- **shell 拥有主题与调色板**：组件就得改文档，页面重新配色必须动 shell 包；与“外壳只是浮层”冲突。
- **shell 独立出 bundle、页面按 ESM 加载**：要处理 React 单例、CSS 顺序与版本握手，还多一个产物；
  ADR-0CSB5834 / ADR-WHQ1V4C9 都反对第三个产物。
- **只切 CSS 不建包**：能达成“改 UI 不碰 shell”，但外壳无法被另一个页面宿主复用，`cell-host`
  继续同时承载服务器、页面与外壳。

## 复看条件

出现第二个页面宿主、需要独立发布外壳，或 Node 侧必须加载外壳的视图逻辑时，再讨论独立产物与
`dist/shell` 的真实入口。
