# Seek Mail · 五项 IMAP 改进离线收尾

日期：2026-12-07（Asia/Shanghai）。这是当前合并验收口径；`IMAP-WINDOW-ID-REPORT.md`、`PROVIDER-PRESETS-SOURCES.md` 的早期测试数、排除文件和待办属于历史阶段。

## 结论与边界

五项已有实现已合并核对，补齐普通文件夹列表／搜索有界化、同步极限测试、Junk 取消与过期摘要守卫，并修正一处测试夹具。**这是离线源码／协议验收，不是真实邮箱或原生触控验收。** 本轮未运行普通联网入口，未连接真实邮箱、修改真实账户配置、清理缓存、发送／移动／删除／标记真实邮件；没有发布或安装依赖。

## 1. 大邮箱：聚合同步与普通列表都不拉全清单

### 聚合同步（承接既有窗口实现）
- 冷启动、旧检查点、无可信 CONDSTORE／MODSEQ 时，`EXAMINE` 读取 `EXISTS`，首屏 30、续页最多 150 封。
- 新 UID 探测先取最大 UID；值跨度超过 10,000 直接转窗口，不发送无界 `UID x:*` 搜索。
- 续页以已投递 UID 重锚，EXPUNGE 只造成保守重叠；四个锚点全部失效时重启最新有界窗口，不凭序号偏移漏读。
- 回填完成前不推进检查点；可信 MODSEQ 冻结在快照起点，下一次 CHANGEDSINCE 能补上回填中途的已读变化。
- 本次新增真实触发全锚点失效的测试，以及 UID 接近／等于 `4294967295` 的测试；没有 `high+1` 溢出命令。

### 普通文件夹与服务端搜索（本次补齐）
- `external-imap.ts` 的 `search()` 不再执行全邮箱 `UID SEARCH ... ALL` 后截页。无关键词只查询末尾一页大小的**序号范围**，再按匹配 UID 取头部。
- 有关键词仍保留服务端 SUBJECT/BODY 搜索，但每条 SEARCH 限制为 10,000 个序号，每次最多四段；必要时额外用最多四个序号探测边界。最坏 10,000 个 32 位 UID 的回复行仍低于原 256 KiB 上限。
- 稀疏搜索可以返回空 items + nextCursor；意味着本轮预算内没有匹配，不代表整个邮箱没有结果。现有「加载更多」可继续向更老范围搜索。
- 匹配超过一页时按最末**已投递匹配**重锚，而不是按整个搜索分段的底部推进，防止漏掉本段余下匹配。
- 新游标绑定账户 ID、凭据 epoch、文件夹和有效搜索词的 SHA-256 摘要，不存原搜索词；UIDVALIDITY 变化要求刷新。旧 `validity:uid` 游标仍能继续，但没有来源绑定信息，不能跨账户／文件夹／条件复用。
- 每次响应只返回邮件头，不读完整 MIME，不改变旗标，不报未经核对的删除。

## 2. IMAP ID 与账户预设

- 固定 name/version/vendor，不附带地址、设备名、主机或路径。支持 ID 的服务器登录前后发送；网易本地主机后缀兼容路径即使未声明 ID 也发送。
- 只忽略语法明确的 tagged NO/BAD；畸形回复、网络错误、超时不吞。LOGIN／EXAMINE 上的 Unsafe Login 归为 auth，不由前台重试反复登录。
- 预设保持现有 provider 枚举与具体端点存储，不迁移真实账户。已覆盖网易、iCloud、Yahoo、Fastmail、Zoho、腾讯／阿里／飞书企业邮。
- iCloud 仅 IMAP 收信、强制只读、无 SMTP；客户端仍不支持 SMTP 587 STARTTLS。Zoho 区域仅预填，飞书不虚构固定主机，均以账户设置为准。官方参数来源保留在 `PROVIDER-PRESETS-SOURCES.md`。

## 3. 前台失败来源重试

- 聚合层 5／15／30 秒，最多三次额外空闲重读，只选择失败且可重试的来源；正常来源不重拉，手动刷新重置，旧代际结果不能重新上锁或重排定时器。
- 前台、首屏稳定、无阅读／侧栏／搜索／弹窗／确认／待处理动作时才执行。后台立即更新同步 ref，下一次读取前再次核对。
- 与单操作底层最多三次、1／2 秒退避分开；两层可能产生多次安全只读尝试，不是固定整体墙钟预算或无限后台任务。
- auth、证书、权限、协议、结果不明及写回调超时不重放。发送、标记、移动／删除、模糊 LOGIN 响应保持单次与原未知结果锁。

## 4. Junk：预算、取消、隔离与过期

- 刷新后空闲时 best-effort 扫描；服务层两分钟节流，最近 30 个邮件头，最多 5 个 30 分钟内的候选正文。
- IMAP 专用 `getForJunk` 只读 EXAMINE + BODYSTRUCTURE + 最多 128 KiB 编码文本，不退回普通 get／整封 MIME；附件、CID、结构不安全跳过。Graph 同样用专用有界文本读取。
- 服务端谎报 literal 长度在读前拒绝并淘汰连接；只对单封 too-large 跳过并继续，auth／protocol 等仍中止该轮。
- UI 的 scanned/in-flight 从账户 Set 改为带 token/runId 的 Map；旧轮次只能释放自己的标记，新刷新可等待服务层旧读取释放，不再被旧飞行标记永久跳过。
- 刷新用同步 hold，在首屏稳定前不抢跑；foreground、弹窗、确认、pending 动作、分页／重试锁均可取消后续巡检。后台取消会清除自己的扫描标记，下一次空闲可再试。
- 结果发布前检查最新失败来源，认证失败账户不会从 Junk 再触发登录；候选保留原账户／文件夹身份。
- 服务层清理过期内存摘要；展示层在回前台立即重算，有候选时每 60 秒只做本地过期重算，不产生 provider 请求。摘要不包含正文、附件或独立原始验证码字段；不移动、不标已读、不打开链接、不通知或自动复制。

## 5. 本次增量文件

生产代码仅三份：
- `external-imap.ts`：有界普通列表／服务端搜索，列表游标及安全校验。
- `external-service.ts`：Junk 节流缓存的过期摘要就地清理。
- `unified-ui.tsx`：Junk 运行代际、同步取消／加载守卫、失败来源过滤和过期展示。

测试：新增 `qa-imap-list-tests.ts`、`qa-junk-ui-guards.js`；扩展同步窗口、来源重试、Junk 服务测试；为 session/transient 夹具补标准 EXISTS；`qa-storage-repair-tests.ts` 改为显式 `contains = () => undefined`，避免默认参数把未知存在性变成 true。**没有执行真实存储修复**，生产 `external-store-repair.ts` 未改。

## 6. 运行与静态回归

本轮每套采用最后一次成功结果，重复运行不累加；部分基础套件早于后续仅 UI 守卫补丁，对应生产路径未再改变。完整任务 ID 在 `IMAP-FIVE-VALIDATION.json`。

| 离线运行套件 | 断言 |
| --- | ---: |
| qa-imap-list-tests.ts | 51 |
| qa-imap-incremental-tests.ts | 133 |
| qa-sync-protocol-tests.ts | 55 |
| qa-refresh-cursor-tests.ts | 9 |
| qa-imap-id-tests.ts | 23 |
| qa-imap-transient-tests.ts | 26 |
| qa-imap-session-tests.ts | 50 |
| qa-imap-junk-budget-tests.ts | 25 |
| qa-imap-budget-tests.ts | 18 |
| qa-imap-literal-tests.ts | 16 |
| qa-imap-bodystructure-tests.ts | 22 |
| qa-imap-compatibility-tests.ts | 69 |
| qa-provider-presets-tests.ts | 55 |
| qa-provider-migration-tests.ts | 30 |
| qa-storage-repair-tests.ts | 23 |
| qa-source-retry-tests.ts | 77 |
| qa-junk-scan-tests.ts | 42 |
| qa-mail-retry-tests.ts | 43 |
| qa-mail-retry-service-tests.ts | 26 |
| qa-smtp-budget-tests.ts | 14 |
| qa-external-tests.ts | 89 |
| qa-microsoft-tests.ts | 59 |
| qa-smart-actions-tests.ts | 143 |
| **23 套** | **1098** |

另有 `qa-junk-ui-guards.js` **38 项替身断言**通过：提取实际生产 Junk useEffect body，仅剥已知 TS 注解，覆盖后台取消再开、刷新旧 finally 不清新标记、同步阻挡、认证失败迟到结果。连同上表为 **24 套运行／1136 项断言**。该测试不挂载 UI，不模拟系统事件派发／触控；过期 junkItems memo 未在此 harness 执行，过期服务逻辑有动态测试、UI memo／定时器接线为静态核对。

`qa-source-retry-ui-contracts.py` 另有 **109 项静态契约**通过，不与运行断言相加，不代表原生 UI 行为已测。

所有 provider/TLS/SMTP/HTTP 端口均为合成替身，缓存测试只用内存 SQLite；未访问生产账户或生产缓存。UI 模块导入可能读取本机显示名偏好，不把套件自报的零 Storage 计数冒称为整个进程的原生 API 审计；没有写显示偏好、真实 Keychain 或账户配置。

### 保留首次失败，避免以 shell exit 0 掩盖

新增列表测试首次在 150 封续页处返回 `fixture did not settle inside virtual deadline`，此前只通过 5 项；shell 退出仍是 0。根因是夹具每个定时器仅排空 400 个 Promise turns，解析 150 份多段头部时提前推进虚拟时钟。只在该夹具实例增加微任务排空到 10,000 后完整 51 项通过。**生产 25s 空闲／120s 命令上限、256 KiB 协议行及响应字节预算均未放宽。** 这不是测试出的真实性能结论。

## 7. 类型核验与证据

- 原工程完整 diagnostics 仍被共享 `Documents/.npm-store/postal-mime/4.2.1` 的读取权限阻挡，不宣称原工程含 npm 依赖解析全量通过。
- 全部 **148 份 TS/TSX** 逐字复制到独立临时项目，仅不复制 package.json／lock；**未排除任何 TS/TSX 源文件**，包括此前被排除的预设测试。调用完整 `get_typescript_diagnostics(script_name=...)`，未传 file_path，**0 诊断**。
- 镜像从未运行；检查后可恢复地移出 scripts，归档到独立证据目录，不留下新的可运行入口。
- 合并摘要（按相对路径排序，路径 UTF-8 + NUL + 原始字节）：`21e97f68c2237e13e8ba75872edddea613fc75dd2078c737115183b019c0f976`。最终逐字比对无差异；JS/Python 单元测试不计入 148 份类型镜像。
- 证据目录：`Documents/scripting-agent/workspace/seek-mail-imap-five-20261207-0028/`，含生产 IMAP before 快照、逐文件 SHA-256、运行结果与可恢复类型镜像。

## 8. 保留限制与下一步

1. 无 CONDSTORE 时，窗口回填中途的旧旗标变化需之后重新访问窗口；删除只在显式已知 ID 核对范围内确认。每轮最多核对 5,000 个已知 UID，未核对项不删；不能宣称即时完整对账。
2. 新 UID 超大突发转窗口后，历史与检查点要靠续页完成；用户不续页，不代表历史已经全部同步。
3. 搜索分段预算会产生空页；全部列表锚点失效后可能多次有界重扫。若读取期间大量 EXPUNGE 导致边界也无法确认，会要求刷新，不猜测完成或删除。
4. 旧格式列表游标没有账户／搜索绑定；兼容仅适用于原来源原条件的显式续页。新游标有范围校验，但不是密码学认证令牌或访问控制。
5. CHANGEDSINCE 的超大旗标变更仍可能需要很多命令，每条命令有预算，不承诺整体恒定墙钟、峰值内存或真实耗时比例。
6. Junk 是保守候选巡检，不是垃圾邮件救回功能；带附件／CID／复杂 MIME 的验证码可能被跳过。过期展示最多有前台本地 60 秒重算间隔，不代表服务器验证码的真实有效期。
7. 没有真实网易／QQ／Gmail／iCloud／Graph 登录或垃圾箱样本联测；没有真实 TLS／网络切换／系统后台存活、通知、像素／触控／VoiceOver／FPS 验收。今后真实只读联测需单独确认账户和范围，任何服务器写操作仍另行确认。

加载更新：关闭旧 Seek Mail 页面，再从 Scripting 脚本列表重新运行。无需清缓存、重新绑定邮箱或重填授权码。
