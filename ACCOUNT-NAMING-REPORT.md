# 账号命名 / 重命名报告（2026-11-29）

## 需求
用户选择“两者都要”：为账户添加显示名 / 重命名能力。
- 其他邮箱（IMAP / 微软）：可修改已连接账户的显示名。
- Seek Mail 主邮箱：可设置“本机显示名”。

## 实现

### 1. 外部邮箱（本机 Keychain 账户）
- `external-store.ts`：新增 `rename(id, name)`。仅改 `account.name`，经 `validateAccount` 归一化（去首尾空白、上限 100、拒绝换行），**保留 secret、epoch、fingerprint**；未知 id 抛 `auth` 错误。不清缓存、不动发送待核对锁（指纹仅取 provider+address）。
- `external-ui.tsx`：新增 `AccountNameEditor`，在“其他邮箱账户”每个账户的管理区提供“显示名称”输入 + “保存名称”，保存后 `reload()` 刷新列表；顶部账户链接与收件箱标题随之更新。

### 2. Seek Mail 主邮箱（本机显示名，不同步服务器）
官方 `PUT /mailboxes/{id}/settings` 只声明 object、无字段定义与更新语义（见 api-contract-audit.md），因此**不向服务器写入别名**，改为本地显示名：
- 新模块 `mailbox-labels.ts`：Storage 键 `seek-mail.mailbox-labels.v1`，保存 `{ "邮箱id": "显示名" }`。提供纯函数 `parseMailboxLabels / withMailboxLabel / mailboxNameFromLabels` 与存储封装 `getMailboxName / mailboxDisplayName / setMailboxLabel`。显示名去空白、上限 100、去换行；空值删除条目即回退到服务器别名。模块级缓存避免逐封邮件重复读取。
- `management.tsx`：`MailboxManagementView` 每个邮箱新增 `MailboxNameEditor`（“本机显示名（可选）” + 保存，注明“仅保存在本设备，不会修改或同步服务器别名”）；列表与详情改用 `mailboxDisplayName`，详情新增“服务器别名”一行显示真实值。
- 展示接入：`aggregate-inbox.ts`（`seekUnified` 与 `buildAggregateSources` 的 accountLabel）、`unified-ui.tsx`（侧栏 accountOptions、发件账户选择器）、`spark-settings.tsx`（“邮箱账户”面板 Seek 列表与首行摘要）、`classic-ui.tsx`（经典界面邮箱 Picker）。

## 验证（本轮实跑）
- 新增 `qa-name-tests.ts`：**18 项通过**（rename 去空白/列表生效/保留 epoch+凭据+指纹+其它字段/清空/未知 id 抛错/拒绝换行；标签解析、优先级、回落、清空、100 上限、去换行）。`liveNetworkRequests=0 keychainAccesses=0 storageAccesses=0`。
- 回归：`qa-external-tests.ts` **89**、`qa-unified-inbox-tests.ts` **14**、`qa-unified-inbox-folder-tests.ts` **16**、`qa-spark-ui-tests.ts` **71**、`qa-spark-settings-check.tsx` loaded=true、`qa-external-ui-check.tsx` loaded=true。
- 上述导入链覆盖全部改动文件（`qa-spark-settings-check` 同时 import `unified-ui` App 与 `spark-settings`，后者连带 `external-ui` / `classic-ui` / `management`）。

## 限制
- 全项目 TypeScript 诊断仍无法执行：读取共享 `.npm-store/postal-mime/4.2.1` 被系统权限阻断（既有问题，与本次代码无关）。仅能做运行时离线断言与导入冒烟。
- Seek 显示名仅本机有效，不修改服务器别名、不跨设备同步；服务器别名仍在邮箱详情“服务器别名”中显示。
- 未在真机做视觉验收截图；本轮为离线断言 + 导入冒烟。
