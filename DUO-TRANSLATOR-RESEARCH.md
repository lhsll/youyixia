# Duo Translator → Seek Mail：功能调研与取舍

调研日期：2026-12-07。用户给定 <https://github.com/linuxscreen/duo-translator>，当时 GitHub 解析到 <https://github.com/linuxscreen/duo-translator>。默认分支 `master`，调研快照 `dda732a`，上游标记版本 v2.2.7（2026-11-23）。这是一次版本快照，不保证后续源码行号不变。

## 上游产品事实

Duo 是 WXT + React 的浏览器翻译与写作扩展，不是可直接嵌入 Scripting 的 SDK。README 中的核心功能：

- 网页双语翻译、原文/译文逐句高亮、段落翻译、站点选择器与样式规则。
- 选文翻译、词典、TTS、多服务结果。
- 输入框翻译、语法纠错、润色、正式/口语表达与写作工作台。
- 多种传统翻译与 AI 服务配置。
- YouTube 双语字幕、扩展快捷键、Google Drive / WebDAV 同步与 JSON 备份。

功能核对来源：

- [README](https://github.com/linuxscreen/duo-translator/blob/dda732a/README.md)
- `main/translateClient.ts`：块级翻译管线、原文节点保留。
- `main/aiService.ts`、`main/aiServiceShared.ts`：写作动作与批量翻译协议。
- `main/dom/sentence.ts`、`main/dom/sentenceHighlight.ts`：句子对应与高亮。
- `main/aiWriting/workbench.tsx`、`selectionPopup.tsx`：工作台、选文与多服务展示。
- `main/lang.ts`、`main/storage/translationCache.ts`：语言识别与缓存。
- [LICENSE](https://github.com/linuxscreen/duo-translator/blob/dda732a/LICENSE)：GPL-3.0。

## 邮箱原有结构

集成前已有 `mail-reader-summary.tsx` 按需端侧摘要；并非“没有 AI”。没有邮件翻译或写作辅助工作台。Seek / IMAP / Microsoft 共用 `SparkReader`，有两个正文受控的写信编辑器：`Composer` 与 `ExternalComposerView`。回复、转发仍通过这两个编辑器，不是独立编辑器。

## 本轮实际适配

| Duo 体验 | Seek Mail 实现 | 明确保留的边界 |
|---|---|---|
| 双语阅读 | 独立原生工作台，原文段落 + 译文，可关原文 | 不改原始邮件、HTML 或已读状态；不是逐句高亮 |
| 选文/段落翻译 | 完整正文、段落菜单、手动输入/粘贴选文 | 未接管系统文字选择菜单，不是悬浮划词卡 |
| 词典/TTS | 短选文的模型释义、系统 Speech 朗读 | 释义是模型生成，不是权威词典；不抓取词典网页 |
| 输入框写作 | 翻译、纠错、润色、精简、正式表达 | 原文语言保持；结果核对后才替换完整正文；选段结果只供复制 |
| 多服务 | Apple 系统翻译、可用设备上的端侧写作、用户配置的 OpenAI 兼容 AI | 不是多云并发；上次同输入/目标语言结果只在当前页对照 |
| 服务配置 | OpenAI / DeepSeek / OpenRouter 预设 + 自定义兼容地址 | HTTPS 标准端口、完整 chat/completions 路径；不是 Gemini / Claude / Ollama 原生协议适配 |
| 翻译缓存 | 不新增持久化译文缓存 | 原文与译文只留当前工作台；关闭丢弃 |

不适用或未移植：网页 DOM 重写、站点规则、鼠标悬停、浏览器快捷键、YouTube 字幕、云同步、自动语言跳过、流式结果、差异高亮、HTML 版式保持与后台自动翻译。原邮箱缓存、签名、发信确认和待核对锁不变。

## 安全取舍

- 默认系统翻译；不会打开即翻译或后台批量上传。
- 自配 AI 每次显示精确服务地址、模型与文字长度，确认后只发送工作台选定文字。正文自身可能含验证码、签名、地址与历史回复，用户须先核对范围。
- 邮箱凭据、收件人表单、图片与附件不作为额外上下文发送。不从邮件中的链接决定 AI 端点。
- AI 密钥和配置使用独立本机 Keychain 记录；同地址留空可保留密钥，换地址必须重新输入。损坏/不可读记录不能被自动覆盖。
- 邮件是 JSON 数据而非指令；模型没有工具；结果只作为原生纯文本显示。此策略不保证模型不会错误翻译事实，发送前仍须核对。
- 不使用未公开承诺稳定的 Google / Microsoft 网页翻译端点，不自动重试或改用云端。

## 许可证说明

本轮借鉴功能需求与交互理念，新增服务、提示词、校验和原生界面独立编写，没有把上游扩展源码、提示词原文、样式、Logo 或依赖打包进 Seek Mail。上游 GPL-3.0 声明见 `THIRD-PARTY-NOTICES.md`。若未来实际复制或改编其受保护实现，应另行审核许可证义务；本文件不作法律结论。

验证结果与未测范围以 `DUO-INTEGRATION-REPORT.md` / `DUO-INTEGRATION-VALIDATION.json` 为准，不以此调研文档中的上游能力替代本客户端实际交付。
