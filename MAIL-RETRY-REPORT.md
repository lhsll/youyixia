# Gmail / Google Workspace NET_TIMEOUT 与安全重试

日期：2026-11-29。用户报告：邮箱服务器连接超时（NET_TIMEOUT），没有自动重试。

## 结论
已修复客户端缺少自动重试的路径；未重新登录真实 Gmail，未证明设备/网络/服务端导致的原始超时已消失。旧版需退出页面，从 Scripting 脚本列表重新运行 Seek Mail 才加载新代码。

## 实现
- `mail-network-retry.ts`：固定结构化 `MailTimeoutError`（仍是 `ExternalMailError` / `network`），只接受确定的连接、TLS 与空闲读取超时。最多三次尝试，1s / 2s 退避。耗尽保留固定 reason、attempts=3、retryable=false，防外层嵌套放大；不回显原生消息、主机、证书、地址或协议原文。
- `external-imap.ts`：在 socket、握手、读预算与写回调计时器出口附带结构化元数据；原单次文案和 25s idle / 120s absolute、字节上限不变。绝对读上限与写回调超时标不可重试；原生写回调 ETIMEDOUT 也不可重放；LOGIN 响应超时、结果不明时同样只提交一次凭据，不重开连接。
- `external-service.ts`：仅 IMAP 的 folders/list/syncHeaders/get/attachment opt in。每次重试核对会话 epoch；移除/重新保存凭据后不再重试。重试还检查原缓存 generation，避免 clear/invalidate 后旧同步重新取得新代并回填。正常同步自己的 tombstone/reset 不被误拒绝。正文 single-flight 继续共享同一重试链。
- `external-ui.tsx`：添加 IMAP 账户的验证显式包裹重试，显示尝试次数与等待状态；身份核对且未取消后只保存一次。允许取消，离开/取消后不开始下一次尝试。目录与列表传入页面/序号取消条件，防迟到结果回写。
- `imapAdapter.verify()` 默认仍为单次。明确的一次性 Gmail QA、只读 Gmail QA 直连 adapter，不触发新增重试。Microsoft Graph 与 Seek REST 未加该层重试。
- flags/STORE、move/MOVE、send/SMTP 等服务器写操作绝不重放。SMTP DATA 后不确定结果仍保留 pending 锁，TLS 严格校验不放宽。

## 明确限制
- 重试是按操作最多 3 次，不是后台常驻重连，也不是整体固定墙钟总预算。连接/认证/多个 IMAP 命令各有原预算；已用完 120s 绝对读预算不再重试。
- 只读重放可能重新认证并再次下载 MIME；IMAP 尚无分部附件，单封仍有 8 MiB 安全上限。不重试认证拒绝、证书、DNS、权限、协议、连接关闭/截断、过大响应或未知结果。
- 取消是“不再开下一次连接/拒收迟到结果”，不是立即 abort 已发出的 socket；退避计时器最多 2s 后检查取消并结束。共享正文读取仍由现有 single-flight/代际屏障管理，不增加按阅读页面即时关闭 socket 的能力。
- 不改变旧 Gmail 账户跨运行保存不一致的诊断状态；没有清除账户、真实密钥或缓存，没有触发真实 QA/主入口。

## 离线验证
最终各套结果（不把重复复跑叠加为新断言）：

| 套件 | 通过 |
|---|---:|
| qa-mail-retry-tests.ts | 43 |
| qa-mail-retry-service-tests.ts | 26 |
| qa-mail-connection-tests.ts | 58 |
| qa-imap-budget-tests.ts | 18 |
| qa-imap-literal-tests.ts | 16 |
| qa-smtp-budget-tests.ts | 14 |
| qa-external-tests.ts | 89 |
| qa-gmail-verify-once-tests.ts | 13 |
| qa-gmail-offline-tests.ts | 19 |
| qa-special-move-tests.ts | 95 |
| qa-cache-service-tests.ts | 13 |
| qa-sync-protocol-tests.ts | 47 |
| qa-keychain-compat-tests.ts | 38 |
| qa-unified-inbox-tests.ts | 14 |
| qa-attachment-export-tests.ts | 41 |
| qa-microsoft-tests.ts | 59 |
| **合计 16 套** | **603** |

全部使用假 TLS/HTTP、合成凭据、注入式内存账户存储；缓存测试仅独立内存 SQLite。真实网络、Keychain、Storage、SMTP 发送、生产缓存 DB 和真实 Files 面板均为 0。`qa-external-ui-check.tsx` 模块导入 loaded=true；未做本轮原生页面视觉验收。

第一次 external 运行在第 39 项旧 CID 正例失败：原夹具是 1×1 PNG，现行图片隐私规则明确阻止 ≤2×2 像素。测试改用已有合成 landscape 正例，生产图片规则没有修改，随后完整 89 项通过。没有掩盖生产失败。

## 类型检查
- 原工程完整 diagnostics 仍被 `.npm-store/postal-mime/4.2.1` 系统读取权限阻止，不能声称原工程 npm 依赖解析已成功。
- 最终全部 **111 份 TS/TSX** 逐字镜像到独立临时项目，省略 package.json / package-lock.scripting.json，使用同一 Scripting SDK；全镜像 **0 diagnostics**，源码比对 0 差异。
- 合并源码 SHA256（相对路径 + NUL + 原始字节，按路径排序）：`308d7a5261ef5681f4a0f73bf01c376e6240bb5c7f7ab8b675eefcc6c1044099`。
- 镜像仅用于检查、从未运行，完成后移到当前工作区 `seek-mail-retry-typecheck-source-20261129/`，不留新增脚本入口。未碰旧 `Seek Mail Sync Typecheck Temporary`。

机器可读摘要：`MAIL-RETRY-VALIDATION.json`。此验证不代表真实 Gmail 现场根因、跨运行持久化、真实送达或全部 UI 已验收。
