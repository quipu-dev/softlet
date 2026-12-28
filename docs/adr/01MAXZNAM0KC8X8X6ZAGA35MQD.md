# 一个构建认识一组会话 format，每个 format 有固定词表

- 状态：已接受
- 日期：2026-12-28
- 相关：ADR-TVK120VX（会话格式用 ULID 身份）、ADR-X8944PNQ（改核心会话流程的规矩）、ADR-0SC8AC9P（追加式 JSONL）、ADR-19E5PJEA（回合是持久实体）、ADR-DNN72HSH（无事务与恢复）
- 取代：ADR-TVK120VX 第 7、8 条；ADR-19E5PJEA 第 2 条前半句；ADR-X8944PNQ 第 2 条

## 背景

session header 的 `format` 曾经是一个构建唯一的常量：`openSession` 只接受与它相等的 id，`createSession` 只写它。这条规则默认"改词表 = 换 id = 旧会话读不了"。

热替换打破了这个默认。`apply` 之后，新代从共享状态继承上一代创建的 `SessionFile` 对象，`createHost` 不校验它们的 format，`append` 也不校验记录类型是否属于该会话 header 的 format。于是自改 format 再 `apply` 后，当前会话在内存里继续服务，新代码却可能把新词表的记录追加进旧 header 的日志——磁盘上是"旧 format header + 新词表记录"的混合日志，直到重启或重新打开才暴露为不可读。这比"当前会话立刻不可读"更隐蔽：数据已经写坏，而且没有任何一步报错。

## 决定

1. **已知 format 表在代码里**：`packages/session/src/index.ts` 的 `SESSION_FORMATS` 是"format id → 该 format 允许的记录类型集合"的唯一来源。每个 format 独立声明自己的词表，不做"新 format 自动继承旧 format"的版本继承；词表不进外部 JSON、数据库或注册表。比较只做相等/成员判断，不比较新旧；format id 仍是 ULID。
2. **当前不切换 format**：这次移植只引入机制，没有记录类型或词表变化，因此不铸新 format。`SESSION_FORMAT` 保持 `01M9G0FKZQBHMSQ8QB0W9TFJ1C`，`SESSION_FORMATS` 目前只认识它；`PREVIOUS_SESSION_FORMAT` 不引入。以后新增或改变记录类型时，用 `mintSessionFormat()` 铸新 id、声明它的独立词表并作为新的当前写 format，旧 format 留在已知集合里继续读写的规则不变。
3. **打开、创建、列表**：`openSession` 接受已知集合内的任何 format，集合外仍抛 `SessionFormatMismatch`；`inspectSession` / `listSessions` 对未知 format 仍返回 `unreadable-format`（可见、不打开、不修改）。`createSession` 只写 `SESSION_FORMAT`。打开已知旧 format 的会话不重写 header、不转换、不迁移。
4. **写入校验在唯一出口**：记录类型必须属于该会话 header 的 format 词表；不属于就抛 `SessionVocabularyError`，不写这一行。写入出口有两个，都在 `packages/session/src/index.ts`，都在调用方的代码里按 `header.format` 与 `records()` 判断、再交给 `session.append()`（`SessionFile.append()` 自己也做同样的校验）：`appendRecord()` 给可能落到任何已知会话的路径（回合、宿主、恢复），`appendCurrentRecord()` 给只属于当前写 format 的记录——它拒绝任何旧 format 会话。校验放在调用方而不是只放在实例方法里，是因为热替换继承的 `SessionFile` 保留创建它的那一代的类（`docs/hot-reload.md`），实例上不一定有这一代加的方法；新代码对 live 对象的读取同样只走 `LiveSession` 的成员（`id` / `header` / `records()` / `refresh()` / `title()` / `append()`）。共享状态与宿主辅助函数按 `LiveSession` 类型声明，对继承对象调用新方法在编译期就失败。所有写入点（runner、inbox、blocks、prompt-snapshot、title、host）都走这两个出口，词表测试禁止 cell-host 里出现直接的 `.append(`。日志里已经存在词表外类型的会话仍可读、可导出，但拒绝任何追加（列表状态 `invalid-records`，带 `unknownTypes`），也拒绝自动续跑与手动续跑；`/api/chat`、`/api/steer`、`/api/sessions/resume`、`/api/sessions/rename` 对它返回 409。
5. **apply 预检**：新代在换代码之前（`verify()`）校验所有 live 会话——`shared.sessions`、`shared.session` 与 `shared.turns` 中的活跃会话——的 header format 都在本构建的已知集合内。有不支持的 format 就拒绝换代码，旧代继续服务，错误列出 session id 与 format。当前只有 F0，预检通过；未来切 format 时，旧 format 的 live 会话必须仍在新的已知集合里才能换代码。
6. **启动与恢复不绕过校验**：未知 format 的会话在列表里可见、不打开、不修改；已知旧 format 的会话可读、可恢复；词表外类型的会话在恢复扫描里被跳过并报告，不追加工具结果、不闭合回合、不自动续跑。
7. **无自动迁移**：旧会话的 header 永不因本机制被重写；当前会话保持它自己的 format（目前是 F0）是预期结果。以后新增记录类型（或改变已有类型的含义/字段形状）必须铸新 format；旧 format 的会话只能用它自己的词表，需要新类型的操作由未来的 handoff / 新会话完成。
8. **测试与词表同步**：`packages/session/src/vocabulary.test.ts` 扫描源码里的写入点与投影读取的类型：当前写 format 必须允许所有写入类型；走 `appendRecord()` 的（可能落到任何已知会话的）类型必须被每个已知 format 允许；走 `appendCurrentRecord()` 的类型只需在当前写 format 里；投影读取的类型必须存在于某个已知 format。已记录的 format 词表在测试里冻结——给旧 format 加类型要改这条冻结，不是让别的测试通过的手段。漏写一个类型会让测试失败，而不是等真实会话撞上 `SessionVocabularyError`。

## 后果

- 正面：自改 format 并 `apply` 不再孤立当前会话——新代码认识旧 format，用旧词表继续写同一个 header。
- 正面：混合日志在写入前就被挡住，不再出现"旧 header + 新词表"的静默损坏；已经混入的日志可见、只读、不继续变坏。
- 正面：format 的身份与词表绑定在一处，"新增记录类型就换 format"成为可接受的规则：旧读取器遇到新 format 直接拒绝，新代码同时认识两者。
- 负面：每个仍在写入的 format 都要维护一份词表；旧 format 不能因为"不再创建新会话"就删掉词表，只要它还能被打开并被写入。
- 负面：`apply` 预检让"删掉一个旧 format"变成一次需要确认没有 live 会话在用它的操作；删早了会拒绝换代码，而不是等到下一次请求。
- 负面：词表外的类型不会自动修复；日志一旦混入，只能外部处理或作为只读保留。
- 负面：旧代创建的 live `SessionFile` 的 `append` 仍是旧代码；写入校验靠调用方的 `appendRecord()`，旧代自己的回合在交接前仍用它那一代的写路径（旧代写的类型被词表测试覆盖）。
- 负面：新增一个只进新 format 的记录类型时，写入点必须用 `appendCurrentRecord()`（或由新 format 会话自己保证），并在新 format 的词表里声明；用错出口会被运行时拒绝，用错词表会被词表测试拒绝。

## 备选

- **单 format + 打开时懒校验**：就是原来的做法，正是它让 `apply` 后的混合写入无声发生。
- **新 format 继承旧 format 词表**：省一份列表，但"新 format 允许什么"变成隐式的版本累加，删类型或改形状时无法表达；明确要求每个 format 自己声明。
- **打开旧会话时自动迁移成新 format**：要重写历史文件，与"只增不改、不重写 header"冲突，且没有事务可以兜底（ADR-DNN72HSH）。
- **词表放外部 JSON / 注册表**：多一份与代码可能漂移的第二真相；词表就是代码的行为，跟着源码走。
- **format 用可排序版本号，新读旧**：暗示兼容承诺，正是 ADR-TVK120VX 取消的语义。

## 复看条件

出现第三个需要长期保留的 format（词表维护成本明显上升），或出现跨 cell 交换会话文件的场景（此时"同 id ⇒ 同词表"需要 id 之外的证明）。
