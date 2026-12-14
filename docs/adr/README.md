# 架构决策记录

这里记录 Softlet 里"不写下来以后会被重新讨论"的决定。每条 ADR 只回答三件事：当时的约束、选了什么、代价是什么。

格式：`ADR-000N-短标题.md`，状态取 `已接受 / 已废弃 / 已取代`；部分取代在状态后用括号注明范围与被谁取代。新增 ADR 时同时更新下面这张表。

| 编号 | 决定 | 状态 |
|---|---|---|
| [0001](0001-absorb-kernel-source.md) | 收编 agentic-kernel core 源码，不 vendor、不依赖 | 已接受 |
| [0002](0002-slot-json-over-amis.md) | 生长面用槽位 JSON v1，AMIS 只作语义参考 | 已废弃 |
| [0003](0003-local-node-host.md) | 宿主是本地 Node 进程，密钥不进浏览器 | 已接受 |
| [0004](0004-full-page-replacement.md) | 页面全量替换，不做 JSON Patch | 已废弃 |
| [0005](0005-instance-as-folder.md) | 实例即文件夹，tenant 即实例 id | 已废弃 |
| [0006](0006-sqlite-and-soft-delete.md) | node:sqlite + 加法式 DDL + 软删除 | 已废弃 |
| [0007](0007-session-jsonl-records.md) | 执行记录用追加式 JSONL，eventId 去重 | 已接受 |
| [0008](0008-undo-as-snapshots.md) | 撤销 = 页面版本快照，表结构只记录 | 已废弃 |
| [0009](0009-instance-format-v1.md) | 实例格式 v1，启动迁移且先备份 | 已废弃 |
| [0010](0010-single-run-lock.md) | 同实例并发 run 用锁拒绝，不排队 | 已接受 |
| [0011](0011-floating-ball-shell.md) | 全屏画布 + 悬浮球两层浮层，无顶栏侧栏 | 已取代 |
| [0012](0012-remove-approval-gate.md) | 取消审批门，用快照与软删除补偿 | 已接受 |
| [0013](0013-multi-step-undo.md) | 多步撤销用版本游标，实例格式升到 v2 | 已废弃 |
| [0014](0014-recycle-bins.md) | 行与实例的回收站，替代删除前确认 | 已废弃 |
| [0015](0015-streaming-output.md) | 流式输出走 SSE，planner 改原生工具调用 | 已接受 |
| [0016](0016-no-step-cap.md) | 取消宿主层步数上限，只留内核保险丝 | 已接受 |
| [0017](0017-streaming-drafts.md) | 流式草稿落盘，断线不中断本轮 | 已接受 |
| [0018](0018-execution-transcript.md) | 执行细节是可重建的会话转录 | 已接受 |
| [0019](0019-model-profile.md) | 模型配置是可复制的 profile，密钥分离 | 已取代 |
| [0020](0020-no-core-periphery.md) | 取消核心/外围，细胞只有源码与产物 | 已接受 |
| [0021](0021-source-and-artifact.md) | packages 是源码实体，dist 是可重建产物 | 已接受 |
| [0022](0022-no-permissions.md) | 取消权限、授予与受体，只留软约定 | 已接受 |
| [0023](0023-no-lineage.md) | 取消谱系、血缘与继承记录 | 已接受 |
| [0024](0024-no-transaction.md) | 取消事务、检查闸门与自动回滚 | 已接受 |
| [0025](0025-external-repair.md) | 取消内置恢复通道，修复由外部完成 | 已接受 |
| [0026](0026-one-command.md) | 参考实现：一条命令启动，主代子代同构，依赖随 cell | 已接受 |
| [0027](0027-messages-and-sessions.md) | 会话是消息日志，完整发送，可切换，不默认压缩 | 已接受 |
| [0028](0028-main-repo-as-cell.md) | 主仓库是一个全能 cell | 已接受 |
| [0029](0029-no-app-root.md) | 取消 app/ 与 apps/，源码根就是软件 | 已接受 |
| [0030](0030-cell-ships-git.md) | cell 默认自带 git 仓库 | 已接受 |
| [0031](0031-floating-overlay-settings-tab.md) | 可拖动悬浮球 + 非抽屉浮层 + 设置 tab | 已接受 |
| [0032](0032-model-profile-in-manifest.md) | 模型 profile 存在 agent.json | 已取代 |
| [0033](0033-scroll-follows-reader.md) | 对话滚动跟随读者，不强制吸底 | 已接受 |
| [0034](0034-session-title-from-first-message.md) | 会话按首条用户消息取名 | 已接受 |
| [0035](0035-creation-is-not-acceptance.md) | cell:new 只创建，完整验收进 pnpm verify | 已接受 |
| [0036](0036-read-files-shell-lists.md) | read 只读文件，目录交给 shell | 已接受 |
| [0037](0037-kernel-usage-buckets.md) | 内核保留供应商的用量桶 | 已接受 |
| [0038](0038-port-and-restart-contract.md) | 端口是 manifest 状态，75 是「重建再起一代」 | 已取代 |
| [0039](0039-page-never-reloads-itself.md) | 页面不自己刷新，只声明自己老了 | 已接受 |
| [0040](0040-tool-lifecycle.md) | 命令跟着回合走，长活交给 job | 已接受 |
| [0041](0041-attachment-store.md) | 附件按内容寻址，准入时规范化 | 已接受 |
| [0042](0042-restart-is-a-new-boot.md) | 重启由 bootId 判定，反馈只有一个面 | 已接受 |
| [0043](0043-images-enter-context.md) | 图片进上下文，不按年龄裁剪 | 已接受 |
| [0044](0044-frozen-system-prompt.md) | 系统提示词按会话冻结 | 已接受（部分被 0062、0066 取代） |
| [0045](0045-copy-is-the-git-view.md) | 复制集合是 git 的视图，不是工作树 | 已接受 |
| [0046](0046-durable-turn.md) | 回合是持久实体，可中断与续跑 | 已接受 |
| [0047](0047-changing-the-session-core.md) | 改核心会话流程的规矩 | 已接受 |
| [0048](0048-local-config.md) | 端口与模型是本地配置，agent.json 只放身份 | 已接受 |
| [0049](0049-per-session-turns.md) | 回合按 session 并发，重启恢复全部打开回合 | 已接受 |
| [0050](0050-api-contract.md) | 接口契约是事实，不是平台协议 | 已接受 |
| [0051](0051-create-copies-declarations.md) | 创建只复制声明，依赖由使用者安装 | 已接受 |
| [0052](0052-machine-model-catalog.md) | 模型默认是本机资源，cell 只放 pin | 已接受 |
| [0053](0053-session-format-identity.md) | 会话格式用 ULID 身份，不保证跨格式可读 | 已接受 |
| [0054](0054-host-owned-background-jobs.md) | 后台任务归宿主，前台 60 秒后转后台 | 已接受（第 9 条被 0064 取代） |
| [0055](0055-kernel-is-a-fork.md) | 内核是 fork，上游是 donor，不再保证字节一致 | 已接受 |
| [0056](0056-floating-ball-four-sector.md) | 浮球改为四段全弧的扁平仪表 | 已接受 |
| [0057](0057-shell-package-boundary.md) | 外壳独立成包，主题归页面 | 已接受 |
| [0058](0058-forced-restart-resume.md) | 主动重启有独立的续跑预算，通知说明中断原因 | 已接受 |
| [0059](0059-machine-agents-instructions.md) | 机器级 `AGENTS.md` 先于 cell 自己的约定进入提示词 | 已接受（部分被 0062、0066 取代） |
| [0060](0060-trim-the-kernel.md) | 内核按细胞的用例裁剪，只剩走得到的路 | 已接受 |
| [0061](0061-answer-language.md) | 不规定回答语言；删掉语言条款 | 已接受 |
| [0062](0062-system-prompt-is-rules-context-is-blocks.md) | system 只放元规则，内容进历史里的命名块 | 已接受 |
| [0063](0063-steering-through-the-inbox.md) | 回合进行中的插话走会话收件箱 | 已接受 |
| [0064](0064-job-completion-notices.md) | 后台任务结束通知会话，但不唤醒 | 已接受 |
| [0065](0065-steer-delivered-is-not-read.md) | 插话的“送达”与“读到”分开，读到成为日志事实 | 已接受 |
| [0066](0066-settings-by-scope.md) | 设置按写进哪个文件分段，删连接测试与提示词重载 | 已接受 |
