---
description: 过程块（回合 / 思考 / 工具）展开时表头吸顶，点击折叠后视图仍停在那个块上
---

# 过程块

入口：`packages/cell-host/ui/styles.css` 的 `.turn-process`、`.turn-head`、`.row-head` 规则；折叠补偿在 `packages/cell-host/ui/hooks/useCollapseAnchor.ts`，滚动数学在 `scroll.ts` 的 `collapseScrollTarget`。

- 表头只在块展开（`data-open`）时吸顶：`top: 0`，不透明 `var(--card)` 底色遮住从下面滚过的正文。行头 `z-index` 高于回合头，滚进块体时由最内层的关闭器接管。
- `.turn-process` 用 `overflow: clip`。`hidden` 会让它成为表头的滚动容器，sticky 就永远钉不到对话的滚动口。
- `.messages` 不留上内边距，首个子元素用 `margin-top` 补；否则吸顶表头上方会露出 14px 正在滚动的正文。
- 用户点击收起时，等块体卸载、滚动范围缩小后，按表头在滚动容器里的自然偏移重设 `scrollTop`。不能按折叠前后的 rect 差：表头吸顶时 rect 不变，差值恒为 0。
- 块在列表末尾、下方内容不足一屏时夹到最大滚动位置（接受贴底）。回合结束时的自动收起不补偿，跟随尾部的行为不变。

验证：`pnpm test -- scroll sticky`。
