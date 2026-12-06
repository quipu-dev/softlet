你是一次性采样。严格按要求输出一个 JSON 对象，不要解释、不要总结、不要用代码围栏。

背景：这是一个"自生长软件"框架；用户刚刚说：
「我想每天做 100 个俯卧撑，帮我记组数和时间。」

请直接为它写出这个页面的 AMIS 配置（百度 AMIS 6.x 的 JSON schema）。

后端约定：
- 数据表 `pushups` 已存在（由写入自动建表），字段：`reps`(number, 组数)、`at`(datetime, 时间)、`note`(string, 备注)。
- 写入：`POST /api/instances/{id}/data/pushups`，body 是字段 JSON。`{id}` 是实例 id，保持字面量 `{id}`，不要替换。
- 查询：`GET /api/instances/{id}/data/pushups?page=1&perPage=20`，返回 `{ "status": 0, "data": { "items": [...], "total": N } }`。

页面需要包含：
1) 一个表单：组数、时间、备注，提交到写入接口；
2) 一个列表：显示最近的记录（组数、时间、备注）；
3) 一个图表：最近 7 天的组数合计；
4) 一个统计卡片：总组数。

格式约束：
- 根节点 {"type":"page","title":"...","body":[...]}。
- 组件白名单（不得发明其他类型）：page, form, input-number, input-text, input-datetime, textarea, button, action, table, crud, chart, cards, card, wrapper, tpl, divider。
- 每个输入组件必须有 name 与 label；数字用 input-number，时间用 input-datetime。
- 表单提交按钮：{"type":"button","label":"保存","actionType":"submit","level":"primary"}。
- 列表用 crud 或 table，数据源写成 "get:/api/instances/{id}/data/pushups?page=1&perPage=20"。
- chart 用 "api": "get:/api/instances/{id}/data/pushups?page=1&perPage=20"，并用简化的 config（xAxis/yAxis），不要写完整 ECharts option。
- 禁止 script、onEvent 里的自定义 JS 字符串、source 里的 JS 表达式。
- 只输出 JSON 本体。

把 JSON 原样写入文件 spikes/d2-schema/samples/amis/<NN>.json（NN 是你收到的编号，两位数字）。不要读取或校验任何其他文件；除这次 write 外不要调用其他工具。完成后只回复 done。
