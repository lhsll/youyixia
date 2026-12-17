# Seek Mail · IMAP 连接复用、增量同步与分部正文

日期：2026-12-06。离线验证，无真实邮箱连接、Keychain、Storage 或附件导出。

## 1. 每账户空闲 TLS 会话

- 每账户保留 1 条认证会话，空闲 90 秒后关闭；全局最多 4 条空闲会话。
- 同一账户的命令通过串行门执行，读/写不会在一条 IMAP 会话上交错 tag 或文件夹状态。
- 空闲超过 30 秒再借用时先发 `NOOP` 探活；探活失败只关闭旧会话，在写入任何用户命令之前新建连接并 LOGIN。
- 空闲期间把原生 socket 的 25 秒 inactivity timeout 设为 0；借用时重新设置 25 秒。池自己的 90 秒计时器负责清理，因此不会被 25 秒提前关闭。
- 会话指纹为 SHA-256（`node:crypto`），输入为 `connectionEpoch`、账户 ID、provider、address、endpoint、readOnly、password 的 JSON。旧会话没有 epoch 时使用固定 `legacy-no-epoch` 标记，但仍强哈希其余字段。
- 凭据、epoch、端点或账户变化都会淘汰旧会话，新连接只使用当前凭据。
- 等待串行门期间以及借用完成后、执行用户命令前，各调用一次 `session.assertCurrent?.()`；账户移除/替换会让本次租用失败，但串行门与池条目在 `finally` 中释放，不会泄漏。
- 已写出但已超时/断线的命令不自动重放；`LOGIN` 超时不重试。只读重试层若启用，仍只在服务边界决定是否新建连接，写操作不进入。
- 导出 `closeImapSessions()`，应用进入后台或测试清理时可显式关闭所有空闲会话。

## 2. checkpoint 增量同步

checkpoint 仍是协议层不透明字符串，但在原有 `v/f/validity/high/modseq` 外增加：

```json
{ "at": 1765000000000, "fullAt": 1765000000000 }
```

- `at`：该快照生成时间；`fullAt`：最近一次全量 UID 对账时间。
- 缺少/非法/未来时间戳（>5 分钟时钟偏移）视为旧格式，执行一次全量扫描迁移。
- 首个无 continuation cursor 的首页：若 `fullAt` 距今 < 6 小时且有有效 `high`，走增量；否则全量。
- 增量：
  - `UID SEARCH UID <high+1>:*`，并**显式过滤 `uid > previous.high`**。IMAP 反向区间可能返回旧最大 UID，不能当作新邮件。
  - 仅当 `HIGHESTMODSEQ` 与上次不同时执行 `CHANGEDSINCE`；返回 UID 必须为 1..2^32-1 的安全整数。
  - 新 UID 按降序排在最前，随后是变化的旧 UID；不发 `SEARCH ALL`、不发 `SEARCH SINCE`。
- 全量：`SEARCH ALL` + 已知 identity 对账 + 可选 `CHANGEDSINCE`；最近 30 天 `SINCE` 只用于全量排序。每文件夹最多 6 小时一次，冷启动、UIDVALIDITY 重置、旧 checkpoint 迁移会立即全量。
- `options.loadKnownIds` 仅在**首页且确需全量对账**的分支调用；`options.knownIds` 已提供时优先使用。增量、CHANGEDSINCE、continuation，以及 continuation 触发的 validity 重建都不调用。
- continuation 只消费 cursor 中的 pending UID；首页 30 封，正常续页 150 封；validity 重建按首屏 30 封重新开始。
- 边界：无 QRESYNC/VANISHED 时，增量页不声明删除；已删除邮件最迟在 6 小时内的全量对账被清理。这是用“减少 SEARCH ALL”换取的明确限制。

## 3. BODYSTRUCTURE 分部正文

### fastpath 条件

同时满足才只下载文本段：

1. `BODYSTRUCTURE` 可严格解析（无协议 literal 参数、深度 ≤16、节点 ≤400）。
2. 不含 `message/rfc822`，不含 `multipart/encrypted`。
3. 可显示文本段为 `text/plain` 或 `text/html`，数量 1..6，单段编码 ≤2 MiB、合计 ≤2 MiB；CTE 仅 `7BIT/8BIT/BINARY/BASE64/QUOTED-PRINTABLE`。
4. 无附件，**或**服务器声明 `BINARY` 且每个附件候选都能通过 `BINARY.SIZE[section]` 给出精确解码大小。附件候选最多 100 个。
5. 文本 fetch 必须只有一条 FETCH 记录，且记录 UID 等于请求 UID；每个 `BODY[n]` literal 长度必须等于 BODYSTRUCTURE octets；重复 section 直接拒绝。
6. 不满足任一条 → 原有 8 MiB 全 MIME fallback，附件列表、8 MiB 上限和成员精确核验保持不变。

### 行为

- 文本段使用 `BODY.PEEK[section]`（不会隐式标记已读），按段合成最小 MIME 交给 PostalMime 解码；支持多 plain/html 段合并。
- 有 `BINARY` 时，附件只取 `BINARY.SIZE` 元数据，不取附件正文；元数据 id 按 BODYSTRUCTURE 文档顺序编号，供后续全 MIME 导出核对。
- 没有 `BINARY` 且存在附件时，**不返回无列表的 partial body**，而是走全 MIME fallback；这避免“性能优化导致附件不可导出”的功能回归。
- `getMessage(folder, id, forceFull=true)` 明确跳过 partial；`imapAdapter.attachment` 一律用 forceFull 重新打开完整 MIME，再按 id/filename/size/contentType 精确匹配成员。
- 附件导出仍受单封 8 MiB 上限约束；BINARY 只解决“读取正文时不下载附件”，不扩大导出上限。
- 边界：fastpath 不下载内联图片字节，因此 `cid:` 内联图不会在该次阅读中显示；这是“只下载文本”的直接结果。BINARY 服务器上内联图只出现在附件元数据中，导出时再取字节。

## 4. 离线验证

新增/更新的套件（全部通过，virtualTime/注入 TLS）：

| 套件 | 断言 |
|---|---:|
| `qa-imap-session-tests.ts`（新增） | 34 |
| `qa-imap-incremental-tests.ts`（新增） | 24 |
| `qa-imap-bodystructure-tests.ts`（新增） | 22 |
| `qa-sync-protocol-tests.ts`（更新 30/150 分页） | 47 |
| `qa-imap-budget-tests.ts` | 18 |
| `qa-imap-literal-tests.ts` | 16 |
| `qa-external-tests.ts` | 89 |
| `qa-mail-connection-tests.ts` | 58 |
| `qa-mail-retry-tests.ts` | 43 |
| `qa-mail-retry-service-tests.ts` | 26 |
| `qa-special-move-tests.ts`（更新一次性连接钩子） | 102 |
| `qa-smtp-budget-tests.ts` | 14 |
| `qa-cache-service-tests.ts` | 14 |
| `qa-cache-isolation-tests.ts` | 42 |

本次复跑合计 **549 项断言 / 14 套**。新增测试覆盖：

- 复用、NOOP 探活、90 秒过期、并发串行、凭据与 epoch 变更、LOGIN 超时不重放、断线不重放、NOOP 失败安全重连、等待期 `assertCurrent`、失败租用不泄漏门。
- 反向 UID 区间过滤、非法 CHANGEDSINCE UID、6 小时全量、旧 checkpoint 迁移、continuation 不读 identity、lazy `loadKnownIds` 仅全量首页调用。
- 纯文本 fastpath、无 BINARY 附件回退保留列表、BINARY 精确元数据、partial 元数据后显式导出成功、错误 UID、重复 section、长度不符、rfc822/encrypted/超限回退。

### 证据限制

- 全项目 `get_typescript_diagnostics` / `scripting-ts --check` 仍被共享 `.npm-store/postal-mime/4.2.1` 读权限阻挡；本报告不宣称静态 0 诊断。上述套件均实际转译并运行。
- 未连接真实 Gmail/QQ/自定义 IMAP，未验证真实服务器的 BODYSTRUCTURE 形态、BINARY 支持和 NOOP 行为；所有结论来自注入 TLS 的协议夹具。
- 未做真机后台切换、长时间空闲、网络切换、IPv6、服务器主动 BYE 或多设备并发测试。
