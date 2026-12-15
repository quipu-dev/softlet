# 清单与契约格式用 id 取代有序版本号，删除软件版本与白皮书版本

- 状态：已接受
- 日期：2026-12-15
- 相关：ADR-TVK120VX（会话格式 id）、ADR-7TWA2KZ9（细胞 id）、ADR-AR9DRZFD（不再回报冻结元规则）

## 背景

仓库里还有几处有序版本号：

- `agent.json` 的 `manifestVersion: 2`：整数暗示“新版本能读旧版本”，可兼容性从不承诺；独立演化的细胞之间也没有全局计数器。
- `/api/contract` 的 `protocol: 1`：同样的兼容承诺暗示，目前只有一个消费方。
- `agent.json` 的 `version`（软件版本）与白皮书 front matter 的 `version: "4.0"`：只是历史标记，没有任何比较逻辑；白皮书是当前状态的 Canonical 文档，git 拥有历史。

会话已经在 ADR-TVK120VX 里用提交式 ULID `format` 取代了版本号：相等比较、不排序、破坏性变更铸新号、旧号明确拒绝。

## 决定

1. `agent.json` 的 `manifestVersion` 换成必填 `format`（26 位 ULID 字面量 `MANIFEST_FORMAT`，在 `models.ts` 与两份 `start.js` 各一份，测试锁死一致）。读取方只做相等比较；不比较新旧。
2. `manifestVersion: 2`（无 `format`）的旧清单**一次性认领**为当前 format id，写方只写 `format`。未知 format 由启动器、`cell:check`、`cell-new` 显式拒绝，不猜、不迁移。
3. `/api/contract` 的 `protocol: 1` 换成 `format`（另一个提交式 ULID `CONTRACT_FORMAT`）。`smoke` 与契约测试校验该常量。
4. 删除清单的 `version` 与白皮书 front matter 的 `version`；`/health`、`/api/config`、`/api/contract` 与 shell 类型不再传/显示软件版本。白皮书 2.4 改为“没有描述当前形态的版本号：形态就是源码”。
5. `docs/cell-v2.md` 改名 `docs/cell.md`，标题去掉版本号。
6. 保留不改：`package.json` 的 `version`（pnpm/npm 工具要求）、ADR 的 ULID、会话 format id。
7. 清单形状测试锁定字段集合与 `MANIFEST_FORMAT`；改词表而未铸新号时测试失败，这是“允许破坏”的信号（与 ADR-TVK120VX 第 8 条同款）。

## 后果

- 正面：不再有“新版本能读旧版本”的误导；读取方遇到不认识的清单/契约硬失败、带 `found`/`expected`。
- 正面：清单少两个字段；界面与接口不再暴露没有用处的软件版本。
- 负面：`format` 字面量在 `start.js`（纯 ESM）与 TS 之间重复，只能靠测试同步。
- 负面：format id 只是标签不是语义证明——改了词表忘了铸新号仍会误读，无谱系架构里没有机制能发现（同 ADR-TVK120VX 第 9 条）。
- 负面：`/api/contract` 的 `format` 对读方是破坏性变更（仅 smoke 与测试消费，成本可接受）。

## 备选

- 保留整数版本：继续暗示不存在的兼容承诺，且每棵树独立改号没有意义。
- 只改 manifestVersion、不动 contract 与软件 version：清理一半，同名概念继续混在一起。

## 复看条件

出现第二个消费 `/api/contract` 的实现，或清单字段需要独立于参考实现演化时，重新审视格式的边界。
