# 文档层级

本文件是这些文档的入口，不是新的规范层：它只说明各类文档回答什么、发生冲突时以谁为准、从哪里开始读。

## 文档地图

| 文档 | 回答的问题 | 定位 |
|---|---|---|
| [`whitepaper.md`](whitepaper.md) | 为什么是这种形态、哪些边界不可让渡 | 最高约束；只规定性质，不规定实现 |
| [`cell.md`](cell.md) | 本参考实现现在怎么跑 | 当前参考实现的运行契约 |
| [`roadmap.md`](roadmap.md) | 推进顺序、防冒进、范围偏好 | 非性质、非契约；具体实现可以取舍 |
| [`adr/README.md`](adr/README.md) 与 `adr/` 下的记录 | 某次决定为什么、代价、备选 | 决策记录；命名、状态、引用与检查规则见该 README |
| [`hot-reload.md`](hot-reload.md)、[`horizontal-migration.md`](horizontal-migration.md) | 具体机制与迁移流程 | 主题指南 |
| [`archive/`](archive/) | 旧理解、被否定的方向 | 历史背景，不作当前依据 |

## 权威关系

- 判断“是不是 softlet”以白皮书为准。
- 判断“这个参考实现现在怎么跑”以代码、配置与测试为准；`cell.md` 是当前参考实现的运行契约说明，和源码冲突时以源码为准并更新文档。
- ADR 记录过去的决定与代价，不覆盖当前契约；被取代的状态以 ADR 状态为准。
- `roadmap.md` 与 `archive/` 不构成约束。
- 白皮书不引用其他文档；其它文档可以引用白皮书。引用方向从具体到一般，本文件负责从入口向下指路。

## 入口

- 第一次读：先看白皮书，再看 `cell.md`。
- 要改实现：先看 `cell.md` 和 [`AGENTS.md`](../AGENTS.md)；涉及已有决定时查 [`adr/README.md`](adr/README.md)。
- 要判断某个功能是否当前能力：读源码、[`catalog/README.md`](../catalog/README.md) 与测试，不要从 `roadmap.md` 或 ADR 推断当前行为。
