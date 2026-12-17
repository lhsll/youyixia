# IMAP 窗口同步、ID 与瞬态读重试报告

日期：2026-12-07（Asia/Shanghai）
范围：`external-imap.ts`、`mail-sync-protocol.ts`、同步 QA；不包含真实邮箱、Keychain、Storage 或网络访问。

> 这是并行专项阶段的历史证据。2026-12-07 续接已补普通列表／搜索有界化、最大 UID／全部锚点失效回归与 Junk 取消收尾；完整当前口径见 `IMAP-FIVE-REPORT.md`、`IMAP-FIVE-VALIDATION.json`。下述旧测试数和排除文件仅描述当时状态，不代表最终合并验收。

## 1. 用户可见行为

- 冷启动、旧 checkpoint、无可信 CONDSTORE：不再先 `UID SEARCH ALL`。首屏只做 `EXAMINE`（读取 `EXISTS`/`UIDVALIDITY`/`HIGHESTMODSEQ`）加一个有界序列窗口（首屏 30，续页 150）。邮箱超过 5 万封也不会因清单超限失败。
- 可信 CONDSTORE 保持快速路径：`UID high+1:max` 的新 UID 探测 + `CHANGEDSINCE` 旗标增量。新 UID 探测先用 `UID FETCH * (UID)` 取最大 UID；UID 值跨度超过 10,000 时直接转序列窗口，避免 `SEARCH` 单行超过 256 KiB。
- 窗口续页用已投递 UID 重新锚定当前序号；EXPUNGE 只会造成重叠，不会造成漏读；`beforeUid` 过滤重复。4 个锚点全部被删除时从最新 30 封重新开始，宁可有重复也不漏。
- 窗口快照的 MODSEQ 固定为开始时的值。回填过程中已读页的旗标变化不会被 checkpoint 越过，下一次 `CHANGEDSINCE` 会补上。
- 旧 `pending` UID 游标继续可读；新窗口游标字段为 `nextSequence`、`beforeUid`、`anchorUids`、`total`。checkpoint 只在整段历史扫描完成时写入。
- 删除对账：
  * 冷启动/旧 checkpoint/无 CONDSTORE 首屏**不做**清单，`removedIds` 为空。
  * 可信 MODSEQ 的周期对账只对调用方显式提供的 known IDs 做小批量 `UID FETCH uid,... (UID)` 精确核对；查不到的才报告删除，未检查的绝不报告。默认每批 200 个、最多 25 批（5,000 个，新 UID 优先）。
  * 旧 checkpoint 首屏不加载 known IDs，`fullAt=0`，把删除对账延期到后续周期对账。
- EXAMINE/SELECT/LOGIN 的任何 `NO` 只要包含 `Unsafe Login`/`PRIVACYREQUIRED` 等文案，统一归为 `auth`，后台读重试不会重开连接。
- RFC 2971 ID：固定仅发送 `name`/`version`/`vendor`，不含邮箱、设备、主机或路径。CAPABILITY 声明 `ID` 时登录前后各发一次；网易域名在未声明时也先发；LOGIN 的 tagged OK 带 CAPABILITY 时以登录后集合为准。ID 的明确 tagged `NO`/`BAD` 可忽略；malformed tagged 行、网络错误、超时不可吞。
- `\Junk` 仅按 LIST 中的真实 `\Junk` 属性映射 `specialUse:'junk'`；`\Trash`、`\All` 或猜测名称不会变成 Junk。原有文件夹顺序与命名不变。
- 垃圾邮件正文巡检走 `adapter.getForJunk`：只 `EXAMINE`、`BODYSTRUCTURE` + 小头部，再按 `BODYSTRUCTURE` 的 text octets 预算选最多 128 KiB 的可显示文本（plain 优先）；不请求 `BODY.PEEK[]`、附件或内联图片字节。附件/CID/结构不安全/单部件超预算返回 `null`，service 不会回退 `get()`。服务端谎报长度时命令字面量上限在读取前抛 `too-large`，会话被淘汰，service 可跳过该封并继续下一封。

## 2. 六项必修的落点

1. **旗标扫描按序列而非 UID**：`fetchChangedUids` 使用 `FETCH start:end (UID FLAGS) (CHANGEDSINCE x)`，从末尾向前分批；EXPUNGE 只可能让高序号重复，不会跳过低位序号。移除了 `IMAP_FLAG_MAX_BATCHES` 截断，不再出现“推进 modseq 后永久丢高 UID 旗标”。
2. **新 UID 搜索先有界**：`probeNewUids` 先 `UID FETCH * (UID)`，UID 值跨度超过 `IMAP_MAX_NEW_UID_SPAN=10000` 直接走窗口；只在跨度内发 `UID SEARCH UID high+1:max`。任何 `UID x:*` 的无界搜索都不再出现。
3. **首屏不做清单**：`startWindow` 删除了 `inventoryUids`/`SEARCH ALL`/全 UID range walk。显式 `knownIds` 只在 header 窗口返回之后做小批量精确核对；`loadKnownIds` 在窗口/旧 checkpoint 首屏完全不调用。
4. **Unsafe Login 全命令归类 auth**：`command` 对 tagged 或 untagged 的 Unsafe Login `NO` 统一抛 `auth`，不仅 LOGIN。
5. **ID 只吞明确 tagged NO/BAD**：`command(..., ignoreReject=true)` 只在语法有效的 `tag NO/BAD` 上返回；malformed tagged 行仍抛 `protocol`，网络/超时照常传播。
6. **窗口冻结 MODSEQ**：`startWindow` 记录首次 EXAMINE 的 MODSEQ；`continueWindow`/`restartWindow` 全程使用 `cursor.modseq`，完成 checkpoint 不推进到当前选择的 MODSEQ。

## 3. transientRead 集成

`ExternalMailError` 第 4 参数由主代理提供（`readonly transientRead=false`），本文件只负责分类：

| 情况 | transientRead |
| --- | --- |
| `ENOTFOUND` / `EAI_AGAIN`（非 writing） | true |
| `ENETUNREACH` / `EHOSTUNREACH`（非 writing） | true |
| `ECONNRESET` / `EPIPE` / `ERR_STREAM_DESTROYED`（非 writing） | true |
| 握手完成前 `TLS_CLOSED` | true |
| BufferedTls 已关闭时的只读 `ensure` 错误 | true |
| 同样的错误发生在写入期间 | false |
| TLS 证书、TLS 协议、`ECONNREFUSED`、permission | false |
| LOGIN auth / 模糊 LOGIN 超时 | false |
| `MailTimeoutError`（含 READ/WRITE/NET/TLS） | false（自身 retryable/attempts 语义不变） |
| 未知网络错误 | false（未被证明是瞬时） |

`BufferedTls` 增加 `writing` 跟踪；socket `error` 事件按真实写入状态分类，避免把写入中的 reset 标成可重试读。

## 4. 源文件变更

- `external-imap.ts`
  * `classifyMailConnectionError` 的 transientRead 标记；`BufferedTls.writing`。
  * `command` 的 `ignoreReject`、Unsafe Login 全命令 auth、malformed tagged 不吞。
  * `sendId` 仅依赖 tagged NO/BAD 忽略。
  * `listFolders` 的 `\Junk` → `specialUse:'junk'`。
  * `examine` 强制 EXISTS；缺失/非法直接 `protocol`，不退回 SEARCH。
  * `fetchHeadersSequenced`、`anchorSequence`、`startWindow`/`continueWindow`/`restartWindow`、`snapshotCursor`、`checkpointJson`。
  * `searchIdList`（不再因 >50k 抛错）、`maxUid`、`probeNewUids`、`fetchChangedUids`、`missingKnownUids`。
  * `getJunkMessage` 与 `command` 的 `maxLiteralBytes`；adapter `getForJunk`。正文只读、128 KiB 编码文本预算、无 full/attachment 回退。
- `mail-sync-protocol.ts`
  * 新增 `ImapWindowCursor`、`ImapCursor`、`isWindowCursor`、`parseImapCursor`；保留旧 `parseImapSyncCursor` 与 `pending` 兼容。
- `external-types.ts`
  * `ExternalFolder.specialUse?: 'junk'`（与主代理约定一致）。
- `external-service.ts`
  * 只修正主代理新增 `junkScans` 的类型：`generation: number` → `string`（`cacheGeneration` 返回字符串）。未改同步/重试逻辑。
- QA
  * 重写 `qa-imap-incremental-tests.ts`（窗口、EXPUNGE、稀疏 UID、超大突发、冻结 MODSEQ、延期删除对账、Junk 映射）。
  * 更新 `qa-sync-protocol-tests.ts`。
  * 新增 `qa-imap-id-tests.ts`、`qa-imap-transient-tests.ts`。
  * README 测试命令补充。

## 5. 测试结果

运行期（虚拟时钟/注入 TLS/合成凭据，无真实 I/O）：

| 套件 | 断言 |
| --- | ---: |
| qa-imap-incremental-tests.ts | 103 |
| qa-sync-protocol-tests.ts | 55 |
| qa-imap-id-tests.ts | 23 |
| qa-imap-transient-tests.ts | 26 |
| qa-imap-junk-budget-tests.ts | 25 |
| qa-imap-session-tests.ts | 50 |
| qa-imap-budget-tests.ts | 18 |
| qa-imap-literal-tests.ts | 16 |
| qa-imap-compatibility-tests.ts | 69 |
| qa-external-tests.ts | 89 |
| qa-mail-retry-tests.ts | 43 |
| qa-imap-bodystructure-tests.ts | 22（本轮较早运行） |
| qa-encrypted-cache-tests.ts | 30 |
| qa-cache-service-tests.ts | 14 |
| qa-mail-retry-service-tests.ts | 26 |
| qa-cache-isolation-tests.ts | 42 |
| qa-cache-performance-audit-tests.ts | 121 |

类型检查：把除 `package.json`/lock 外的 146 份 TS/TSX 逐字复制到临时脚本工程，`get_typescript_diagnostics` 全工程 **0 诊断**。未包含主代理正在编辑的 `qa-provider-presets-tests.ts`（其中 `main()` 非 async 却 `await import`，属于该文件的未完成状态，本轮未改）。

## 6. 给 service 的首屏/历史游标建议（续接已落实）

当前 `external-service.syncHeaders` 的：

```ts
const cursor = options.cursor || state?.cursor
```

以上为专项检查时的旧代码，会让一次普通刷新续上历史游标，而不是取最新。当前 `external-service.syncHeaders` 已改为 `options.cursor || (session.account.provider === 'microsoft' ? state?.cursor : undefined)`；仅 Graph 继续恢复不透明快照链，IMAP 普通刷新回最新窗口。`qa-refresh-cursor-tests.ts` 已覆盖；下列建议不应再重复修改：

```ts
// 普通刷新（默认）：不自动恢复历史游标
const cursor = options.cursor
// 只有用户明确“继续加载/回填”时才恢复：
// const cursor = options.cursor ?? (options.resumeBackfill ? state?.cursor : undefined)
```

配套建议：

- 把完整 `checkpoint` 与半完成的 `backfillCursor` 分开存（例如 `syncCheckpoint:<folder>` 与 `backfillCursor:<folder>`）。刷新只传 `checkpoint`、不传 `cursor`；只有显式续页才读 `backfillCursor`。
- 半完成窗口不要写 `checkpoint`；当前 adapter 已经保证 `nextCursor` 存在时 `checkpoint` 为 `undefined`。刷新开始新快照时用新 `cursor` 覆盖旧的历史游标，`page.reset` 时两者都清。
- 垃圾邮件巡检继续用 `adapter.sync(session,{folderId,isCancelled})`，忽略返回的 `nextCursor`/`checkpoint`（它本来就不持久化）：首屏 30 封、只读、有界。
- 可信 MODSEQ 刷新无 cursor 时走新 UID + CHANGEDSINCE；无可信 CONDSTORE 刷新无 cursor 时走最新 30 封窗口。历史只在显式续页时推进。

## 7. 专项保留限制（以最终整合报告为准）

- **严格 EXISTS**：缺 `EXISTS`/非法 `EXISTS` 现在按协议失败关闭。所有调用 `sync` 的 fixture 已更新；其他只用 `verify/list/get` 的旧 fixture 不受影响。真实服务器若违反 RFC 3501 会被拒绝。
- **删除对账**：无 CONDSTORE 的邮箱在窗口首屏不做清单，adapter 不会主动报删除；只能靠 service 显式传 `knownIds` 做 opt-in 精确核对，或依赖缓存生命周期。超过 5,000 个 known IDs 时只检查最新 5,000 个，未检查的绝不报告。
- **旗标全量对账**：从末尾向前的 50,000 序列批次无总截断；但一个“所有邮件旗标都变”的超大邮箱会产生很多命令（每条命令仍有独立 120s 上限）。没有真实超大邮箱计时。
- **新 UID 突发**：UID 值跨度 >10,000 直接转窗口；窗口完成前 checkpoint 不前进。若用户从不续页，历史不会自动扫完，但最新页与后续增量不会丢。
- **窗口锚点全部失效**：从最新 30 封重启，可能重复显示，但不漏；依赖 UI 的 key 去重。
- **无 CONDSTORE 的窗口回填**：没有 CHANGEDSINCE 补丁，回填中途的旗标变化可能需要下次完整窗口才刷新。
- **ID/网易**：只做主机后缀本地判断；没有真实网易、QQ、Gmail 账号验证。ID payload 固定，不能按账号定制。
- **transientRead**：仅分类；重试策略由主代理的 retry 代理决定。`ENOTFOUND` 按约定标为可重试读，即使它也可能来自主机名配置错误。
- **Junk 巡检**：附件/内联 CID/结构不安全一律返回 `null`，不会用 `get()` 回退；service 必须把 `null` 当作跳过。服务端谎报超长会抛 `too-large` 并淘汰连接，service 需单封捕获后继续。没有真实垃圾邮件样本或真实服务器计时；128 KiB 是编码后文本预算，不含头部。
- **未测试**：真实 TLS、真实邮箱、Keychain、Storage、系统通知、网络切换、真实 DNS/路由失败；没有像素/触控/FPS 结论。
