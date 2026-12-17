# 邮一下 · Mail

在 [Scripting](https://scripting.fun)（iOS）里运行的原生邮件客户端，聚合多个外部邮箱。不是独立 IPA。

## 用途

- 在 iPhone 上把 NodeSeek Mail 与常用邮箱收进一个原生收件箱，减少在多个 App 和网页之间切换
- 适合想长期离线查阅、又不希望邮件正文以明文存在手机上的场景
- 需要提醒时只推送未读数量，不下发主题、发件人或验证码
- 所有连接由手机直接发起，不经过自建服务器中转；不提供群发、自动收发或营销能力

## 界面与代码

| 聚合收件箱引擎 | IMAP 增量同步 |
| --- | --- |
| ![聚合收件箱引擎](docs/screenshots/inbox-engine.png) | ![IMAP 增量同步](docs/screenshots/imap-sync.png) |

## 功能

### 收件箱
- Spark 风格聚合收件箱：Seek 多邮箱与外部账户按到达时间归并，单个来源失败不影响其它来源
- 全部 / 未读 / 星标筛选，按账户切换；日期分组、账户色条、未读点
- 左右滑动归档 / 删除，动作即时反馈，服务器确认后才计为成功
- 经典 Seek 收件箱、垃圾邮件、回收站保留在「更多功能」

### 账户
- Seek：API Key、多邮箱、文件夹、标签、联系人、过滤规则、签名、用量
- 外部邮箱：QQ / Foxmail、Gmail（应用专用密码）、Microsoft（设备代码 OAuth）、任意隐式 TLS 的 IMAP/SMTP
- 外部账户默认只读，可添加多个；IMAP 会话复用与超时重试

### 阅读
- HTML 白名单清洗并禁用邮件脚本；纯文本正文直接原生渲染
- 远程图片默认关闭；内嵌 CID 图片按策略显示，GIF 点击后才播放
- 翻译正文 / 选段释义；写作助手支持翻译、纠错、润色、精简、正式表达、词句释义（系统翻译、端侧模型或 Scripting AI / 自配 OpenAI 兼容服务）
- BIMI 域名 Logo（仅视觉提示，不代表身份认证）

### 搜索与缓存
- 服务器搜索结合已同步本地内容的全文搜索
- AES-256-GCM 加密 SQLite 离线缓存，容量与保留期可调，密钥只在本机 Keychain
- 增量同步：IMAP UIDVALIDITY / CONDSTORE、Microsoft Graph delta、Seek offset 分页

### 写信与附件
- 纯文本写信、回复、转发，发送前确认发件人、收件人与正文
- 附件经系统 Files 面板导出；Seek 单文件 25 MiB，外部 IMAP 8 MiB

### 通知
- 本机提醒：前台空闲检查，只含新未读数量
- N1 后台提醒：可选部署只读 Python 服务，未打开脚本时也能推送数量提醒

## 快速开始

1. 在 iOS 上安装 [Scripting](https://scripting.fun)。
2. 把本目录放入 Scripting 的 `scripts/` 或作为项目导入。
3. 在 seek.li 开发者控制台创建 `sk_live_` API Key（只勾选需要的权限），在「设置 → Seek Mail API 连接」验证并保存。
4. 需要其他邮箱时，从「管理邮箱账户」添加；IMAP 账户需要授权码或应用专用密码。
5. 需要后台提醒时，按 [N1-BACKGROUND-SETUP.md](N1-BACKGROUND-SETUP.md) 填写 `mail-background-config.ts`。

## 安全与隐私

- API Key、外部邮箱密码与 Microsoft Token 只存本机 Keychain，不写入偏好、日志或代码
- 离线缓存使用 AES-256-GCM 加密；全文索引只在内存中构建
- 邮件 HTML 走白名单与 CSP，禁用脚本和页面导航；远程图片默认关闭
- 写操作防重复提交；发送、移动、删除结果不明时锁定，并提示先到网页核对

## 待开发

- **后台**：APNs / FCM 原生推送、常驻 IMAP IDLE、不依赖 N1 的后台同步
- **协议**：Gmail API history、完整 QRESYNC、同邮箱按 UID 分片多连接、附件分部懒下载、STARTTLS、Gmail OAuth 登录
- **功能**：已发送列表、回复线程、定时发送、草稿持久化、附件关联发信、邮件原始 MIME、邮箱设置修改
- **阅读**：Microsoft Graph 附件导出、远程图片代理、GIF 首帧预览、WebView 复用与预热池
- **分发**：独立 IPA（当前只能在 Scripting 内运行）

## 文档

- [N1-BACKGROUND-SETUP.md](N1-BACKGROUND-SETUP.md) — 后台提醒配置步骤
- [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) — 第三方组件说明
- 设计与验证报告：`*-REPORT.md`、`*-VALIDATION.json`

## 许可

MIT，见 [LICENSE](LICENSE)。
