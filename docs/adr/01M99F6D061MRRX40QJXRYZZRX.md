# 内核保留供应商的用量桶

- 状态：已接受
- 日期：2026-12-08
- 相关：ADR-5YTW36PZ（收编内核源码）、ADR-PJYGK2H8（主仓库即 cell）

## 背景

内核的 `TokenUsage` 只有 `inputTokens / outputTokens / totalTokens`。DeepSeek 与 AI SDK
其实还报告缓存读、缓存写、未命中输入和输出里的思考子集：`conversation.ts` 拿到后直接丢掉。
结果是壳里那个「输入 X」既不是发出的量，也不是账单：prompt 命中缓存的部分很便宜，却没有
任何字段能把它分离出来。另一个后果是上下文占用无从计算——窗口容量只能声明，占用量却要看
得懂「最后一次请求的 prompt」。

补这些字段必须改内核。而内核是 ADR-5YTW36PZ 收编的上游源码，每多一行，与上游的 diff 就多一行。

## 决定

1. `TokenUsage` 增加四个**可选**字段：`cacheReadTokens`、`cacheWriteTokens`、
   `uncachedInputTokens`、`reasoningTokens`。没人报告就不写，不补 0。
2. `runtime` 聚合、`replay` 折回、`token_usage` 事件 payload、`state.tokenUsage` 都携带它们。
3. planner 从 `totalUsage.inputTokenDetails` / `outputTokenDetails` 取桶，并带上 model id。
4. 失败或中止的步骤，由 planner 按 4 字符/token 估算一条 `metadata.estimated` 的样本；
   kernel 在抛错前把已收到的报告记入账。

## 后果

- 正面：缓存命中率、思考占比、上下文占用都有真实来源；老会话缺桶时显示「未报告」而不是 0。
- 正面：中止/失败不再凭空消失账单，估算值明确标记。
- 负面：内核与上游的 diff 多了约 90 行，ADR-5YTW36PZ 的「diff 仍然可读」复看条件更近一步。
- 负面：估算会高估或低估；只有标记，没有修正机制。

## 备选

- 只在宿主侧加字段：内核事件与会话记录已经定型，跨两层改反而更深。
- 让 composition 记录原始 provider 响应：会话体积暴涨，且把供应商细节带进内核。

## 复看条件

上游恢复发布并改了 `TokenUsage` 的形状，或估算误差在真实回合里误导决策。
