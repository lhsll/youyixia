# Seek Mail · OpenAPI 契约核对（组件 schema / 附件 / 邮箱设置）

首次核对：2026-11-28 01:34（UTC+08:00）；续做阶段重新只读核对：2026-11-28（下文第 7 节覆盖旧的产品处置结论）。
来源：`https://seek.li/api/openapi.json`，OpenAPI 3.0.0，NodeSeek Mail API v1.0.0，`servers: /openapi/v1`，全局 `BearerAuth`（`sk_live_...`）。
方法：浏览器已登录 session 内直接 `fetch()` 原始 JSON 并结构化解析；未使用 API Key，未读取任何真实邮件。

> 注意：把 openapi.json 当网页渲染时中文描述会变成乱码（页面按错误编码解码字节）。字段名、类型、required 不受影响。要引用描述必须用 `fetch(...).text()` 取原文。

## 1. 组件 schema 清单（17 个）

| schema | 属性数 | required | nullable 字段 |
|---|---|---|---|
| Error | 1 | 无 | — |
| Pagination | 3 | 无 | — |
| Mailbox | 17 | 无 | alias |
| MailboxReleaseHold | 10 | 无 | orgId, lastFailedAt |
| Mail | 41 | 无 | originalOwnerId, folderId, pendingAt, snoozedUntil, remindAt, forwardDeleteAt, aiScore, aiAuditResult, aiAuditedAt, scoreDetails |
| UnreadMail | 8 | id, mailboxId, mailboxAddress, fromAddress, fromName, subject, receivedAt | — |
| MailAuthInfo | 9 | 无 | — |
| AuthResult | 3 | 无 | — |
| SentMail | 28 | 无 | sendChannelId, sendChannelName, sendOutboundIp, sendAttempts, nextRetryAt, cancelWindowUntil, scheduledAt |
| Folder | 9 | 无 | — |
| Tag | 6 | 无 | — |
| Contact | 8 | 无 | lastContactAt |
| Filter | 8 | 无 | — |
| Signature | 9 | 无 | mailboxId |
| Attachment | 9 | 无 | — |
| StorageUsage | 8 | 无 | — |
| Quota | 2（storage, mailboxes 内联对象） | 无 | — |

结论：**只有 `UnreadMail` 声明了 required**。其余 schema 的字段一律按「可能缺省」处理，运行时校验不能依赖 required。

### 关键 schema 字段（原文）
- `Mailbox`: id, address, alias, domainId, ownerId, isReserved, doNotDisturb, archiveCount, archiveLimit, clientAccessAdmin, clientAccessUser, sendDisabled, forwardTo, forwardKeepCopy, forwardDeleteDays, status, createdAt
- `Mail`: id, mailboxId, originalOwnerId, folderId, fromAddress, fromName, toAddress, subject, bodyText, bodyHtml, messageId, inReplyTo, threadId, isRead, isFlagged, hasAttachments, isPinned, importance, status, spamReason, pendingAt, snoozedUntil, remindAt, forwardDeleteAt, receivedAt, createdAt, size, spamScore, authScore, ruleScore, aiScore, aiAuditStatus, aiAuditResult, aiAuditedAt, scoreDetails, tags[], listUnsubscribe, listUnsubscribePost, listId, precedence, authInfo
- `Attachment`: id(int64), mailId, filename, contentType, size, isInline, contentId, index(int), createdAt
- `Error`: `error: { code: string, message: string }`（这两个在内层声明 required；外层 `error` 本身未标 required）
- `Pagination`: total, limit, offset（**无 hasMore**）

### 错误信封实测
未带 Key 请求 `GET /openapi/v1/mailboxes` → `401`，`application/json; charset=utf-8`：

```json
{"error":{"code":"UNAUTHORIZED","message":"缺少或格式错误的 API Key"}}
```

即 `code` 为大写下划线常量，`message` 可直接展示。客户端目前不读错误正文的策略与此不冲突，但「权限不足」只能靠 403 状态推断。

## 2. 附件上传契约 —— 无法端到端实现（阻塞项）

`POST /upload/attachment`（operationId `uploadAttachment`）

- 请求：`multipart/form-data`，只有一个字段 `file`（`string/binary`），required。
- 响应：`200` **完全没有 content/schema**；另有 `400 Error`。
- 未声明 401 / 403 / 413 / 429。
- 权限：描述写「需要 attachment:write」，但 OpenAPI 的 securitySchemes 只声明了 `BearerAuth`，**没有任何 scope 列表**，scope 名仅存在于中文描述里，无法静态校验。

关键问题：
1. `200` 没有响应体定义 → 上传成功后返回什么（附件 ID？token？URL？）没有契约依据。
2. `POST /send` 的请求体只有 `mailboxId, to, cc, bcc, subject, bodyText, bodyHtml`，**没有 attachments/attachmentIds 字段**；对全部写操作请求体做过扫描，无任何 attachments 字段。
3. 因此「上传 → 发信携带附件」这一链路在公开规范里是断的，无法在不猜测字段的前提下实现。

## 3. 附件下载 / 列表契约（可实现，但需独立的二进制通道）

- `GET /mails/{id}/attachments` → `{ data: Attachment[] }`，权限 `attachment:read`（已实现）。
- `GET /mails/{id}/attachments/{index}`：
  - 路径参数是 **`index`（integer，附件序号）**，不是 `Attachment.id`；应以列表里的 `index` 为准。
  - `200` 返回 `application/octet-stream` 二进制；`404 Error`。
  - 未声明 `Content-Disposition` / `Content-Length` / 文件名 → 保存文件名只能取附件列表的 `filename`。
- 首轮 `request()` 只走 JSON；续做已新增独立 `requestBinary()` 原生 Data 流、超时/重定向拒绝、25 MiB 上限和 MIME/大小核对，不再受这一实现阻塞。

## 4. 邮箱配置契约 —— 字段未定义（阻塞项）

`PUT /mailboxes/{id}/settings`（operationId `updateMailboxSettings`）

- 请求体：`application/json`，schema 仅为 `{ type: object, description: "邮箱设置字段" }`，**properties 为空数组，无 required，无 additionalProperties 说明**。
- 响应：`200`（无 body）、`404 Error`；未声明 400/401/403/409。
- 权限描述：`mailbox:write`。

可由 `Mailbox` 响应推测的候选可写字段：alias、doNotDisturb、forwardTo、forwardKeepCopy、forwardDeleteDays、sendDisabled、clientAccessAdmin、clientAccessUser（status 更像服务端状态）。但属性名、类型、部分更新语义（整体替换还是 merge）、`null` 清除方式全都没有定义。

结论：**不实现邮箱设置写入**。若将来要加，最小可行是先只读写回同值做幂等探测，并以 400/403 明确报错后再定字段——需要用户授权做真实写测试。

其他邮箱相关契约确认：
- `POST /mailboxes` 只需 `address`，成功 `201`。
- `DELETE /mailboxes/{id}` 是「申请释放」，`202` 返回 `{ data: { releaseAfter, mailbox: MailboxReleaseHold } }`，另有 404/409。续做阶段已提供双重确认的释放/恢复入口。
- `GET /mailboxes/{id}/mails` 已标 `deprecated: true`，描述明确「路径 id 不作为筛选条件」，应继续使用 `/mails?mailbox_id=`。

## 5. 其他契约观察

- 所有操作 `security: inherit`（全局 BearerAuth），**没有任何 per-operation scopes**；403/401 在 `/mails`、`/mails/unread` 有定义，上传/设置/发信等路径未定义 → 错误码映射只能按状态码兜底。
- 写操作多处 `200` 无 body（send/read/flag/folder/tags/upload/settings），空响应按成功处理是唯一合理策略。
- `/mails/unread` 使用 `{data, page:{limit, hasMore, nextCursor}}` + `after_id`，与 `/mails` 的 `{data, pagination:{total,limit,offset}}` 形状不同；描述强调刷新时不带 `after_id`，增量分页各页保持同一 `after_id`，处理完所有页后再保存第一页最大 ID。
- `GET /mails/{id}/raw` 返回 RFC 2822 原文（同样需要二进制/文本独立通道）。

## 6. 首轮处置结论（历史记录，已由第 7 节更新）

| 能力 | 状态 | 依据 |
|---|---|---|
| 附件列表 | 已实现 | 契约完整 |
| 附件下载 | 不实现 | 需二进制通道；文件名/长度未声明（可做，但要单独设计） |
| 附件上传 | 不实现 | 200 无响应定义；`/send` 无附件字段 → 链路断裂 |
| 邮箱设置写入 | 不实现 | 请求体字段未定义 |
| 邮箱创建/释放 | 不实现 | 不在产品范围 |

复核条件：官方 openapi.json 变更（比对 `info.version`、原文字符数 58,319 或 UTF-8 字节数 64,287；首次将字符数误记成字节数，已校正），或文档站新增附件/设置章节。

## 7. 续做核对与当前实施结果

### 来源与范围

用户完成官方文档安全检查后，在授权浏览器标签页上 `fetch('/api/openapi.json')` 读取原始文本并结构化解析；只读文档，不提取 cookie/token、不读私人邮件、不发服务器写请求。OpenAPI 3.0.0、API v1.0.0；原文字符数 58,319、UTF-8 字节数 64,287。无凭据 curl 请求返回 468，未尝试绕过安全检查。

### 已重新逐字段确认（不是推测）

| 端点 | 契约关键点 |
|---|---|
| `POST /mailboxes/check` | `address` 在 query 中必填（不是 JSON body） |
| `POST /mailboxes` | JSON `{address}`，201 `{data:Mailbox}` |
| `GET /mailboxes/{id}` | id 为邮箱 ID，200 `{data:Mailbox}` |
| `GET /mailbox-release-holds` | data 为保留记录数组，含 pagination |
| `POST /mailbox-release-holds/{id}/restore` | path `id` 的描述明确为「邮箱 ID」，不是 hold 记录 ID |
| `PUT /mails/{id}/folder` | body `{folderId}`；`folderId` 明确 nullable，描述为「null 表示移回收件箱」 |
| `POST /mails/{id}/tags` | body 必填 `{tagId}` |
| `DELETE /mails/{id}/tags/{tagId}` | 邮件 ID 与标签 ID 均在 path |
| `DELETE /mails/{id}` | mail:manage，200 无定义 body；规范没承诺可恢复 |
| `GET /mails` | query `mailbox_id,folder,folder_id,tag_id,search,limit,offset`；folder 描述枚举 inbox/sent/trash/spam |
| `GET /contacts` | 搜索 query 名 `q`，可传 `limit` |
| `POST /contacts` | body 必填 email，可选 name |
| `PUT /contacts/{id}` | 可选 email/name，200 无 body |
| `/folders` | GET 数组；POST 必填 name、可选 color/icon；PUT `/folders/{id}` name/color/icon；DELETE 同 path |
| `/tags` | GET 数组；POST 必填 name、可选 color；PUT `/tags/{id}` name/color；DELETE 同 path |
| `/filters` | GET 数组；POST 必填 name/conditions/actions、可选 priority/isActive（默认 true）；PUT 同字段可选；DELETE `/{id}` |
| `/signatures` | GET 数组；POST 必填 name/contentText、可选 contentHtml/isDefault/mailboxId；PUT 同字段可选；DELETE `/{id}` |
| `/storage`、`/quotas` | storage:read；字段与 StorageUsage/Quota types 一致 |
| `/mails/unread` | cursor 由 nextCursor 传下页；after_id 是可选增量阈值；本客户端不带 after_id 全量刷新 |

### 本轮修正与保留限制

- `Signature` **响应**的 mailboxId nullable，不代表**请求**可以传 null；POST/PUT 请求没声明 nullable，现不指定时省略，界面不会声称可以解除已有绑定。
- 文件夹/标签、联系人、规则、签名的创建/更新/删除已接通。过滤规则 conditions/actions 没有内部字段定义，客户端只提供原始 JSON 对象编辑，不解释其动作；新建默认 `isActive:false`，对启用状态规则保存会确认自动化影响。
- 移动和标签操作写后 `getMail` 回读，并核对 folderId/tags 与目标一致，不用过时 props 乐观覆盖。
- 附件下载已实现独立 `response.dataStream` → 原生 Data，不把 JSON 当字节；严格 MIME、列表大小及 25 MiB 单文件保护；文件名仅从附件列表取并净化。
- 附件独立上传已实现官方唯一的 multipart `file` 字段，只按 HTTP 成功处理，不读取或虚构附件 ID/URL。真实上传必须确认，不附加到发送邮件。
- **仍不可实现**：上传—发信附件关联、邮箱设置字段修改。send/upload/settings 的缺口未发生变化。
- API 错误只显示固定文案，不回显服务端正文。409 作为明确冲突、413 作为明确超限，避免把这些确定失败误当作未知写结果。
- 以上第7节为文档/离线阶段历史，当时未验证真实鉴权。后续真实只读验证见第8节；写操作/送达仍不能称为端到端通过。

## 8. 真实 API 响应差异（2026-11-28）

使用 Seek Mail 原项目 Keychain 已存真实 API Key，固定官方 API、禁止重定向、只发 GET；不提取浏览器凭据。详细执行和安全统计见 `LIVE-TEST-REPORT.md`。

- 空列表不总是 `[]`：空搜索、spam/trash、标签筛选、folders/filters 等实测 `{data:null}`（邮件列表仍有正常pagination）。新增列表专用 `normalizeListResponse()` 显式归一化并返回新信封；所有10个列表函数复用。缺失data、畸形项目或分页仍拒绝；实体/写入的 `expectData()` 不改。
- `GET /mails/{id}` 现网为 `{data:{mail:{id,mailboxId,bodyText,bodyHtml,isRead,...},tags:...}}`。新增 `normalizeMailResponse()` 接受规范扁平形式及现网嵌套形式、校验身份、整理tags，不再把包装对象当邮件。该修复也覆盖写后getMail回读解析，但真实整理写操作没有测试。
- 空 `/mailbox-release-holds` 返回 `data:[]` 与 `pagination:{total:0,limit:0,offset:0}`，已允许明确全空的零limit组合；其它不一致分页仍拒绝。
- `GET /mailboxes/{id}` 实测仍是扁平 `data:Mailbox`，不做猜测性mailbox解包。
- 最终一轮21GET：20项200且断言通过；配额429后停止；自定义文件夹无样本跳过。此前配额200并结构通过，另一次folders25秒超时已记录，不抹去失败证据。
- 新增43项纯响应解析离线回归；全项目TypeScript 0错误。无写请求、无附件二进制下载、无新的私人富文本截图；权限拒绝/上传/发信送达等仍待专门授权验证。

## 9. 归档契约再次核对（2026-12-07）

用户提供 `https://seek.li/manage/developer/docs#description/introduction` 后，等待站点正常完成安全检查，只读访问文档页面及其 `/api/openapi.json`。OpenAPI 3.0.0、API v1.0.0、33 个 paths，原文仍为 58,319 字符；已逐项核对所有公开操作和 JSON 写请求字段。未读取 Bearer Token、Keychain、真实邮件/文件夹列表，也未发任何服务器写请求。

- **服务端存在归档状态**：`Mail.status` 描述明确含 `active/pending_delete/archived/spam/snoozed`；`Mailbox.archiveCount/archiveLimit` 也描述归档数/上限。因此不能把“公开 API 未定义归档写操作”扩大成“Seek 没有归档功能”。
- **公开文档未提供设置归档状态的接口**：没有 `/mails/{id}/archive`、`/mails/{id}/status` 或其他明确写入 `archived` 的操作。schema 的返回状态不等于可写字段，不能猜测私有路径或用 read=true 冒充归档。
- **有官方文件夹移动替代方案**：`GET /folders` 返回自定义文件夹，`POST /folders` 可创建（name 必填）；`PUT /mails/{id}/folder` 以 `{folderId: number}` 移动，`null` 表示移回收件箱。将邮件移入用户明确选定的“归档”自定义文件夹是受支持的整理方案，但不等价于把 `Mail.status` 设置为 `archived`，也不承诺计入服务端 archiveCount。
- 在本节文档核对时仅提出方案，未修改生产行为或操作真实服务器。随后用户已在卡片中明确选择「改为移入“归档”自定义文件夹」，实施结果见下节。

## 10. 用户确认的自定义归档文件夹方案（2026-12-07）

- 用户确认：采用唯一名为“归档”的自定义文件夹；不存在时首次动作先确认创建，不把标为已读冒充归档，也不猜测服务端 archived 写路径。
- 聚合右滑、长按及详情中的同一归档动作已统一接入官方 `listFolders/createFolder/moveMailToFolder/getMail` 链路。源邮箱、源文件夹、目标唯一 ID 在创建前/移动前核对，移动后强制回读确认原 mailboxId/id 和目标 folderId。
- 准备、确认和已提交状态分离：准备保留可见 header，真正弹窗期间才独占确认；取消无 POST/PUT，未成功不报成功。创建未知、响应畸形或无法验证时安全停止，不自动重复创建或移动。
- 不改变 `isRead/isFlagged`，不写 `status=archived`，不承诺计入 archiveCount。文件夹属于 Seek 账号而非单个 mailbox，多个邮箱共享凭据级解析器；跨进程/其他客户端并发不具备服务端原子唯一保证，同名歧义会停止。
- 该实现仅做离线注入 I/O/静态接线及合成界面挂载验证，真实 `POST /folders` 响应包装、实际移动回读和权限范围未联测。没有创建真实文件夹或移动/删除真实邮件。完整测试与保留边界见 `SEEK-ARCHIVE-FOLDER-REPORT.md`。
