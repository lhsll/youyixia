# AI 助理来源：完整邮件正文阅读

日期：2026-12-07

## 本次行为

- AI 回答下方的邮件来源增加「查看完整邮件」和无障碍提示；点击后在助理上方打开只读完整正文页。
- `MailChatReader` 复用既有 `SparkReader`，支持 HTML/纯文本切换、受控内嵌图与原有图片隐私策略；完整正文不受 AI 每封 4,000 字符摘录限制。
- 返回按钮标为「返回 AI 助理」，只关闭当前阅读页；不关闭、重建或清空助理会话。
- 打开和刷新只读邮件，不自动标记已读、加星、归档、删除、恢复或发信。
- 完整阅读不会修改 AI 来源快照，也不会因打开来源而扩大原 AI 对话的上传上下文。既有翻译入口仍是用户主动执行的独立功能。
- 读取失败显示安全错误和重试入口，不把已截断摘录冒充完整正文；主动重试会强制重新读取。重新读取时会清除当前阅读页旧正文，以免失败后误以为是刷新结果。
- 本次“完整”指完整正文；没有增加附件列表/导出入口。原阅读器的长签名、历史回复折叠仍可展开，超长富文本沿用现有安全渲染与滚动策略。

## 实施点

- `mail-chat-source.ts`：新增 `MailChatReaderContent` / `readFull`，按捕获的账户 scope、缓存 generation、来源和完整消息身份读取；IO 前后核实。Seek 走既有 `getMailForReader`；外部走 `getForReader(..., 'interactive', cancelled)`。外部返回 HTML、正文和受限内嵌图；Seek 日期保留 receivedAt/createdAt 回退。
- `mail-chat-reader.tsx`：新建薄宿主，只有正文读取与刷新，无邮件写端口；阻止双击，关闭/失效后的结果不再写入组件状态。嵌套展示不调用 `Script.exit()`。
- `mail-chat-ui.tsx` / `unified-ui.tsx`：显式绑定实例方法与按需打开函数，传递助理存活检查，不走带收件箱写操作的详情入口。无完整读取端口的旧离线入口保留摘录回退。
- `spark-reader.tsx`：仅新增可选的返回无障碍标签和只读说明；原调用保留原默认值。
- 新增 `qa-mail-chat-reader-guards.js` / `qa-mail-chat-reader-preview.tsx`；扩展来源测试和聊天合成预览。

## 验证

### 运行与守卫（8 套，450 项）

| 套件 | 数量 | 类型 |
| --- | ---: | --- |
| qa-mail-chat-source-tests.ts | 87 | 注入假 IO 的原生运行测试 |
| qa-mail-chat-tests.ts | 80 | 只读 AI 数据/任务离线运行测试 |
| qa-mail-chat-folders-tests.ts | 81 | 假目录/协议运行测试 |
| qa-reader-content-tests.ts | 31 | 正文与安全渲染离线运行测试 |
| qa-reading-upgrade-tests.ts | 65 | 阅读增强离线运行测试 |
| qa-mail-chat-ui-guards.js | 32 | 生产动作提取与静态守卫 |
| qa-mail-chat-reader-guards.js | 30 | 生产加载/关闭/来源打开动作提取与静态守卫 |
| qa-mail-chat-chrome-guards.js | 44 | 顶部原生结构静态守卫 |

另通过 `qa-reader-navigation-contracts.py` 55 项和 `qa-reader-error-contracts.py` 35 项静态契约。总计 540 项，不将源代码契约称为真机手势测试。

新覆盖：超过 4,000 字符的完整正文和末尾标记、HTML-only、CID 图、源文件夹保留、显式强制刷新、引用快照不变、返回后对话对象不变、双击互斥、失败恢复、关闭后迟到完成/失败丢弃、错误打码、跨账户/文件夹/消息/邮箱/类型/代次不匹配拒绝。

### 类型

- 原项目诊断仍被既有 `.npm-store/postal-mime/4.2.1` 沙箱读取权限阻挡，不宣称全工程类型检查通过。
- 包含真实 `unified-ui` 入口和全部本次修改组件的本地依赖闭包，共 88 个 TS/TSX 文件，逐字复制，不增补类型桩、不删改依赖实现、不改生产包元数据；隔离镜像诊断为 0。
- 清单与 SHA-256：`Documents/scripting-agent/workspace/seek-mail-chat-full-reader-20261207/typecheck-manifest.json`。该检查不含受限 npm 包图。

### 原生挂载

- 完整阅读页浅色、深色 xxxLarge 失败页、深色 xxxLarge 已填充聊天页均成功挂载。
- 浅色抓图仅有工具间接描述，不能据此宣称完整视觉、底部滚动、触控、键盘、VoiceOver 或真实邮箱端到端验收。

## 真实数据与边界

- 本次测试没有读取真实邮箱、调用真实模型、改写邮件或生产账户配置。
- 正文沿用现有加密缓存设置；不宣称零磁盘痕迹。Seek 现有读取接口不支持取消：关闭页后正在进行的请求可能完成并进入缓存，但不能再显示到关闭页。外部读取使用既有取消谓词。
- 未验证真实邮箱里邮件移动/删除后的服务端返回、网络失败恢复和附件导出；不宣称已联测。
