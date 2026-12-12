---
description: 浮球用四段全弧显示工作、未读、任务与宿主状态
---

# 浮球

入口：`packages/cell-host/ui/shell/FloatingBall.tsx`、`ball.ts`、`activity.ts`；状态由 `CellShell.tsx` 从回合、上下文和宿主状态推导。

- 固定 48px 的扁平面：外圈就是球的边界，没有阴影、渐变、图标和角标。
- 外圈分成四个固定 90° 扇区：左上工作、右上宿主、右下未读、左下任务；未点亮的扇区显示空态色，四段各占 25%，不互相覆盖。
- 工作与任务共用 2.2s 呼吸节奏；宿主重启中以 1.4s 脉冲；未读和空态静止。
- 后台任务只表达有无，不显示数量。
- 正常时球心显示最新请求的上下文占比；模型未声明窗口时退回该请求的 token 数，首条用量前显示 `—`。
- 宿主异常时球心换成图标：重启中电源、断线断链、界面过期刷新；可见区域不使用中文状态文字。
- `prefers-reduced-motion` 下保留颜色与图标，停掉呼吸和脉冲；`aria-label` 汇总工作、未读、任务、上下文与宿主状态。

## 打开的第一次点击

浮球在 `pointerup` 上打开面板（`useDock`），触摸浏览器随后还会补发一届 `mousedown` / `click`，落到手指下面新出现的元素上——常见是面板的 × 或「取消」，于是面板刚开就关，按钮还会闪一下焦点环。

`Overlay.tsx` 的判定不是靠时间差而是靠事件顺序：面板打开时布防（`freshUntil`，1.5 秒兜底），**打开之后**才开始的 `pointerdown`（面板内真实按压）会解除布防；否则到达的 `mousedown` / `click` 一律 `preventDefault + stopPropagation`，并在那次 `click` 上解除。所以同一个「刚在面板里点过一下、马上重开」的序列也不会误判成真实点击。

验证：手机端用 touch 把球拖到 × 的位置再点一次，面板应保持打开且 × 不获得焦点；紧接着的第二次点击要能正常关掉。

视觉上的「闪一下蓝」是两个默认行为，跟上面的拦截无关：触摸点击的高亮（`-webkit-tap-highlight-color`，在 `.cell-layer` 上设为透明）与 tap 之后残留的 `:hover`（`.cell-ball` 的 hover 背景包在 `@media (hover: hover)` 里）。改样式时别把这两条去掉。

验证：`pnpm test -- ball`；手机端按上面的触摸序列检查一次。

迁移注意：外圈是 SVG 四段扇区，球心图标由 `HostStatus` 决定，上下文读数来自 `contextReadout`；只搬 CSS 不搬 `CellShell` 的状态推导，球会空着。
