# D2 spike: 生长面格式（AMIS vs 槽位 JSON）

- 日期：2026-12-07
- 目的：回答 D2——M1 的生长面用 AMIS JSON 还是自研组件槽位 JSON
- 判据：模型一次生成的可解析率、通过机械校验的比例、产物体积、修一次要改多少
- 样本：每个 arm 10 次单发采样（同一模型、同一任务、无自检、无工具）
- 任务：合并蓝图用例 1 与 2 的更难版本（表单 + 列表 + 7 日图表 + 总数卡）

## 用户输入

「我想每天做 100 个俯卧撑，帮我记组数和时间。」

## 数据约定

- 表 `pushups`：`reps`(number)、`at`(datetime)、`note`(string)
- 写入 `POST /api/instances/{id}/data/pushups`
- 查询 `GET /api/instances/{id}/data/pushups?page=1&perPage=20`

## 两个 arm

- `amis`：百度 AMIS 6.x 页面 JSON，组件白名单 + 简化 chart config
- `slot`：本仓槽位 JSON v1，四个 block（form / table / chart / stat），JSON Schema 校验

## 产物

- `samples/<arm>/<NN>.json`：原始采样（未修改）
- `samples/repair/<NN>.json`：失败样本的一次修复结果
- `validate.ts`：机械校验器；`stats.json` 与 `RESULT.md` 由它生成
