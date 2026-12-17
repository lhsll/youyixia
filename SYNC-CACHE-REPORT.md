# Seek Mail 同步与加密缓存收尾

日期：2026-11-29。续作会话：0F4081D5-D816-4E96-B423-453A8B783A11。

## 交付结论

上轮未成功写入的 ExternalMailService 账户绑定已补齐，外部正文持久缓存不再因缺少 accountId 被拒绝。同步、缓存、搜索与设置基础链路已完成本轮离线回归；**不代表原始需求中的推送、完整协议扩展、附件分部读取或真实性能全部完成**。未运行正常 App 入口，未访问真实邮箱、生产缓存、真实 Keychain 或 Storage。

## 本轮实际修复

1. **服务层绑定来源**：get/list/sync/flags 回读统一验证 account、folder、message identity，再由服务绑定 accountId。持久正文命中必须明确匹配账户；跨账户同 opaque ID 不共享缓存。附件也拒绝无绑定或另一账户的邮件。凭据 epoch 改变、删除/写入或缓存清除后，读取在返回前复核，不显示迟到结果。
2. **桥接清理并发**：去掉“迟到 put 完成后再 clearScope”的破坏性清理，改为原生串行队列内 isCurrent 守卫、每账户清理 barrier、全局 clear barrier。清理失败时阻断该作用域读写，成功重试后释放；新一代数据不会被旧写入的后置清理抹掉。初始化 single-flight，初始化前排队的失效清理先执行再开放缓存。
3. **关联删除**：服务商 tombstone 同时删除对应头、正文与独立附件。附件键改为 JSON tuple，兼容清理旧格式。reset 只清当前文件夹及其检查点，不再清掉同账户其它文件夹。Graph 同 ID upsert 会丢弃旧正文/附件，再保存新头与 checkpoint；reset 同页重加的 key 不再回传为删除 key。
4. **IMAP 游标重建**：首次同步分页期间 UIDVALIDITY 改变也会重新建队列，避免旧游标在磁盘中永远报错卡住。checkpoint 仍只在该批队列完成后推进，正文仍使用只读 EXAMINE + BODY.PEEK。
5. **Graph 容错**：首次全量快照明确 reset；后续分页不重复清空。失效链接 410/404 一次返回重建游标，不自动请求重试。partial delta 条目在补读邮件头前消失时转为 tombstone。delta links 限制固定源/文件夹/delta 路径、长度、参数数量/重复参数和头部字段，拒绝 body/attachment 展开。
6. **配额预检**：若即使清空所有可回收正文/附件也无法容纳新记录，在任何淘汰前拒绝，避免超大失败写入先清空已有缓存。
7. **账户编辑**：save 同时按 id 和 mailbox fingerprint 查找；相同 id 改地址/端点替换旧条目并轮换 epoch，而非生成重复 id 使整库下次读取失败。若与另一个账户 fingerprint 冲突，写入前拒绝。
8. **密钥故障恢复**：保留缺失/畸形/不可访问密钥的 fail-closed。用户在设置明确确认“清除本地缓存”或“关闭并清除”时，未打开的缓存可先删除专属缓存目录，再删除专属缓存密钥；文件删除未确认时不销毁唯一密钥，任何一步未确认都不报成功。恢复后重新运行脚本重建，不会触及 API Key、外部账户凭据或服务器邮件。测试只验证注入 IO 的顺序和失败边界，没有真正删除用户缓存或密钥。
9. **Seek 缓存世代**：60 秒内存正文缓存的 namespace 纳入持久缓存 generation，防止清除本地缓存后仍从旧内存读出。正文/附件缓存写入后再次核对凭据与世代。
10. **类型与说明**：修复原有 Buffer/SharedArrayBuffer 测试夹具、截图 ref 可空类型、颜色字面量丢失、自定义 listStyle 与原生公共 JSX 属性冲突，以及预览别名可空问题。自定义属性改为 inboxListStyle，原有视觉值和布局未重设计。README 与外部账户隐私说明已改成实际加密缓存行为，历史报告保留并明确以本报告为新口径。

主要文件：external-service.ts、external-store.ts、mail-cache-bridge.ts、encrypted-mail-cache.ts、mail-cache-recovery.ts、external-imap.ts、external-microsoft.ts、api.ts。新边界测试 qa-cache-isolation-tests.ts；协议/服务/容量原用例有增补。

## 最终验证

本轮最后成功工具输出汇总：**20 套运行测试，805 项断言通过**；另 **55 项 Python 静态导航契约**通过。计数是断言，不是 805 个独立用户场景，也不是单一总 runner。逐套计数见 SYNC-CACHE-VALIDATION.json。

新增/重点结果：
- qa-cache-isolation-tests.ts：42；覆盖账户碰撞、无绑定/错绑定、并发正文合并、清理失败屏障、迟到 put 不删新数据、tombstone 清理两种附件键、文件夹 reset 隔离、Graph 同 ID 内容失效、同 id 编辑、显式缓存恢复失败顺序。
- qa-cache-service-tests.ts：13；第二次正文命中不再请求模拟服务商、正文持久副本剔除附件字节、强制重载、删除、账户替换与移除。
- qa-encrypted-cache-tests.ts：30；原生 SQLite + FTS5、AES-GCM/AAD 隔离、保留期、附件 LRU、不可容纳写入不破坏已有数据、主数据库分配页上限。
- qa-sync-protocol-tests.ts：47；CONDSTORE、头部分页、checkpoint、UIDVALIDITY 初始/中途重建、Graph delta/tombstone/partial/404/410/链接校验。
- qa-cache-disk-probe.ts：6；自己的合成临时 SQLite 落盘扫描未见合成邮件/原始标识明文，第二实例可解密，清除有效，临时目录已删除。不是跨进程重启测试。
- 其它 15 套含原有 Seek/HTTP/响应、外部 IMAP/SMTP/Microsoft、附件导出、聚合、预算、阅读器与展示逻辑测试，共 667 项运行断言，全部无真实邮件或账号 I/O。

### 类型检查口径

原工程 get_typescript_diagnostics 仍因共享 .npm-store/postal-mime/4.2.1 读取权限阻断；按单文件过滤也不能绕过。

本轮将**全部 98 份原始 TS/TSX 源码逐字复制**到临时脚本工程，不复制 package.json 与 package-lock.scripting.json；使用同一原生 SDK 执行项目级 diagnostics，修复后 **0 诊断**。镜像从未运行。最终逐文件比对差异为空，源码聚合 SHA-256：`227e6f1c918430b4bc37a69c2a7149d4cd5b7a9f4873d6e7e35675d2e8aefafd`。摘要计算规则见 JSON。

这证明源码镜像的类型兼容，不证明原工程 npm 包完整解析/权限已修复；运行测试实际使用原项目已安装模块。不可把它表述成“原工程含依赖全量类型检查通过”。临时类型检查工程在记录证据后移除，不留额外用户入口。

## 当前能力与限制

- 缓存默认 256 MiB，正文 30 天，设置可调。加密的是邮件记录，不是 SQLCipher 全库：kind、记录长度、访问时间及 schema 等元数据仍可见；scope/id 为 keyed hashes。FTS5 明文仅在内存，32 MiB 是索引文本估算预算，非完整 JS/SQLite 堆硬上限。
- SQLite max_page_count 约束主数据库已分配页；有逻辑预留与 payload 预算，不把 journal、临时 OS 缓冲等所有额外文件/内存宣称为精确总空间硬上限。
- 头部不会自动按 LRU 淘汰；正文最近 N 天/星标/**已读**按用户原要求保留，但空间压力仍可先淘汰附件再淘汰正文。离线缓存只覆盖已经同步/读过且成功缓存的内容，不是全邮箱离线镜像。
- IMAP 每轮仍读取完整 UID inventory（最多 50,000），再优先最近 30 天取头，每批 20；有 CONDSTORE 才可减少变更头读取，无 QRESYNC。Graph 全量快照不承诺 30 天优先。Seek 官方 offset 列表不是增量 API。
- 回填仅聚合收件箱前台空闲、未阅读/搜索/侧栏/错误时运行：2 秒一轮，最多 10 页/本轮。它不是 iOS 后台任务；每账户上限 2 个和全局 4 个是任务预算，不是同邮箱按 UID 分区并行拉取。
- 未实现 APNs/FCM、后台常驻 IMAP IDLE、Gmail API history、完整 QRESYNC、UID 范围多连接批拉、IMAP BODYSTRUCTURE/附件分部懒下载。IMAP 打开正文仍读整封 MIME，附件按需缓存不等于按 MIME part 下载。Graph 附件导出仍未实现。
- 账户 save/remove 是同步 Keychain API，持久缓存失效即时生效，但物理加密记录清理异步排队；进程在清理完成前被杀仍可能留有不可由该已移除 epoch 正常访问的密文。没有承诺移除账户即所有底层存储字节即时安全擦除；可明确清除本地缓存。
- 没有真实邮箱端到端/登录持久化复测、真实性能基准、跨进程重启、真实密钥丢失恢复、真实 Files 面板操作或本轮 UI 原生截图验收。原有 Gmail 连接/跨运行存储问题未据此判定解决。不放宽 TLS、不清真实账户、不自动重试登录。
- 本轮不改现有发送锁、SMTP DATA 不确定结果保护、TLS 证书检查、远程图安全策略。关闭/清除缓存仍须用户在原生设置确认，测试没有执行用户确认动作。

## 使用提示

完全退出旧的 Seek Mail 页面再从脚本入口重开；在“设置 → 同步与本地缓存”调整容量/天数。普通启动可能读取已有账户并联网，不应为了离线验收直接运行正常入口。若缓存密钥故障，确认只清除离线副本后，再重新运行脚本重建；不会恢复已经不可解密的旧副本。
