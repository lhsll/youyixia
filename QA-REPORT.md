# Seek Mail · 续做验证记录

> 最新超时修复（2026-11-29）：见 `MAIL-RETRY-REPORT.md` / `MAIL-RETRY-VALIDATION.json`。IMAP 添加验证与安全读取已接入最多 2 次重试（1s/2s），服务器写操作与单次 QA 不重放。本轮 16 套 **603 项离线断言**通过，111 份逐字源码镜像 **0 诊断**；原工程 npm 缓存权限阻挡仍在，未重新登录真实 Gmail。本页旧次数均为历史快照。

> 后续最新：2026-11-29 同步与加密缓存收尾见 `SYNC-CACHE-REPORT.md`、`SYNC-CACHE-VALIDATION.json`。外部模型账户绑定、加密磁盘缓存与读任务调度已接入；本文旧版“不落盘/无 accountId”等表述仅为历史状态。最新 805 运行断言 + 55 静态检查、98 源码镜像 0 诊断；原工程 npm 读取权限仍阻挡。

日期：2026-11-28。本文前半部为此前示例/离线验证历史；后续已使用本机 Keychain 的真实 API Key 完成只读集成测试并修复现网兼容问题。仍未真实发信、上传或执行服务器写操作。完整结果见 `LIVE-TEST-REPORT.md`。

## 自动验证

| 检查 | 最终结果 |
|---|---|
| 项目 TypeScript diagnostics | 历史版本曾 0 错误；本轮因共享 `.npm-store/postal-mime/4.2.1` 权限拒绝而未完成，不能据历史结果代表本轮新增代码 |
| `qa-tests.ts` | 44 项通过；networkRequests=0、keychainAccesses=0、storageAccesses=0 |
| `qa-http-tests.ts` | 63 项断言通过；18 个模拟传输调用；networkRequests=0、keychainAccesses=0、storageAccesses=0 |
| `qa-response-tests.ts`（新增） | 43 项纯响应解析断言通过；networkRequests=0、keychainAccesses=0、storageAccesses=0 |
| `qa-external-tests.ts`（含外部附件与账户撤销边界） | 85 项通过；liveNetworkRequests=0、keychainAccesses=0、mock Graph 7 次、注入存储 6 个 |
| `qa-microsoft-tests.ts` | 50 项通过；mockRequests=26，liveNetworkRequests=0、keychainAccesses=0、nativeStorageAccesses=0 |
| `qa-attachment-export-tests.ts` | 41 项通过；仅原生内存 Data 转换；真实 Files 面板/文件写入/网络/Keychain/Storage 均为 0 |

当前上表六套共 **326 项离线断言通过**；`qa-external-ui-check.tsx` 导入冒烟成功。下方各阶段的 52/68/76/218/317 等计数为当时快照，最终轮以此表和「附件导出收尾回归」为准。

HTTP 测试覆盖固定 API origin 与禁止重定向、200 空写响应、401/403/409/413/5xx、传输超时/网络错误、成功状态但错误/畸形 JSON、上传无响应 schema、原生 Data 二进制保真、空附件、JSON 伪附件、截断附件及超限 Content-Length。

纯离线测试覆盖收件人解析、不可执行的纯文本提取、安全 ID/分页、路径注入/点段/编码反斜杠、管理参数、签名请求非 nullable、multipart 名称/MIME、空上传、文件名净化、富文本排版与网络资源白名单、远程图片关闭、CSS/事件/嵌入清除及正文长度上限。

## 原生界面证据

本轮实际查看工具返回的原生截图：
- 邮箱管理主页：浅色，导航入口和分组可见。
- 独立附件上传：浅色，警示、禁用选择/上传、无联网预览可见。
- 写信：浅色，primaryAction 发送工具栏、收件人/抄送/密送/主题/正文/可选签名可见。
- 收件箱：浅色，邮箱/目录/全局未读/管理入口、搜索和示例邮件可见；后续压缩了重复说明分组。
- 富文本阅读：真实 `Navigation.present` 后延时截图，浅色/深色示例的标题、段落、表格、列表、图片未加载占位可见；操作区与纯文本切换可见。

### 发现并修复的运行时问题

1. `loadHTML(html)` 在此设备把省略 baseURL 表为字面 `undefined` 导航，原有导航拒绝策略会取消首屏。已显式 `loadHTML(html,'about:blank')`。
2. WebView 条件加载状态作为首个兄弟节点，切换后容易出现网页 viewport 为 0×0、外层仍占高的空白。最终让 WebView 稳定为首个带 key 节点，并指定 `frame.height:430`；状态文字放后面。最终浅色截图已看到实际正文，而不只依赖 loadHTML 返回 true。
3. `preview_ui` 截图与异步 WebKit 图层时序不稳定，不能仅凭 loadHTML=true 就认定视觉通过；改用 `qa-preview.tsx` + `--capture-after` 真实呈现核对。
4. 第一版文件类型判断 `stat.type === 'file'` 与设备实际 `NSFileTypeRegular` 不符，已改成 `FileManager.isFileSync`，仅用 stat.size 校验；读取采用 Data.fromFile，大小前后必须一致。

### 如实保留的证据限制

- 同一 rich 深色例子在首轮实际呈现截图中成功显示。最终稳定挂载版本的重复深色截图命令有一次在 120 秒超时，没有新截图；不能把这一次说成通过或视觉失败。最终稳定版本的浅色正文截图已核对。
- 没有做 iPad/大字体/VoiceOver 全流程、系统文件导出取消/真实上传、服务器写入、真实权限和送达的端到端验收。
- 没有发送测试邮件、释放邮箱、删除服务器邮件或创建真实规则来做验证；相关功能只是代码/契约/模拟检查。

## 下一步人工验收

真实连接与只读验证已由后续测试完成，不再全部标为“待配置后验证”。若需扩大覆盖，按需授权，并先确认收件人/文件/可丢弃测试数据后再验证写功能。危险操作须先核对对象与网页数据；结果不明不可重复提交。邮箱设置与附件关联发信仍被规范缺口阻塞。

## 后续真实 API Key 验证（2026-11-28）

- 正常启动 Seek Mail 后已成功显示真实收件箱；密钥由项目 Keychain 自行读取，不返回 Agent。
- 增加显式 `qaLiveReadOnly: true` 入口，只发固定官方源 GET；输出为脱敏状态码、数量及结构校验，不写私人邮件/密钥。
- 实测修复 `data:null` 空列表、`data.mail` 嵌套详情及空释放保留期分页 `{total:0,limit:0,offset:0}`。10 个列表接口统一归一化，详情同时支持规范/现网结构，写结果仍严格。
- 最终一轮 21 GET：20 项通过、配额 `/quotas` 返回429并停止，无自动重试；自定义文件夹筛选因无样本跳过。配额在前两轮已200且结构通过，不冒充末轮通过。
- 先前 `/folders` 一次25秒超时、首轮7项结构断言失败均在详细报告保留，不当作通过。
- 全项目 TypeScript 0 错误；离线 44+63+43 = **150 项断言通过**。
- 本次确实在内存解析了一封真实邮件正文，但没有渲染远程图片、写入报告或源码。未读/附件元数据为空，未覆盖其非空内容或下一页。
- 未发送、上传/下载附件、标记/删除/移动邮件或创建/修改/释放服务器资源；未验证真实401/403权限边界、发送权限或送达。

详细路由覆盖、各轮结果、限流及重跑注意：`LIVE-TEST-REPORT.md`。

## 正文往返切换空白修复（2026-11-28）

- 已在实际 `MailDetail` 的离线 `rich` 示例复现：首次富文本可见，点击「切换为纯文本」再点「切换为富文本」，原生截图中的正文区域为空白；纯文本内容仍在。
- 局部修复 `mail-content.tsx`：每个控制器实例分配独立的原生视图 key，绑定外层 VStack 和 WebView；effect 依赖实际实例；cleanup 捕获对应实例、避免重复 dispose，并且仅在身份相同时清空 ref。HTML 净化、导航限制、图片偏好、密钥和邮件数据处理均未改动。该修复避免复用失效的宿主；底层究竟是宿主复用还是零尺寸 viewport 残留，未做原生内部打点确认。
- 修复后，在同一个实际离线邮件详情中完成一次富文本→纯文本→富文本，截图核对正文、列表、表格和图片占位均已恢复。
- 新增 `qa-rich-switch.tsx`：只依赖阅读器和合成内容，自动进行 3 轮往返，间隔 600 ms；不访问 API、Keychain、Storage 或远程图片。分别运行浅色、深色模式并在 7 秒捕获：两张截图均为「阶段 6/6 · 3/3 轮完成 · 富文本」，且实际正文、强调、列表、表格可见。计数器本身不作为视觉通过证据；没有逐帧检查每个中间阶段。
- 全项目 TypeScript 0 诊断；三套现有离线测试再次 44+63+43=150 项通过，计数器的真实网络/Keychain/Storage 访问均为 0。它们覆盖净化/API 回归，不覆盖原生组件生命周期；往返修复证据来自上述原生交互与截图。
- 边界：未重新读取真实邮件、未测试真实远程图片、未做长时间快速连点或内存压力测试，不扩大为全设备/全功能验收。

## 多邮箱接入续做（2026-11-28）

- 确认主界面已有“QQ、Gmail、Outlook 等邮箱”入口；模块独立使用 Keychain 账户存储，不与 NodeSeek API Key 混合。支持 QQ/Foxmail 与自定义 IMAP/SMTP、Gmail 应用专用密码、Microsoft OAuth 设备代码；默认只读。
- 修复外部邮箱 UI 的模块导入：`NavigationLink` 未导入；`externalErrorText` 从错误模块引用。发送前改为先校验/规范化收件人，并在确认卡片列出收件人、抄送、密送和主题。Microsoft 搜索文案注明仅搜主题（Graph 实际请求仅按 subject 过滤）。
- 修复 SMTP 最终 DATA 回复分类：服务器明确返回有效拒绝码时作为确定失败；终止符已发出后收到畸形协议、断线或超时一律视作不确定并保留发送锁，禁止直接重试。
- 改为基于服务商+规范化邮箱地址的独立发送锁指纹，跨 IMAP/SMTP 主机变更、移除账户后重连和凭据替换继续保留。已配置旧账户仍存在的旧格式锁会在读取时迁移；已移除账户遗留的旧哈希无地址可关联，无法反推迁移。
- 新增 `qa-external-tests.ts`：52 项通过。使用内存 Keychain 替身、伪 TLS IMAP/SMTP transcript、Microsoft fetch mock 和 MIME fixture，覆盖账户校验/锁存储/迁移、SMTP 确定拒绝与不确定锁、IMAP 列表/UIDVALIDITY/正文、Graph 固定源/分页链接、只读发送和 MIME 限额。结果 `liveNetworkRequests=0`、`keychainAccesses=0`、mock Graph 请求 7 次。
- 新增 `qa-external-ui-check.tsx` 模块导入冒烟；不渲染页面、不读取真实 Keychain。未做真实 QQ/Gmail/Microsoft/IMAP 账户端到端连接，也未真实发信；Microsoft 授权轮询、IMAP 特殊厂商语法、外部附件导出和送达仍未实测。
- 续作时尝试运行项目级 TypeScript diagnostics，但工具拒绝读取共享 `.npm-store/postal-mime/4.2.1`，因此本轮没有全项目诊断结果。新增协议套件和 UI import smoke 均经 `scripting-ts run` 成功执行；应避免将其等同完整 TypeScript diagnostics 或真实服务商验收。

## 外部邮箱附件导出（2026-11-28 续做）

- 主会话实际复跑结果：`qa-external-tests.ts` 68 项、`qa-tests.ts` 44 项、`qa-http-tests.ts` 63 项、`qa-response-tests.ts` 43 项均通过；`qa-external-ui-check.tsx` import smoke 通过。合计 218 项离线断言；各测试报告 live network=0、Keychain=0。项目级 TypeScript diagnostics 仍被共享依赖目录读取权限阻断。
- 补齐此前明确记录的缺口「外部邮件附件元数据可见但尚未启用导出」：IMAP 家族（QQ/Foxmail、Gmail 应用专用密码、自定义 IMAP）在打开邮件详情后，可逐个附件「导出到文件」。
- 安全约束沿用既有能力：附件字节只来自本次阅读已解析的内存（`ExternalMessage.attachments[].content`），不额外请求、不写磁盘缓存；`ExternalMailService.attachment()` 先按 `EXTERNAL_MAIL_LIMIT`（8 MiB）拒绝超限，再核对声明 `size` 与实际字节长度一致，不一致即中止；文件名经 `safeFilename` 净化后交给系统 `DocumentPicker.exportFiles`，不自动打开。UI 用独立的 `attachLock`/`attachmentBusy` 防止重复点击，并逐附件显示「正在准备 / 已交给系统保存 / 已取消 / 导出失败」；详情页卸载后不再由未完成的系统文件面板回写 UI 状态。
- Microsoft 账户走 Graph，当前详情 `decode()` 只给出 `hasAttachments` 布尔、不列出附件项也不做二进制 `$value` 下载（需要新增安全二进制通道与额外请求，本轮不臆造实现）；详情页对「含附件但不支持导出」显示明确提示，请用官方客户端。
- 新增 6 项相关离线断言：`externalMessageSummary()` 不把邮件正文/MIME 附件字节留在列表状态；`externalMailService.attachment()` 返回内存字节、拒绝「声明大小与实际字节不符」、按上限先拒超大；`imapAdapter.attachment()` 返回消息内已有字节、缺失字节时报 protocol。`qa-external-tests.ts` 共 **68 项全通过**；其余三套（44 + 63 + 43）不变，四套合计 **218 项离线断言通过**，均 `liveNetworkRequests=0`、`keychainAccesses=0`。
- 证据边界：本轮无真实 QQ/Gmail/Microsoft/IMAP 账户连接，未真实导出任何附件到 Files，未验证 iOS 导出面板的保存/取消流程与真实大附件；仅代码路径与离线回归通过。项目级 TypeScript diagnostics 仍被共享 `.npm-store` 读取权限阻塞，未获得全项目结论；改动文件经 `scripting-ts run`（import smoke 与协议套件）实际执行成功。

## 附件导出收尾回归（2026-11-28）

- 发现并修复 0 字节附件的转换边界：Scripting `Data.fromUint8Array()` 在空输入时可返回 `null`，而 IMAP/MIME 和服务层允许真实 0 字节附件。新增 `createAttachmentExportData()`：非空走 `fromUint8Array`，空输入用 `Data.fromIntArray([])`，系统导出前仍校验 Data.size 与声明长度一致。新增离线套件 `qa-attachment-export-tests.ts`，41 项通过；覆盖二进制保真、净化文件名、保存/取消返回、重复点击锁、页面销毁时读入/面板返回时序、非法/超限大小、长度/类型不符、Data 转换失败、无效系统返回值、错误释放锁及空 Data 转换。仅调用内存 Data API，注入假 IO；nativeFilesPanelCalls=0、fileWrites=0、liveNetworkRequests=0、keychainAccesses=0、storageAccesses=0。
- 本轮先复跑六套共 317 项通过；并行复核未发现阻断性缺陷，但指出附件服务 adapter 备用读取分支的断言缺口。随后在 `qa-external-tests.ts` 增加 9 项：正确备用读取、长度不符、实际超限、adapter 不支持、未知账户及不调用 adapter、恰好 8 MiB、读取中凭据替换、账户移除后内存导出拒绝，最终该套 **85 项通过**。
- 最终执行结果：`qa-tests.ts` 44、`qa-http-tests.ts` 63、`qa-response-tests.ts` 43、`qa-external-tests.ts` 85、`qa-microsoft-tests.ts` 50、`qa-attachment-export-tests.ts` 41，合计 **326 项离线断言通过**；`qa-external-ui-check.tsx` import smoke 成功。外部邮箱/MS 模拟网络均为 mock；所有套件无真实网络、Keychain 或真实 Storage 访问。
- 全项目 TypeScript diagnostics 再次被共享 `.npm-store/postal-mime/4.2.1` 读取权限拒绝，不能宣称全项目类型检查通过。模块 import smoke 与六套可执行测试成功，不等同完整诊断。
- 未打开 iOS DocumentPicker、未保存或取消真实导出、未以真实服务商附件做验证；这些仍需人工设备验收。Microsoft Graph 附件仍未实现导出。
- 结构性硬化待办（非已证漏洞）：`ExternalMessage` 尚无账户标识；UI 以账户/文件夹/邮件 ID 为 key 保持同源，服务层校验当前账户有效与附件成员关系，但不能单凭模型证明任意调用方传入的 mail 属于该 accountId。现有 UI 未发现可达错配路径；若后续共用/缓存模型，先补账户绑定，不能把本轮称作通用跨账户隔离形式化证明。

## Gmail 首次账户存储兼容（2026-11-28）

- 恢复上轮真实登录时，旧 shell job 已不可取回，当前会话无运行任务；不能据此声称登录成功或失败。
- 旧探针将 `undefined !== null` 误记为 keyPresent=true，随后 JSON.parse(undefined) 报 malformed；rawLength=0 并不证明保存了空字符串。完善只读探针后，原项目作用域实测 Keychain.get 的默认/显式非同步读取均为 undefined，contains 均 false，选项一致：外部账户键实际上不存在。
- `external-store.ts` 新增 `normalizeExternalKeychainRead()`，仅原生 driver 在 raw===undefined 且 contains(...,{synchronizable:false})===false 时归一化为 null；storage port/read() 保持严格。现有字符串原样交严格解析器，空串/畸形、存在性矛盾、未知返回、读取/存在性检查异常均拒绝。未改写入参数、未添加隐式初始化、未执行 external-store-repair、未清除或重置任何 Keychain 条目。
- 新 `qa-keychain-compat-tests.ts` **38 项通过**，覆盖缺失键首次保存、生产 store+Gmail 只读核验的内存集成、已有凭据/发送锁不变、矛盾/畸形/原生错误零写；既有 `qa-gmail-offline-tests.ts` **19 项**、`qa-external-tests.ts` **85 项**重新通过，本轮三套合计 **142 项离线断言**。全部无真实网络/Keychain/Storage 写；模拟凭据只在测试内存使用。
- 修复后原项目真实只读探针返回 outcome=ok、observedType=undefined、keyPresent=false、presenceVerified=true、readOptionsAgree=true、listCount=0。这只证明本机空账户列表可读，不证明已完成 Gmail 认证。
- 全项目 TypeScript diagnostics 仍被 `.npm-store/postal-mime/4.2.1` 读取权限阻挡，不引用历史 0 诊断作为本次证据。
- Gmail 安全输入页仅由用户本人输入完整邮箱和应用专用密码；不得截图或从聊天收集密码。认证成功才保存只读账户；最多认证/目录/头信息三次 TLS 会话，不读正文、MIME 附件、不发信、不改标志、不加载图片。

## TLS 连接诊断续查（2026-11-28）

- 复核当前工作区：`BufferedTls` 永久监听 `error/end/close`，`ready()` 对握手前关闭及时失败并检查 `authorized`，未经证书授权不发送 LOGIN。已知 DNS/证书/拒绝/断开分类保持原样。握手后未知 error 的兜底现复用既有固定脱敏 `NET_CLOSED` 文案；未知 writing 阶段优先 `NET_WRITE`；未知握手前仍为 `NET_CONNECT`。所有映射 code 仍优先于阶段兜底，原生错误文本不外泄。
- 强化 `qa-mail-connection-tests.ts`：先前 `verify()` 在返回前总会清理 socket，导致若干 `destroyed` 断言恒真。现将对端关闭模拟与应用`destroy()`调用分离，并在最终清理前快照调用数；补入握手后未知错误、EOF、分块 greeting，并要求 secureConnect 后 close 用明确关闭错误在 `<1.2 秒` 内收敛。连接套件 **56 项通过**。
- 同轮 `qa-external-tests.ts` **85 项**、`qa-gmail-offline-tests.ts` **19 项**通过；`qa-external-ui-check.tsx` 导入冒烟成功（liveNetworkRequests=0、keychainAccesses=0）。本轮 **160 项离线断言**通过，未重试真实 Gmail/其他邮箱连接。
- 全项目 TypeScript diagnostics 本轮仍无法完整读取共享 `.npm-store/postal-mime/4.2.1`（系统返回操作不允许）；不能据离线运行通过宣称完整项目类型检查通过。
- 本轮修正一项阶段错误分类并补强离线断言；未改账户存储、凭据或服务器设置。2026-11-28 17:31用户卡片确认：原报错发生于“添加邮箱，点击验证并保存时”。当前调用顺序为输入校验→IMAP verify（TLS/欢迎消息/CAPABILITY/LOGIN/只读EXAMINE INBOX）→核对地址→本机save；结合原文案来源，可定位到保存之前的验证连接阶段，不能据此进一步认定DNS、证书、网络或密码根因。此次只复核代码，无真实连接/凭据读写。

### 后续取回结果与尚未解释的不一致（2026-11-28 16:49 后）

- 原登录 job `89C060B3-2258-4748-B525-4697597C73F5` 已 completed，exit=0，回传 outcome=passed、authenticationPassed=true、savedReadOnly=true、foldersPassed=true/folderCount=10、headersPassed=true/messageHeaderCount=20、hasMoreHeaders=true、imapConnectionsAttempted=3；正文读取/附件导出/SMTP/邮件修改/远程图片均0。该报告证明该次运行内验证通过，不代替跨运行持久化验证。
- 用户随后报告“无法安全连接邮箱，请检查网络、域名和 TLS 端口”。当时该文案将多个未知连接阶段合并；本轮已增加固定脱敏分类，但真实 DNS、网络、证书、服务器或用户操作仍不能只凭文案判定。
- 只读重新执行 `qaGmailStorageProbe:true`（不连接邮件服务器）却返回合法 version1 容器、entriesCount=0/listCount=0/pendingCount=0、rawLength=39、默认/显式读选项一致。该跨运行结果与 savedReadOnly=true 不一致，原因未证实；不能声称账户已持久保存，未自动补写、清除或重复认证。
- QA路径和主界面共用同一IMAP/TLS适配器。早期审查指出ready()未处理握手前close/end；后续已在当前代码中修复并补离线测试。主界面并发连接仍只是未证实风险，不说明它就是本次根因；当前未放宽证书校验、未改TLS端口、未抓取设备流量。

## IMAP 读取双预算与 SMTP 安全边界（2026-11-28）

- `BufferedTls` 的 IMAP command 采用双预算：自上次收到**非空** `data` 起 25 秒 idle budget（任意数据进度刷新，不按 `readLine()` 调用刷新），另有每条 IMAP 命令 120 秒 absolute cap；到达/超过期限的数据不能复活读取。`readLine()` 与 `readExact()` 共用同一预算，命令 finally 释放预算状态。单条 TLS socket idle timeout仍是25秒，证书/SNI/TLS版本配置未放宽；累计响应 `MAX_REPLY`、8 MiB literal累计计数及256 KiB行长仍独立兜底。
- SMTP 明确保留旧策略：每个 `smtpRead` 固定25秒 absolute deadline，socket写回调另有25秒预算；没有IMAP进度延期。DATA 后仅服务器合法明确的最终4xx/5xx作为确定拒绝，其它断链/读超时/写回调超时/畸形响应仍为 `uncertain` 并保留 pending 锁；仅显式接受/确定拒绝解锁。新增注释说明非幂等发送保守性。
- `classifyMailConnectionError()` 的已知 code 映射不变；未知写错误优先固定 `NET_WRITE`，未知已握手错误复用 `NET_CLOSED`，未知握手前错误保持 `NET_CONNECT`。`secured` 在 socket `error` 回调同步采样，未记录原生错误或地址。
- 新增 `qa-imap-literal-tests.ts` **16项**：一字节分块与跨块UTF-8、字面量和协议尾缀同包、意外EOF、累计literal精确8 MiB/超1字节、超大/不安全声明、0字节literal、流式`MAX_REPLY`精确边界/超1字节、单包超限及256 KiB行精确边界。
- 新增 `qa-imap-budget-tests.ts` **16项**：25秒idle、空data不续期、逐行/半行/literal持续进度、绝对120秒封顶、期限边界、写回调延迟不可重启idle计时、每条命令独立absolute cap、连接socket timeout未改变以及定时器清理；所有时间使用注入虚拟时钟，不修改全局Date/timer。
- 新增 `qa-smtp-budget-tests.ts` **14项**：成功/最终250、250后EOF竞态、明确550、最终超时/无回复EOF/未知error、DATA写超时及禁止重试、DATA前读写超时解锁、SMTP多行响应仍固定25秒。全部为合成socket、内存存储和虚拟时间，真实SMTP邮件0。
- 更新 `qa-mail-connection-tests.ts`：最终 **58项**，覆盖分阶段固定错误文案和writing优先级。复跑结果：`qa-imap-literal-tests` 16、`qa-imap-budget-tests` 16、`qa-mail-connection-tests` 58、`qa-smtp-budget-tests` 14、`qa-external-tests` 85、`qa-gmail-offline-tests` 19、`qa-keychain-compat-tests` 38、`qa-gmail-verify-once-tests` 13；共 **259项离线断言**通过，`qa-external-ui-check.tsx`导入冒烟成功。无真实网络/Keychain/Storage/SMTP发送。
- 局部 TypeScript diagnostics 对 `external-imap.ts`、两个新增预算套件为0错误；完整 Seek Mail 项目诊断仍被共享 `.npm-store/postal-mime/4.2.1` 的系统读取权限拒绝，不能宣称全项目类型检查通过。
- 没有重新尝试真实 Gmail/其他邮箱连接，未读正文/目录/附件，未在设备复现用户现场。双预算修复只证明离线状态机与既有安全边界；先前添加邮箱验证阶段的真实根因仍未知。若后续现场复测，须再次由用户本人在安全输入页操作并显式确认；不得通过降证书校验、抓Bearer流量、自动重登或重置账户排查。

## Spark 风格聚合收件箱（2026-11-28 续）

- 架构：默认入口 `index.tsx` → `ui.tsx`（`export { default } from './unified-ui'` 并再导出经典组件）。`UnifiedInboxApp`（`unified-ui.tsx`）为默认首页：把「每个 Seek 邮箱」与「每个外部账户收件箱」各建为独立 `AggregateSource`（`buildAggregateSources`），由 `AggregateInboxEngine`（`aggregate-inbox.ts`）做增量 k 路归并——每源独立游标、按 `receivedAt` 降序、复合键 `unifiedKey(sourceId,folderId,messageId)` 去重、部分失败记入 `errors` 而非当作空、并发上限 3。原经典 Seek 首页与工具迁到 `classic-ui.tsx` 的 `ClassicApp`，经「更多功能 → 文件夹、标签与完整搜索」进入；`ui.tsx` 同时再导出 `Settings/Composer/MailDetail/UnreadView/dateLabel/...` 供预览与旧调用复用。
- `inbox()` 契约（`ExternalMailService.inbox`）：微软必须经 `microsoftAdapter.inbox` 取真实 opaque folder id（`GET me/mailFolders/inbox?$select=id,displayName`，拒绝 `inbox` 等别名，缺失严格 `protocol`）；QQ/Gmail/IMAP 直接返回规范 `{ id: 'imap:SU5CT1g', name: 'INBOX' }`（base64url('INBOX')，匹配 `external-imap` 的 `folderId()`），不扫目录、不按显示名猜、无网络调用。`assertCurrent` 在取到结果后再校验，账户移除/替换则 `auth`。
- 本轮修复的真实路径缺陷（preview 会掩盖非预览分支）：
  1) `unified-ui.tsx` 使用 `<NavigationLink>` 却漏导入 → 默认入口一启动即 `ReferenceError: Can't find variable: NavigationLink`；已把 `NavigationLink` 加入 `scripting` 导入。
  2) 两个 `Picker` 属性非法：账户 Picker 的 `systemImage="tray.2"`、筛选 Picker 缺少 `title`/`label` → “Failed to render Picker, invalid properties”，全部/未读/星标不显示；已改为合法 `title`（筛选保留 `pickerStyle="segmented"`）。
  3) `unified-ui.tsx` 从 `./api` 错误导入 `getReadingPreferences`（实际在 `./preferences`，`saveReadingPreferences` 冗余）→ 非预览真实启动调用即抛错；已改为 `import { getReadingPreferences } from './preferences'`。
  另清理 `classic-ui.tsx` 对 `aggregate-inbox`/`external-types` 及未用 `ExternalComposerView/ExternalMessageView` 的死导入（经典层不再依赖聚合层）。
- 离线回归（本轮实跑，均无真实网络/Keychain/Storage/SMTP）：`qa-unified-inbox-tests.ts` **14**、`qa-unified-inbox-folder-tests.ts` **16**、`qa-external-tests.ts` **85**、`qa-microsoft-tests.ts` **59**、`qa-tests.ts` **44**、`qa-http-tests.ts` **63**、`qa-response-tests.ts` **43**、`qa-attachment-export-tests.ts` **41**；八套合计 **365 项通过**。`qa-external-ui-check.tsx` 导入冒烟成功；`unified-ui.tsx` 以 `preview_ui --props '{"preview":true}'` 浅/深色原生截图均成功渲染「收件箱 / 全部·未读·星标 / 最近邮件 / 更多功能」，无 Picker 报错。
- 注意：`qa-unified-inbox-tests.ts` 原有一段按「列目录猜 INBOX」的陈旧断言（期望 `id==='INBOX'`），与规范 `imap:SU5CT1g` 冲突；已改为断言规范 id 且「不调用 folders」。
- 未做：真实外部账户端到端聚合、真实发送/标记、跨多页真机分页、后台/推送；全项目 TypeScript diagnostics 仍被 `.npm-store/postal-mime/4.2.1` 权限阻断，不能宣称全项目 0 诊断。每次 `refreshAggregate` 会为每个外部账户重复调用一次 `inbox()`（多一次连接），后续可缓存 inbox per account 优化。

## Spark 风格 UI 改造（2026-11-28）

- `unified-ui.tsx` 重建默认首页：隐藏系统导航条并使用紧凑邮件工具栏；账户切换移入左侧抽屉；日期分组的纯邮件流、真实星标邮件暖色强调、账户来源色标和右下角圆形写信按钮。筛选/分页/详情按需加载/发送确认沿用现有逻辑；显示层按来源和当前模式再做筛选。全部视图把真实星标邮件单独置顶强调，组内顺序仍维持引擎时间顺序，因此整体不再保证跨星标/普通邮件严格 newest-first。
- `spark-theme.ts` 定义浅/深色 Spark 风格蓝色令牌；`spark-components.tsx` 拆分邮件行、工具栏、抽屉和状态；`inbox-presentation.ts` 只做本地纯函数展示/搜索，不读取邮件正文，不改变服务数据。`classic-ui.tsx`、`external-ui.tsx`、`management.tsx` 同步蓝色交互色；详情标题/发件人区使用头像式布局，写信改用 plain 白底原生列表。未改聚合引擎、邮件协议或安全检查。
- 搜索栏在当前已加载邮件头中本地筛选，不取正文、不自动拉取全部历史；完整 Seek 服务器搜索仍由经典收件箱提供。`groupInboxItems` 仅把服务端 `isFlagged` 标记作为重点，不推断优先级。日期/搜索/筛选纯视图函数有少量与引擎 `mode` 过滤重叠的防御筛选，由回归断言覆盖。
- 本轮实跑离线回归：聚合 14、inbox folder 16、Spark presentation 38；外部 UI import smoke 成功。原生 capture runner `qa-spark-preview.tsx` 连续截图14个场景：浅/深色收件箱及侧栏、搜索、空态、错误态、未读/星标、大字号、Seek详情、外部只读详情、写信和 setup；截图均为合成数据、每张 440×860，结果存于当前 Agent workspace 的 `spark-review/`。本轮离线与截图入口计数均为 live network 0 / Keychain 0 / Storage 0。此前 section 中 365 项八套结果是先前回归；与新增 38 项累计 403 项断言已通过，但本轮只复跑了三套界面相关测试（14+16+38），没有重跑其余五套。
- 观察并修正大字号下 36pt 头像内文字变省略号的布局；搜索清除控件至少 44pt。仍未真机操作抽屉触控、滑动手势或验证屏幕阅读器；大字号仅以原生动态字阶设置捕获。
- 项目级 `scripting-ts project "Seek Mail" --check` 与完整 TypeScript diagnostics 仍被共享 `.npm-store/postal-mime/4.2.1` 读取权限阻断；不能声称项目级 typecheck 通过。真实邮箱同步、发信、标记、删除均未在本轮触发。

## Spark 截图续作：简洁列表、账户抽屉与设置（2026-11-28）

### 本轮实现
- 视觉权威是用户提供的 6 张截图，而非新品牌方向。`spark-components.tsx` 改为无头像三行列表、账户色条、蓝色未读点、简洁列表副标题、右上搜索与选项、底部筛选/搜索/写信三个实际入口。底部占用原生 VStack 布局行；曾用 List.safeAreaInset 时本机截图出现内容与页尾叠压，已移出并重截确认。深色画布 #000000，侧栏 #1E1E1E；小字号浅色蓝色 tint #006DDA，白底对比约 5:1。
- 默认关闭星标优先，`groupInboxItems` 的第5个参数显式控制。保留源引擎时间流；开启优先只改变展示分组、不会修改服务器标志或丢件。仍可选择头像列表。
- 抽屉宽度为容器85.5%、上限420pt；全部账户胶囊、别名色条列表、可折叠账户分组、账户地址列表与固定设置入口。蓝色未读角标经 `loadedUnreadBySource()` 按复合键去重，只表示当前已加载窗口，正文和VoiceOver说明均明示，不伪造总未读数。文件夹/完整搜索/全局未读/邮箱管理复用原入口，不假造未实现的已发送、草稿、日历、AI或会员。
- 新 `spark-settings.tsx` 为真实原生 insetGroup 设置首页：居中标题、圆形关闭、全部账户概览、账户与服务、个性化、通用、其他。邮箱账户概览仅使用传入元数据，用户点击管理其他邮箱才打开真实 ExternalAccountsView；API安全输入继续复用 classic-ui.Settings；邮箱/联系人/规则/签名/配额继续复用 ManagementHome。无截图私人姓名、头像、地址或Spark订阅身份写入项目。
- 新 `inbox-preferences.ts` 只保存 appearance/listStyle/emphasizeStars 三个本机字段，默认 system/simple/false；归一化丢弃其它字段。初始化读取不写默认值。读取失败回退默认；保存失败抛给设置页并保持旧UI状态。测试端口注入内存，不触及真实 Storage。阅读偏好沿用原键：新阅读页交由主层保存；旧 Settings 已保存后用 persist=false 仅通知，避免重复写。设置根页及推入子页各保持即时镜像，账户增删与API连断回流首页。
- 未改 aggregate-inbox、API/IMAP/SMTP、TLS、附件导出、发送确认或不确定发送锁。保留scopeKey/sequence/pageLock/pendingPage、source+message身份更新、只读发信过滤与按需详情。

### 本轮实跑离线验证
九套全部执行：qa-tests 44 + qa-http-tests 63 + qa-response-tests 43 + qa-external-tests 85 + qa-microsoft-tests 59 + qa-attachment-export-tests 41 + qa-unified-inbox-tests 14 + qa-unified-inbox-folder-tests 16 + qa-spark-ui-tests **71** = **436项通过**。展示套件原38项，本轮增加33项（简洁默认、可选强调、时序不突变、已加载角标去重/隔离/特殊key、偏好归一化、注入存储往返/零初始化写/失败传播/不别名）。qa-spark-settings-check 覆盖 App/Settings/Header/Sidebar/MailRow 的完整导入链，loaded=true；qa-external-ui-check loaded=true。所有为合成数据、内存模拟或原生内存Data；live network、真实Keychain、真实Storage、Files面板/真实文件导出、SMTP发送均0。

### 原生视觉证据与限制
- 前台 `qa-spark-preview.tsx --queryparameters '{"matrix":true}'` 20个场景 captured=true，440×860：浅深收件箱与侧栏、侧栏末尾、设置、三种设置子页、搜索、空/错态、未读/星标、大字号、详情/写信/外部只读详情与setup。已查看核心收件箱、抽屉首尾、设置首页、大字号以及设置子页；生成成功不等于所有交互验收。
- 紧凑设置修正后追加 settingsMatrix 8个场景全部 captured=true（浅深首页、底部、空账户、大字号、收件箱/外观/阅读页），并单独重新定位设置末尾截图确认安全与隐私行。List.defaultScrollAnchor在本机未定位末尾，改 ScrollViewReader + 唯一key + 仅预览500ms后 scrollTo；真实运行不自动滚动。实际查看的截图在当前 workspace spark-review/，全为示例账户。
- 一次后台矩阵任务20张均captured=false（offline_preview_capture_failed）；未当作通过。恢复前台执行后20张全部成功，未启动真实账户或重放真实API。preview_ui曾显示宿主上方灰色留白；用 Navigation.present 合成runner核对，实际收件箱画布无该留白。
- 完整 TypeScript diagnostics 再次被共享 .npm-store/postal-mime/4.2.1 系统读取权限阻断；导入/原生渲染/离线断言通过不等价于全项目类型检查通过。
- 未完成：真实账户端到端、真实偏好跨进程存盘、真实触控/VoiceOver/返回手势逐项、多设备尺寸、后台推送。既有切换mode/source会重建聚合引擎并重连，未缓存inbox；管理页删除当前Seek邮箱的sourceFilter残留仍是历史边界，未扩大本轮UI任务修改范围。

## 2026-11-28 原生 Liquid Glass 底栏
- `SparkBottomActions` 的筛选 Menu 与搜索 Button 使用系统 `glass`，写信 Button 使用 `glassProminent` + compose tint；共用 `GlassEffectContainer`，移除原 field/compose 背景与手工 shadow。布局仍为 List 后的真实行，三个回调、菜单筛选和无障碍标签保留，补充当前筛选的 accessibilityValue。未改协议、账户、发送或删除逻辑。
- iOS **27.0.1**、440×956pt 的真实屏幕（phone-use 系统截图，非 ScreenshotMaker）已查看深色收件箱：玻璃边缘高光/蓝色玻璃写信控件可见，无重叠，三个控件的 AX 尺寸均 **54pt 高**，宽度 54/264/54pt，12pt 间距。截图为当前 workspace `spark-review/inbox-dark-liquid-glass-native.jpg`，内容均为合成示例。
- 独立前台材质对照确认 `UIGlass.regular/clear/identity` 及 `glass/glassProminent` 均可正常显示。此次 `preview_ui --screenshot` 对玻璃出现空白/缺子树，不可拿它判定真实 UI 白屏。曾看到旧的 46/44/48pt 底栏；刷新 `unified-ui.tsx`、`ui.tsx`、`index.tsx` 的注释后，公共 UI 路径实际加载为 54pt 的新版底栏。入口只有注释变动。
- 本轮重跑 `qa-spark-ui-tests.ts` **71项通过**，`qa-spark-interaction-check.tsx` loaded=true；真实邮箱网络/Keychain/Storage/SMTP 均未触发。完整底栏函数及其同形 props/tokens 的隔离 TS 检查为0诊断；这不等同全项目类型检查，完整 TS diagnostics 仍被共享 `.npm-store/postal-mime/4.2.1` 权限阻断。
- 验收限制：解锁后完成上述真实深色截图；随后手机自动锁屏，筛选/搜索/写信点击序列在首个目标前即停止，**不计为通过**。本轮浅色、大字号、VoiceOver、连续触控响应尚未验证。临时 QA 前台入口仅用于离线检查，不属于生产功能。

## 顶部归档玻璃通知与侧栏贯通底色（2026-11-28–29 夜间）
- `spark-components.tsx` 新增 `SparkActionNotice`：原生 `UIGlass.regular()`、圆角20、语义成功图标、可多行文本和44pt关闭按钮。`unified-ui.tsx` 将操作成功提示从列表底部移到根视图顶部 overlay，不占用底栏布局；错误与不确定结果继续保留原持久提示和人工核对解锁流程，且优先于成功通知。未更改实际归档/删除/发送、账户或协议代码。
- 成功状态改为 `{ id, message }`，保证连续相同文案也生成新通知；可手动关闭，真实操作成功显示5秒后关闭。effect 清理计时器、使用 activeView 卸载守卫与id核对；侧栏/详情在前时隐藏并暂停。只有显式 `preview && previewScreen==='notice'` 的硬编码视觉样例不自动消失。
- `SparkSidebar` 仅把侧栏背景 Rectangle 与遮罩延伸到 vertical 安全区；原内容布局、面板宽度、固定设置/添加/更多按钮位置不变。浅色沿用 #F2F2F7，深色沿用 #1E1E1E，上下不再露出主页面底色。
- 本轮实跑四套离线断言：Spark展示71 + inbox actions47 + aggregate14 + inbox folder16 = **148项通过**；这些套件均0真实网络/Keychain/Storage/SMTP。公共 `ui.tsx` 入口、新通知、侧栏与详情组件 import smoke loaded=true。新增通知和侧栏背景 API 的隔离 TS 检查0诊断；完整项目 TS 仍被共享 `.npm-store/postal-mime/4.2.1` 权限阻断，不宣称全项目类型检查通过。
- 硬编码临时 `Seek Mail Notice QA` 原生项目采用 `<App preview ...>`，从不走生产 index，不读取真实账户/偏好。440×956pt 系统截图已实际查看浅色/深色顶部玻璃通知和贯通侧栏：workspace `spark-review/notice-{dark,light}-native.jpg`、`sidebar-{dark,light}-safe-area-native.jpg`。真机点击关闭通知→打开侧栏有 changed=true；合成详情完成→回收件箱→出现“示例邮件已完成…未调用服务器”→waitFor确认通知消失，验证5秒自动关闭。临时项目已退出并删除。未验证VoiceOver、大字号、重复归档计时、真实外部邮箱归档或所有侧栏滚动；一次侧栏滑动未观察到移动，不计通过。
- 调试注意：生产 `index.tsx` 不转发 `preview/screen/appearance` 查询参数。早期误用该参数启动生产项目的任务已停止或结束、没有取到可用结果，不将它们算作离线预览或零IO证据。今后验收必须使用硬编码 preview 的隔离入口或 `preview_ui --props`，勿据参数名假定安全路由。

## 详情返回导航与外部列表状态（2026-11-29）

- `ClassicApp`、全局未读 `UnreadView`、外部账户 `ExternalInboxView` 的邮件行不再让邮件详情作为行自身的 `NavigationLink` destination。每个列表在自身的 `List.navigationDestination` 控制 push，使用单独的活动邮件快照；SparkReader 的「返回」及系统 pop 均只清空该快照，不调用 `Navigation.useDismiss()` 关闭整个 present。列表保持挂载，经典列表原邮箱/文件夹/标签/搜索/分页，外部邮箱原搜索/文件夹/分页均不会因打开详情主动重载。
- 经典详情现在接收已加载的 `mailboxes` 与 `expectedMailboxId`；未读列表详情的更新/删除匹配 `mailboxId + messageId`，相同邮件 ID 不会跨邮箱误移除。未读标为已读后源行可消失，但详情保持打开，随后返回仍回到原列表。
- 外部详情快照钉住 `accountId + folderId + messageId`，回写只接受原账户/原文件夹/原 ID 且只更新该源行，仍仅写入 `externalMessageSummary` 头信息。`ExternalMessageView` 获取明确的列表返回回调。
- 修正 `external-ui.tsx` 中确认存在的两个 JSX 容器闭合标签错配：添加邮箱表单 `Form`、写信列表 `List`。`qa-spark-interaction-check.tsx` 加入 ClassicApp/UnreadView 导入冒烟。
- 离线回归实跑：inbox actions/reader 47 + Spark 展示 71 + 聚合 inbox 14 + inbox folder 契约 16 = **148 项逻辑/展示断言通过**；另有 **52 项源码导航契约**通过（此套是静态结构检查，不是运行时导航测量）。`qa-spark-interaction-check.tsx` 与 `qa-external-ui-check.tsx` 均 loaded=true、没有 mount App、网络/Keychain/Storage=0。Scripting JSX 形状的受控导航、Seek mailbox identity 和 external account/folder update 隔离各做隔离 TS 诊断，均 0 项；新增 Python 静态检查脚本语法诊断 0 项。
- 完整项目 TypeScript diagnostics 再次被共享 `.npm-store/postal-mime/4.2.1` 目录权限拒绝，不能宣称全项目类型检查通过。手机验收时设备处于锁屏；已停止离线预览任务，未进行任何触摸操作，因此没有把原生返回手势/返回按钮记为真机通过。所有运行测试均为硬编码离线或纯静态检查，未连接邮箱、未访问真实凭据或改动服务器邮件。
