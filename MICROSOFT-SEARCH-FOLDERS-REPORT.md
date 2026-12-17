# Microsoft 全文搜索 / 递归文件夹 / IMAP TestFlight 审查

日期：2026-12-07 · 范围：`external-microsoft.ts`、`qa-microsoft-tests.ts`、`qa-external-tests.ts` 单处夹具；`external-imap.ts` 仅只读审查。零真实网络、零邮件写入、零 Keychain/原生存储访问。

## 1. Microsoft 搜索：从 `contains(subject)` 改为 Graph 全文

`microsoftAdapter.list(session, { folderId, query, cursor })` 现在：

- 使用 `$search`，不再使用 `$filter=contains(subject,...)`。值由两层引号组成：Graph 要求的 OData 外层引号 + KQL 内层短语引号，解码后形如 `"\"TestFlight\""`，URL 中形如 `%22%5C%22TestFlight%5C%22%22`。
- Graph 对 messages 的非限定 `$search` 会检索主题、发件人和正文；这一条与需求一致，也避免把 `subject:` / `from:` / `body:` 的 KQL 语法暴露给用户输入。
- `$orderby` 在搜索时省略（与 Graph `$search` 不兼容）；普通列表仍使用 `receivedDateTime desc`。
- 搜索词先 `trim`，上限 200 字符；拒绝 `"`、`\`、C0/C1 控制字符、U+2028/U+2029、孤立代理项。最终值始终是**一个 KQL 短语字面量**；外层单引号只是 OData 包装，内层转义引号才是阻止 `OR` / `AND` / `NOT` / `subject:` 等被解释为操作符的关键。
- 空搜索词回退为普通最新邮件列表，行为与旧版一致。

### 分页与源 folder 身份

- 首次请求固定 `$top=20` + 固定 `$select` 头部字段。
- `@odata.nextLink` 必须：
  - 同源 `graph.microsoft.com`、无 userinfo、无 hash、无重定向；
  - 路径仍是 `/v1.0/me/mailFolders/{同一 folder}/messages`；
  - 参数只允许 `$top/$select/$orderby/$skip/$skiptoken/$search/$count`，禁止重复参数和未知参数；
  - `$top` 1–20、`$select` 只能是头部字段子集、`$orderby` 只能是 `receivedDateTime desc`；
  - 搜索时 `$search` 必须与当前查询的**完全相同的加引号字面量**；普通列表不得混入 `$search`；
  - 下一页链接不得等于当前链接。
- 搜索结果每一条都要求 `parentFolderId === 当前 folder`；缺失或指向其他 folder 直接 `protocol` 失败，不把别的文件夹邮件标成当前文件夹。
- 普通列表保留向后兼容：`parentFolderId` 缺失时仍按请求 folder 绑定；出现且不匹配则失败。
- 游标本身也绑定当前 `query`：同一个游标配合不同搜索词会被拒绝，且拒绝发生在发请求之前。

## 2. Microsoft 文件夹：递归、预算、显式截断

`folders()` 现在默认深度优先递归 `childFolders`，不再只返回根目录：

- 每个目录请求 `$select=id,displayName,childFolderCount`。
- `childFolderCount > 0` 才继续请求子目录；`childFolderCount` 缺失/非整数时**失败关闭**，不会猜测“没有子文件夹”。
- 子目录分页必须仍指向同一个父 folder 的 `/childFolders`，参数只允许 `$top/$select/$skip/$skiptoken/$count`。
- 每个父目录最多 5 页；整棵树最多 500 个文件夹、64 次请求、12 层。
- 任何一个预算耗尽且还有未列出的内容，都抛 `ExternalMailError('too-large', ...)`，消息明确说明“未能列出全部子文件夹；已停止加载，请使用官方客户端查看完整目录”。不会返回“看起来完整”的部分目录。
- 每个父目录声明的 `childFolderCount` 必须与实际列出的子项数一致；不一致抛 `protocol` 并说明“未能列出全部子文件夹”。
- 重复文件夹 ID、重复分页链接、跨父 folder 的分页链接都失败关闭。
- 显式 `listMicrosoftFolders(session, { recursive: false })` 可只列根目录；这是调用方主动选择，不是静默漏项。

### 接口变化（关键）

没有修改 `ExternalAdapter` 的必选签名；`folders(session)` 与 `list(session, options)` 保持兼容。新增的是：

```ts
export interface MicrosoftExternalFolder extends ExternalFolder {
  parentId?: string
  depth?: number
  childFolderCount?: number
}
export interface MicrosoftFolderOptions { recursive?: boolean }
export function listMicrosoftFolders(
  session: ProviderSession,
  options?: MicrosoftFolderOptions,
): Promise<MicrosoftExternalFolder[]>
```

- `folders()` 返回的仍是 `ExternalFolder[]`（结构兼容），但运行时对象上带有 `parentId` / `depth` / `childFolderCount`。主线程若要在 UI 中显示层级/缩进，可把 `ExternalFolder` 的可选字段补齐，或直接使用 `MicrosoftExternalFolder` 类型。
- 没有新增 provider `search` 端口；`list()` 的现有 `query` 契约不变，`mail-chat-source.ts` 与 `external-ui.tsx` 的调用方式不需要改。
- 负责 `mail-chat-source.ts` 的子代理已把旧的“微软仅搜索主题”提示更新为“Graph 服务端搜索与本地摘要共同产生”。本次未编辑 `mail-chat-source.ts` / `mail-chat-folders.ts`。

## 3. 离线 QA

在隔离镜像 `Seek Mail Duo Typecheck 20261207` 中运行（无真实网络）：

| 套件 | 结果 |
|---|---|
| `qa-microsoft-tests.ts` | 102 项通过；122 次 mock 请求；`liveNetworkRequests=0`、Keychain/原生存储均为 0 |
| `qa-external-tests.ts` | 89 项通过；Microsoft/IMAP/MIME/SMTP 综合回归无回退；0 真实网络 |
| `qa-imap-list-tests.ts` | 54 项通过；虚拟时间；0 真实网络、0 真实写入 |
| `external-microsoft.ts` / `qa-microsoft-tests.ts` `--check` | 0 TypeScript 诊断 |

新增覆盖要点：

- `$search` 使用外层 OData + 内层 KQL 短语双层引号，无 `$filter`/`$orderby`；含 `OR subject:` 的词仍保持为一个完整 KQL 短语；
- 注入词、反斜杠、换行、超长词在**发请求前**被 `validation` 拒绝；
- 搜索分页保留同一 folder 与同一 `$search`；
- 篡改分页（换 folder、换搜索词、丢搜索词、加 `$filter`、重复 `$search`、`$top=21`、外域、userinfo）逐项拒绝且不发第二页；
- 搜索游标与当前 query 不一致时零请求拒绝；
- 搜索结果跨 folder / 缺 `parentFolderId` 失败关闭；
- 递归列出 root → child → grandchild，保留 `parentId`/`depth`；
- 子目录声明数量与实际数量不一致、缺 `childFolderCount`、子分页逃逸到其他父目录均失败；
- 64 次请求预算耗尽时返回明确 `too-large`；
- `recursive:false` 只列根目录。

## 4. IMAP 只读审查：4×10000 UID 窗口 + cursor 能否找到很早的 TestFlight？

**结论：能，但取决于邮箱规模与 chat 的页数预算；不是“永远找不到”，也不是“一次问题就能穷尽整个邮箱”。**

现状（未修改）：

- 搜索条件：`OR FROM "term" OR SUBJECT "term" BODY "term"`，服务端 SEARCH，UTF-8，只读 `EXAMINE`。
- 每次 `list()` 从最新序列号向下最多扫描 **4 × 10,000 = 40,000 个 sequence 位置**；命中不足 30 条时继续下一个 span；四个 span 后仍无足够结果，会做一次最多 4 个 UID 的无过滤边界探测，返回继续游标。
- 游标是 JSON，绑定账户/folder/query 哈希、UIDVALIDITY、UID 天花板和最多 4 个 anchor；不保存原始搜索词。anchor 被 expunge 后会按位置重新锚定；全部 anchor 消失时保持旧 UID 天花板重启窗口，允许重叠但不向更旧方向跳号。
- 到达 sequence 1 才结束；否则返回 `nextCursor`，不会把“预算用完”误报成“没有更多邮件”。
- `qa-imap-list-tests.ts` 已离线验证：100,005 封邮箱中，UID 100005、50000、3 三个稀疏命中分别在第 1/2/3 次调用被找到；即 3 页覆盖 100k 邮箱的最旧邮件。零命中页也能继续前进。

实际覆盖量：

- AI 聊天 `history` 模式每个位置最多 3 页：`3 × 40,000 = 120,000` 个最新 sequence。**邮箱 ≤ 12 万封时，可从最新一直扫到最旧；超过 12 万封时，更早的 TestFlight 可能在本轮 chat 预算之外。**
- 非 history 模式每个位置 1 页：只覆盖最新 4 万封。
- 文件夹列表 UI 可继续跟随 cursor 手动翻页，每页 4 万，理论上可一直翻到 sequence 1；这不是 chat 的 3 页限制。
- 成本：每页最多 4 个 10k-sequence 的 `UID SEARCH ... BODY ...`，单命令 25s 超时，整页最坏可接近 100s；chat 3 页最坏约 5 分钟/位置。大邮箱的 BODY 搜索是当前主要延迟风险。

### 为什么用户仍可能找不到 TestFlight

1. **Microsoft 旧实现只搜主题**：已修复为 Graph 全文。
2. **TestFlight 在子文件夹**：Microsoft 以前只列根目录，子文件夹不可选；已改为递归列出。IMAP 本来就用 `LIST "*"` 列全部文件夹。但 chat 的固定范围仍是收件箱/归档/回收箱；自定义子文件夹、Junk 不在自动搜索范围内（这是 `mail-chat-source` 的策略，不是 provider 漏列）。
3. **邮件在 Junk/垃圾邮件**：chat 不搜 Junk；Microsoft 的 `junk()` 与 IMAP 的 `\Junk` 只用于验证码巡检。
4. **邮箱超过 12 万封**：chat 3 页预算到不了最旧；需要更多页或先按文件夹/年份缩小范围。
5. **搜索词是整句/多词短语**：IMAP 把整个 `query` 作为带引号短语分别搜 FROM/SUBJECT/BODY；非连续词可能不命中。聊天规划器已要求短字面词，但仍可能给出多词。
6. **IMAP `CHARSET UTF-8` 兼容性**：代码对所有搜索都发送 `CHARSET UTF-8`，没有按 capability 回退 ASCII。若服务器不支持 UTF-8 SEARCH，英文 TestFlight 也可能直接 BAD 失败；这是现有实现的潜在兼容风险，本次按要求只报告、未改。
7. **附件内容不参与搜索**：IMAP BODY 与 Graph 全文都不保证搜附件内的文字。

建议（未实施，供后续排期）：对超大 IMAP 邮箱把 BODY 条件从每页默认搜索中降级或增加日期/文件夹筛选；对 `CHARSET UTF-8` 增加 capability 探测与 ASCII 回退；chat 范围允许用户显式选择任意子文件夹/Junk。

## 5. 交付清单 / 需要其他线程配合

- 已改：`external-microsoft.ts` 全文搜索、分页/身份校验、递归文件夹与预算。
- 已改：`qa-microsoft-tests.ts` 新增 60+ 项 Microsoft 搜索/文件夹断言。
- 已改：`qa-external-tests.ts` 的 Microsoft 文件夹夹具补 `childFolderCount: 0`（递归校验所需的最小兼容改动）。
- 未改：`external-imap.ts`、`mail-chat-source.ts`、`mail-chat-folders.ts`、UI、core/runtime。
- 待配合：
  - 主线程：`folders()` 现在默认递归，UI 若假设“根目录列表”需确认；可使用运行时 `parentId`/`depth` 做层级展示；`too-large` 目录截断错误应显示给用户，不要当成空目录。
  - 子代理：确认 chat 的 folder 策略是否需要把递归子文件夹/Junk 纳入（当前仍只自动查收件箱/归档/回收箱）。
  - 任何调用方：带 `cursor` 调 `list()` 时必须同时传同一个 `query`（`external-ui.tsx` 当前已这样做），否则会按新契约失败关闭。
