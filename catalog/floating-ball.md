---
description: 浮球在面板关闭时显示 agent 的工作与完成状态
---

# 浮球

入口：`packages/cell-host/ui/shell/FloatingBall.tsx`、`activity.ts`；状态由 `CellShell.tsx` 从回合状态推导。

- 回合运行中（`streaming` 或宿主 `running`）：浮球外圈转动、图标呼吸，面板关着也能看见。
- 回合在「对话」页可见时结束：不留标记；在别处或面板关闭时结束：右下角留一个绿点。
- 绿点一直留到用户打开「对话」页；之后新的回合重新从工作动效开始。
- 宿主的健康状态（重启、离线、界面过期）仍用右上角的状态点，两者互不遮挡。
- `prefers-reduced-motion` 下保留颜色与绿点，停掉转动和呼吸。

## 打开的第一次点击

浮球在 `pointerup` 上打开面板（`useDock`），触摸浏览器随后还会补发一届 `mousedown` / `click`，落到手指下面新出现的元素上——常见是面板的 × 或「取消」，于是面板刚开就关，按钮还会闪一下焦点环。

`Overlay.tsx` 的判定不是靠时间差而是靠事件顺序：面板打开时布防（`freshUntil`，1.5 秒兜底），**打开之后**才开始的 `pointerdown`（面板内真实按压）会解除布防；否则到达的 `mousedown` / `click` 一律 `preventDefault + stopPropagation`，并在那次 `click` 上解除。所以同一个「刚在面板里点过一下、马上重开」的序列也不会误判成真实点击。

验证：手机端用 touch 把球拖到 × 的位置再点一次，面板应保持打开且 × 不获得焦点；紧接着的第二次点击要能正常关掉。

视觉上的「闪一下蓝」是两个默认行为，跟上面的拦截无关：触摸点击的高亮（`-webkit-tap-highlight-color`，在 `.cell-layer` 上设为透明）与 tap 之后残留的 `:hover`（`.cell-close` 的 hover 样式包在 `@media (hover: hover)` 里）。改样式时别把这两条去掉。

迁移注意：动效是 `::before` 与 `data-working`，绿点是真实节点；只搬 CSS 不搬 `CellShell` 的状态推导，浮球不会亮。
