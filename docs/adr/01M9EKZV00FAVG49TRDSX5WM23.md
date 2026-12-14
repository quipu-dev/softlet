# 创建只复制声明，依赖由使用者安装

- 状态：已接受
- 日期：2026-12-10
- 相关：ADR-RBMYZ5G0（一条命令启动）、ADR-1SNQ5HMZ（复制集合是 git 的视图）、ADR-A8MD30AH（创建与验收分离）

## 背景

ADR-RBMYZ5G0 让依赖随 cell 复制，理由是子代不用装也能启动。后来量了账：`nodeLinker: hoisted` 的
`node_modules` 与 pnpm store 共享 inode，`cpSync` 逐字节复制会把硬链接全部拆开，每个子代真写
约 153 MB（十个 cell 就是 1.5 GB）；冷页缓存下复制要 1.6 s，整条命令 2.8 s。

但更根本的问题是归属。`node_modules` 和 `dist/` 一样是**派生树**：前者由 `pnpm-lock.yaml`
物化，后者由源码构建。`docs/cell-v2.md` 的「一条命令」第 1 条本来就写着「依赖缺失：明确报错，
并指出要跑 `pnpm install`」，`start.js` 也正是这么实现的。也就是说，仓库写下的契约里，启动器
只报告缺失、不负责安装；创建命令也不该替使用者做环境决策。

一个仓库的依赖由谁装，pnpm 的惯例是清楚的：声明进 git，物化是使用者/环境的事。把这条惯例
搬进 cell，`cell:new` 的产物就应该和 `git clone` 完全一致。

## 决定

1. **复制集合只有 git 视图**：`cell:new` 不复制 `node_modules`，`dist/` 本来就不复制（ADR-1SNQ5HMZ）。
2. **`cell:new` 不安装、不构建、不启动**：`--smoke` 取消。“创建即可运行”不再是它的承诺。
3. **`pnpm install` 由使用者在子代里执行**；`start.js` 保持「依赖缺失：明确报错」的行为
   （`docs/cell-v2.md` 运行契约第 1 条），不自动安装、不在启动时联网。
4. **`cell:detach` 仍然复制 `node_modules`**：它是验收工具，要在同机、同 store、tmpfs 里证明
   「脱离仓库也能活」，而且它的 `HOME` 被改到副本内部、`/` 可能是只读挂载。
5. **`--include node_modules` 被拒绝**：依赖不属于复制集合；需要离线副本时用 `cell:detach`，
   或在子代里 `pnpm install`（store 命中时几乎不增加独占磁盘）。
6. **端到端测试走真实用户路径**：`cell:new` → `pnpm install` → `node start.js`，并断言创建后
   没有 `node_modules`、`start.js` 会在缺失时报出 `pnpm install`。

## 后果

- 正面：`cell:new` 的产物等于 `git clone`：两棵派生树都不进复制，复制集合的定义因此没有例外。
- 正面：创建不再依赖 pnpm、store 或网络；store 坏掉也能造 cell，创建路径只剩复制与 git。
- 正面：创建从 1.4–1.8 s 回到约 0.9 s，独占磁盘为 0；依赖由使用者安装，独占约 0.1 MB
  （其余与 store 共享硬链接）。
- 正面：代码里没有隐藏的环境决策——不会在创建、构建、启动或 apply 时悄悄联网。
- 负面：新 cell 的第一步多一条 `pnpm install`；“创建即可运行”消失，`--smoke` 与
  ADR-A8MD30AH / ADR-X8944PNQ 的流程要跟着改。
- 负面：忘记安装时，`node start.js` 会在约 36 ms 内报错；这是显式失败，但需要人读那一行。
- 负面：cell 不再自带依赖；复制到没有 store、没有网络的机器时，要自己带上 `node_modules`
  （`cell:detach` 或手工复制）。

## 备选

- **`cell:new` 安装**：创建即可运行，但依赖 pnpm/store/网络，产物与 `git clone` 不同，创建
  从约 0.9 s 涨到 1.4–1.8 s。
- **`start.js` 安装**：`git clone` 后一条命令可用，但要么每次启动付约 0.5 s 的 no-op install，
  要么用时间戳/哈希做启发式；`cell:detach` 的 `HOME`/只读挂载会让它失败，而且 `start.js`
  必须保持零 import，策略无法与工具共享。
- **保留 `--smoke`**：它必须自己安装依赖才可能成功，等于把环境决策塞回工具，与第 2 条冲突。

## 复看条件

出现「必须创建即可运行」的调用方（例如 CI 直接启动一个新造出来的 cell 而不愿跑 install），
或者 `node_modules` 变成需要随 cell 冻结的产物。
