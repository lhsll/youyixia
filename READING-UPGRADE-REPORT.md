# Seek Mail 阅读与图片隐私优化交付记录

日期：2026-11-29。接续原会话 `62E9C757-1B6D-4D04-81F2-D5F4EFB82E86`《邮件渲染与图片优化》。

## 最新补验：最终纯文本大字号原生显示（2026-11-29）

续接 `FF38306B-53A5-4BB1-A870-A97CFCEFC247` 后，本轮已补上最终 `mail-plain-body.tsx` 字号修正的 **large / xxxLarge（映射 17 / 23pt）原生合成验收**，不再将这一项标为未截图。下文原有“本次续作”仍特指上一轮文档收尾；其历史断言数与限制均保留，不冒充本轮重新运行。

- 原生证据：440×956pt 真机，用 phone-use 系统截图与 AX 树；不是离屏快照。最终全屏入口采用不含 npm 元数据/账户配置的临时工程，108 份镜像源码逐字匹配生产项目，SHA-256 仍为 `3ac290eace77136b7f53fd6a31adf296815e2b04f6a292157c1b010d61234661`。生产 TS/TSX 未改。
- 同宿主、同一短正文的普通/大字号对照：AX 正文高度从 **122pt 变为 190pt**；目视确认正文确实放大，URL 在大字号下换行，不以 AX 高度推算精确字形大小。
- 浅色 23pt：历史回复展开后出现完整合成引用末段，再收起成功，两个点击均 `changed:true`；页脚底部 786pt，底栏按钮顶部 858pt，未遮挡。
- 深色 23pt 长正文：通过显式屏内滑动到末尾，展开/再次收起均 `changed:true`；展开后 `请核对正文后再操作。` 完整可读，页脚底部 810pt，按钮顶部 858pt，保留 48pt 间隔。顶部操作与底部玻璃保持固定，返回后实际退出测试页。
- 固定使用 `preview=true`、无 `renderContext` 的合成数据与 no-op 邮件动作；未连接真实邮箱、未加载远程图片、未调用模型、未操作生产 Keychain/数据库。没有为此做网络抓包，零邮件 IO 结论来自已核对的隔离预览路径与未触发敏感按钮；不是通用性能或安全网络审计。
- 临时隔离入口 `Seek Plain Native QA 20261129` 构建检查 **0 TypeScript 诊断**；不是原工程含 npm 的全量检查，也没有重跑历史 562 项/55 项。独立只读复核已返回：源码和归档摘要一致、入口安全路径与字号映射成立，未替代主代理原生截图。
- 预览会在聊天工具切换后收起；早期点击未命中、跨工程 import 检查失败、`readList` 对单个超长文本的去重提前停止，均未计为通过。最终证据使用应用原生 `Safari.openURL` 打开隔离工程与短时本地真机服务完成。服务已关闭；临时工程已退出并移动到工作区 `reading-upgrade-plain-native-qa-20261129/`，不留在脚本列表。

工作区最终证据（原生截图已目视检查）：
- `reading-upgrade-plain-normal-native-20261129.jpg`
- `reading-upgrade-plain-large-native-20261129.jpg`
- `reading-upgrade-plain-light-expanded-native-20261129.jpg`
- `reading-upgrade-plain-dark-expanded-native-20261129.jpg`
- `reading-upgrade-plain-dark-recollapsed-native-20261129.jpg`
- 对应 AX/交互记录：`reading-upgrade-plain-light-normal-native-20261129.json`、`reading-upgrade-plain-light-large-native-20261129.json`、`reading-upgrade-plain-dark-scroll-native-20261129.json`、`reading-upgrade-plain-dark-fold-native-20261129.json`。

**仍未验**：accessibility1–5（28–53pt）、系统设置中动态切换字号、iPad/横屏/完整 VoiceOver；本轮 QA 明确把字号固定为 large / xxxLarge，没有改系统设置。真实远程图、许可生产持久化、真实模型及下文未实现能力仍未补齐。

## 上一轮交付结论与文档续作范围

核心阅读优化已接入 Seek 与外部邮箱的阅读链路，但用户原清单**并非全部完成**。本次续作核对了历史执行结果及现行文件，只补 README、本报告和机器可读验证记录，并把临时类型检查工程可恢复归档；没有再改 TS/TSX 业务代码，没有重跑邮箱、远程图片或语言模型，也没有把上轮结果记成此次新执行。

现行 108 份 TS/TSX 源码与原会话最终验证时完全一致：

```text
SHA-256: 3ac290eace77136b7f53fd6a31adf296815e2b04f6a292157c1b010d61234661
```

算法：以项目相对路径字符串排序全部 `*.ts` / `*.tsx`，依次向 SHA-256 写入 `UTF8(相对路径) + NUL + 文件原始字节 + NUL`。文档、script.json 和 npm 元数据不在此摘要内；这不是整个项目目录的摘要。

## 已接入的能力

### 1. 安全排版、字号与外观

- `mail-content.tsx` 以标签/属性白名单重建 HTML；去除邮件脚本、事件、原始 CSS、链接目标、表单、SVG、嵌入对象等，不执行发件人的代码。使用 ephemeral WebView、禁用邮件 JavaScript、严格 CSP 以及导航拦截。
- 仅固定宿主代码在独立的 `seek-reader-layout` content world 内处理排版、配色、字号、折叠和 GIF 状态，不接受来自邮件的脚本。不是“完全没有任何宿主 JavaScript”。
- 600px 等营销布局表优先清除固定尺寸并响应式堆叠；`rich-layout.ts` 必要时按可用宽度/内容宽度只缩放溢出的布局表，不整体缩小正文。数据表仍允许局部横向滚动，不承诺所有表格完全无横滚。
- 富文本环境读取系统字号和实际浅深色，更新字体映射及安全调色板并重新测量；图片不反色。纯文本与富文本共享 `mail-reader-type.ts` 的字号映射。
- 正文准备或失败时保留文字回退；高度有上限，未把离屏预览或无报错等同于原生正文已经显示。

### 2. 引用、签名与可点击文字

- `mail-reader-folds.ts` 识别受支持的历史引用、引用类标记及长签名，用安全披露结构默认折叠。固定 ResizeObserver/toggle 处理展开后的高度变化。
- `mail-plain-body.tsx` / `mail-reader-links.ts` 提供原生纯文本正文、历史回复/长签名展开、保守有界的 URL/邮箱/电话识别。
- 检测链接只接受经过校验的 HTTP(S)、简单 mailto 或 tel 形式；须用户确认后交给系统。不直接在正文 WebView 中导航，不自动拨号或发信。
- WebView 声明了系统 `dataDetectorTypes`，但不等于已接入完整 NSDataDetector 结构化结果。日期、地址、运单等不支持的处理链接给出安全说明，不能称为完整智能提取。
- 折叠为启发式规则，不保证识别所有邮件格式，用户仍可展开或切换纯文本核对完整内容。

### 3. 远程图片隐私与发件人许可

- `preferences.ts` 默认 `remoteImages: false`。只有 `imagePrivacyVersion === 2` 且显式 true 才接受全局自动加载；旧版本的隐式开启不会被当作许可。读取默认值不自动写入偏好。
- 支持本次加载/停止显示、确认后按账户保存精确发件人许可，以及撤销/清除许可。不是按域名或显示名放行；许可不代表发件人已经认证，地址可被伪造。
- `mail-image-policy.ts` 只把账户作用域与发件人的摘要标识保存到本机、不同步 Keychain；每账户最多 128 个许可，保存后回读核对，错误时不自动放行。不保存发件人明文或邮件内容到这些专用许可键。
- 蜂窝、计费、低数据网络及检查中/未知状态不自动加载；用户明确选择本次加载可以覆盖自动暂缓。预览无论设置如何均不请求远程图片。
- 已发出的图片请求不能撤回；停止显示/撤销许可不是网络撤销。许可后的 HTTPS 图片仍由 WebKit 加载，图片服务器可获知网络地址和阅读时间；不附带邮箱密钥，并设 no-referrer。

### 4. 图片尺寸、CID 和 GIF

- `mail-inline-images.ts` 对 related、唯一 Content-ID、实际字节数和位图文件头做校验；CID 映射最多 48 张、累计原始字节 1 MiB。HTML 中重复展开 CID 另有 2 MiB 字符预算，正文准备最多 128 张图片。
- 无宽度大图使用 max-width/auto height；声明为小图标或能够读到实际小尺寸的内嵌图不拉伸。
- 移除声明宽/高为 0 的图及已知 1–2px 像素；对可识别的内嵌 PNG/GIF/JPEG/部分 WebP 读取头部尺寸，过滤超过 16384 边长或 2400 万像素的图。这是有界头部检查，不是所有位图格式的完整验证或解码期降采样。
- 远程图只有在下载完成后才可能通过自然尺寸移除小像素，不能防止已经发出的追踪请求。未统一接管远程下载，不能保证远程大图的字节/解码内存上限。
- 可识别的 data GIF 或 `.gif` URL 初始不设置 src，点击“播放动态图”后才加载；收起移除 src。没有首帧预览，不能保证暂停已解码的动画，也不能识别所有无扩展名动图、APNG 或动画 WebP。

### 5. 清洗结果缓存与端侧摘要

- `mail-render-cache.ts` 版本 2 派生文档接入现有加密 SQLite `render` 记录，不创建明文 HTML 磁盘旁路。按账户作用域、消息、generation、正文/内嵌图及远程图策略指纹匹配，旧 generation 不能复活失效记录；缓存异常回退重新安全清洗。
- 开关、规则版本、源内容或内嵌图变化会失效缓存；正文删除/账户变更等沿用缓存桥的失效机制。外观、系统字号和运行时高度由宿主重新应用，不把原生控制器或测量结果作为跨邮件共享对象。
- `mail-reader-summary.tsx` 对至少 1200 个字符的正文提供按需端侧摘要；先检查 LanguageModelSession 可用性，不自动生成，不提供云端回退或工具调用。仅处理前 2400 个字符，截断明确提示，结果只在当前阅读状态内、不持久化。换信/退出丢弃迟到结果并 dispose 会话。摘要可能有误，不能代替原文或证明发件人可信。

## 未完成及平台能力边界

| 用户目标 | 当前状态 |
| --- | --- |
| WebView 预热、跨邮件复用池 | 未实现；当前每个阅读宿主独立控制器及生命周期隔离，不冒称全局复用。 |
| WKURLSchemeHandler、自定义 scheme 接管图片下载/缓存/限速 | 当前 Scripting 未暴露所需 handler；未实现，仍是许可后的 WebKit HTTPS/data 图片加载。 |
| ImageIO 解码期缩略/降采样 | 未暴露等价 CGImageSource 缩略管线；当前仅头部尺寸检查，不冒称降采样。 |
| GIF 首帧提取及完整播放控制 | 未实现；当前为受支持 GIF 点击后加载，无首帧缩略图。 |
| 完整日期、地址、电话、运单结构化识别 | 部分：系统检测类型声明及纯文本 URL/邮箱/电话识别，不是完整 NSDataDetector 数据提取。 |
| BIMI → 域名图标 → 首字母、NSCache + 磁盘 LRU | 现有首字母占位仍在，BIMI/DNS 验证/域名图标/专用头像缓存链未接入；不是已验证 BIMI 头像。 |
| QLThumbnailGenerator 附件缩略图 | 当前 Scripting 未暴露所需 API，未实现；原有按需导出流程不等于缩略图。 |

原生接口核查以原会话读到的 Scripting 文档/声明为准；后续 SDK 可能变化，应重新查询后再实现，不据此声称 Apple 平台本身不支持这些能力。

## 原会话验证证据（非本次重新运行）

### 离线运行：13 套，562 项断言

| 脚本 | 通过数 |
| --- | ---: |
| qa-reader-content-tests.ts | 31 |
| qa-image-mail-tests.ts | 43 |
| qa-reading-upgrade-tests.ts | 65 |
| qa-encrypted-cache-tests.ts | 30 |
| qa-tests.ts | 44 |
| qa-cache-isolation-tests.ts | 42 |
| qa-rich-layout-tests.ts | 59 |
| qa-render-persistence-tests.ts | 11 |
| qa-cache-service-tests.ts | 13 |
| qa-sync-protocol-tests.ts | 47 |
| qa-http-tests.ts | 63 |
| qa-spark-ui-tests.ts | 71 |
| qa-response-tests.ts | 43 |
| **合计** | **562** |

- 结果来自原会话已完成的 shell 调用，不把同一套复跑重复累加。无真实网络、真实邮箱、Keychain/Storage 访问、生产数据库写入或模型调用；SQLite 相关测试采用本轮合成内存/注入端口，`persistentDatabases: 0`。
- 另 `qa-reader-navigation-contracts.py` **55 项静态源契约检查通过**；不是运行交互，也不是 TypeScript 检查，不并入 562 运行断言。
- 完整 108 份逐字 TS/TSX 源码镜像在 Scripting 原生 SDK 下 **0 诊断**。镜像没有复制 package.json / package-lock 等 npm 依赖元数据，因此**不等于原工程含 npm 的全量类型检查通过**。原工程对共享 postal-mime 的读取权限阻挡仍然存在。
- 不与上一轮 805 或更早轮次的断言数直接累加；其中很多测试重叠。

### 原生合成 UI

原会话已查看真机浅/深色正文、大字号、历史引用展开后的高度、纯文本切换与滚动，以及合成摘要按钮结果。只用合成数据，没有调用真实摘要模型。

工作区保留图片：
- `reading-upgrade-dark-expanded.jpg`
- `reading-upgrade-light-large-summary.jpg`

原会话手机锁屏后停止操作，彼时最后一次 `mail-plain-body.tsx` 纯文本字号映射修正只通过源码镜像检查、未重新截图。**现已由本报告顶部最新补验覆盖 large / xxxLarge 的最终修正后原生显示**；较早纯文本画面仍不作为该修正的证据。

### 本轮没有完成的端到端/性能验证

没有重连真实 Seek/外部邮箱、真实远程图服务器、真实模型生成、发件人许可的生产 Keychain 持久化与重启回读；没有真实峰值内存/功耗/大规模邮件性能、弱网/网络切换全矩阵、iPad/横屏/完整 VoiceOver 验收。既有 3 GET 真实正文结果属于更早阅读修复记录，不是本轮图片或摘要验证。

## 本次收尾与后续操作

- 本次主代理已核对 JSON、测试计数、源码摘要、历史截图文件、文档引用与归档逐字一致性，结果通过；这是文件一致性复核，不是新的运行回归。另行委托的只读复核任务中断，未返回最终意见，**不记为独立审查通过**，也没有据此追加任何测试或功能验收结论。
- README 已同步默认关远程图、明确许可/受限网络规则、安全宿主脚本边界、缓存/摘要能力及未完成项。
- `READING-UPGRADE-VALIDATION.json` 保存各套历史通过数、来源会话和源码摘要，便于后续自动核对。
- 临时脚本项目 `Documents/scripts/Seek Reader Typecheck Temp` 在核对全部 108 份源码逐字相同、无独有业务文件后，已**移动而非删除**至本会话工作区 `reading-upgrade-typecheck-20261129/`。不再位于 scripts 目录；归档带临时 script.json，未作为应用运行，也未处理用户邮箱数据。
- 如需重做镜像检查，可将归档临时复制回 scripts 的独立目录，先核对/刷新源文件，再调用类型诊断；检查后移回工作区，切勿把镜像当主项目运行。
- 最终纯文本 large / xxxLarge 原生补验已完成，见顶部最新记录；后续可补 accessibility1–5、真实模型、许可持久化与远程图测试，后者应明确范围并注意隐私。受限底层能力需宿主 API 扩展，不能用 CSS 尺寸限制冒充解码期降采样。
