# 正文可见性、加载与统一底栏修复

> 后续同步/缓存续作已增加可关闭的加密磁盘正文与按需附件缓存，外部账户绑定已完成。本文“不落盘/外部不缓存”描述仅限当时这一轮；最新状态见 `SYNC-CACHE-REPORT.md`。正文与底栏视觉证据仍按本文的具体测试范围解读。

日期：2026-11-29（北京时间）。本轮未记录真实邮件正文、主题、地址、ID 或凭据。

## 已修改

- `mail-content.tsx`：`prepareRichHtml()` 返回经过白名单清洗的 HTML 及是否具有可显示内容；`sanitizeRichHtml()` 兼容保留。空/注释/样式/危险嵌入类 HTML 不再选择空白富文本视图。
- `SparkReader`：正文区提供直接的纯文本/富文本切换，不再只藏在更多菜单；空富文本自动回退到原生文字。加载状态/富文本/文字拥有不同 key。
- `RichMailBody`：WebView 明确获得最大可用宽度与 430pt 高度；稳定实例 key 和捕获实例的 dispose 逻辑保留。准备富文本期间先显示文字预览；固定宿主脚本只返回实际 DOM/viewport 可见性布尔，不执行邮件脚本、不返回正文。DOM 可读后即可展示，不等待远程图片全部下载；12秒后停止未完成的加载并保留文字回退。
- `mail-detail-cache.ts` / `api.ts`：仅 Seek 阅读路径 `getMailForReader()` 使用最多6封、60秒、内容预算4MiB的内存 LRU/TTL缓存，同一在途GET合并。预算按序列化邮件的UTF-16字符量估算，不代表精确JS堆上限；超限邮件仍可读但不保留。返回副本，失败不缓存，不自动重试；账号作用域变化/移除替换密钥/任何API写操作前后会清空并拒收旧的迟到结果。普通 `getMail()` 仍每次走网络，管理和写后回读不使用阅读缓存。用户主动重新读取会绕过缓存。外部邮箱未引入正文/MIME缓存。
- `spark-chrome.ts`：首页和阅读页底栏共用原生 `UIGlass.regular().interactive()`、54pt外层高度、12pt组间距、22pt横边距、88pt滚动保留空间；阅读页改为真正覆盖在滚动内容上方的操作栏，不再使用实色field/compose填充。删除图标为红色，原有确认/锁定语义保留。未把操作栏伪装成导航tab。
- 设置页隐私说明同步为短时内存缓存；正文不写磁盘。未修改账户、邮件内容、SMTP/TLS、发送锁或服务器状态。

## 离线回归

- `qa-reader-content-tests.ts`：28项（最终缓存清理变更后再次运行），含空HTML/字符实体/图片占位、并发合并、TTL、强制重读、作用域轮换、副本、容量淘汰、迟到响应、失败零重试等。
- 原有 `qa-tests.ts` 44、`qa-http-tests.ts` 63（18个内存模拟传输）、`qa-response-tests.ts` 43，全通过。
- 以上为178项运行时离线断言；均不访问真实网络/Keychain/Storage。
- `qa-reader-navigation-contracts.py` 另55项静态源契约通过；不能代替真实原生交互或全工程类型检查。
- 全工程TypeScript检查仍被既有共享 `.npm-store/postal-mime/4.2.1` 权限阻挡。将本轮11个核心文件的实际源逻辑去重SDK导入后做独立单文件检查，最终0诊断；这不等于全工程模块解析通过。

## 真机视觉证据（合成邮件）

440×956pt真实系统截图（phone-use，不是离屏ScreenshotMaker）：

1. 深色：真实 `SparkReader` 布局，从loading进入正文，再自动富文本/纯文本3轮往返。阶段6/6时实际标题、段落、列表、末段均可见，玻璃底栏与红色删除可见；不是仅凭计数器或loadHTML=true判断。截图在当前工作区 `reader-dark-verified.jpg`。
2. 浅色、xxxLarge：HTML仅含空包装/注释/样式，原生文字自动显示，末段完整可读，底栏没有覆盖末段。截图 `reader-light-empty-large-verified.jpg`。
3. `qa-reader-preview` 的实际 `MailDetail` 深色合成正文也已查看可见。

未逐帧检查每个中间阶段，未覆盖iPad/横屏、增强对比与降低透明度组合或完整VoiceOver流程。测试使用合成内容，不能当作真实邮件WebView视觉验收。

## 本轮真实账号只读验证

显式路由：`qaReaderLive:true`，运行在原Seek Mail项目作用域，复用本机保存的密钥。只执行邮箱列表、收件箱头列表、第一封详情共3个GET；无自动重试。正文仅进入运行时内存，不渲染远程图片，不写入文件或报告。

- outcome passed；mailboxCount=1，headerCount=2，identityMatched=true。
- 正文纯文本1385字符，HTML4171字符；清洗后仍有可见内容（sanitizedTextChars=744）。这些仅为长度/布尔，不包含真实正文。
- 详情网络读取755ms；同次运行内缓存读取1ms，缓存正文一致。仅单次样本，不能当作所有账号/网络的性能保证。
- 列表/详情isRead一致；这是响应状态比对，不是服务端副作用独立审计。
- mutations=0、attachmentReads=0、renderedRemoteImages=0、retries=0、diskBodyWrites=0。

这确认已读取已连接Seek账号的真实正文，未重新验证Gmail/其它外部账号持久化或登录问题；也未在测试中发送、删除、标记、移动任何真实邮件。用户截图那一封的历史现场未单独复现，不把空HTML或viewport问题任一项冒称为已确定的唯一根因。

## 使用

完全退出旧的Seek Mail页面并从脚本入口重新运行，打开邮件即可使用新阅读器。若需最新服务器版本，可点更多菜单中的「重新读取邮件」。不要通过反复运行整套真实测试排查，以免限流。
