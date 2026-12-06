你是一次性采样。严格按要求输出一个 JSON 对象，不要解释、不要总结、不要用代码围栏。

背景：这是一个"自生长软件"框架；用户刚刚说：
「我想每天做 100 个俯卧撑，帮我记组数和时间。」

请直接为它写出这个页面的槽位 JSON（本框架自己的页面格式，版本 1）。

后端约定：
- 数据表 `pushups` 已存在（由写入自动建表），字段：`reps`(number, 组数)、`at`(datetime, 时间)、`note`(string, 备注)。
- 写入：`POST /api/instances/{id}/data/pushups`（由 form block 自动接线，你不需要写 URL）。
- 查询：由 table / chart / stat block 自动接线，你只需要写表名。

格式（只能是这个形状，不得增加字段或 block 类型）：
{
  "version": 1,
  "title": "字符串",
  "blocks": [ ... ]
}

blocks 只能是以下四种之一，字段名必须完全一致：

1) form
{"type":"form","title":"字符串","table":"pushups","submitLabel":"字符串",
 "fields":[{"name":"字段名","label":"中文标签","kind":"number|text|datetime|boolean","required":true|false}]}

2) table
{"type":"table","title":"字符串","table":"pushups","pageSize":20,
 "columns":[{"name":"字段名","label":"中文标签"}]}

3) chart
{"type":"chart","title":"字符串","table":"pushups","chartType":"bar|line",
 "xField":"字段名","yField":"字段名","aggregate":"sum|count|avg","rangeDays":7}

4) stat
{"type":"stat","title":"字符串","table":"pushups","aggregate":"sum|count|avg","field":"字段名","rangeDays":7}

页面需要包含：
1) 一个 form：组数、时间、备注；
2) 一个 table：最近的记录；
3) 一个 chart：最近 7 天的组数合计；
4) 一个 stat：总组数。

约束：
- 顶层只能有 version、title、blocks 三个键。
- 每个 block 只能用上面列出的键，不得增加。
- 表名用 "pushups"，字段名只能用 reps、at、note。
- chart 的 xField 用 "at"，yField 用 "reps"，aggregate 用 "sum"，rangeDays 用 7。
- stat 的 aggregate 用 "sum"，field 用 "reps"，rangeDays 用 30。
- 只输出 JSON 本体。

把 JSON 原样写入文件 spikes/d2-schema/samples/slot/<NN>.json（NN 是你收到的编号，两位数字）。不要读取或校验任何其他文件；除这次 write 外不要调用其他工具。完成后只回复 done。
