# 翻译与写作：云端 AI 接入优化

日期：2026-12-07

## 实际行为

- 删除云端生成时的逐次服务地址/模型/范围确认。用户在工作台选择「云端 AI · 使用已保存模型」，点击「开始 AI 处理」直接发送当前选定文字；不是打开邮件就自动上传。工作台保留范围与上传说明。
- 设置默认推荐 Scripting AI，使用 `Assistant.getProviders()` 读取**本地已配置**账号/模型元数据，用 `Assistant.presentModelPicker()` 原生选择器选模型。列表读取不等于远端 `/models` 刷新；未新增自配端点模型发现协议。
- 在本脚本本机 Keychain 保存精确 `providerID`/`modelId`，不更改 Scripting 全局默认，不读取/复制 Scripting 的凭据。Scripting 账号连接、密钥与登录仍由 App 自身管理。
- 原来的 OpenAI 兼容配置继续可用，旧 Keychain 记录保持兼容。自配密钥仍只存本脚本 Keychain，`synchronizable:false` + `first_unlock_this_device`；更换完整端点不能空白沿用旧密钥。
- 「验证并保存」只发送固定 `Seek Mail connection test.`，要求精确 `OK`，成功且页面/配置仍有效才保存。可显式选择「仅保存配置（不联网）」。验证失败不保存，不尝试别的账号或协议。
- Scripting 请求显式传 `providerID`、`modelId`；账号或模型删除、重名 ID、纯图片模型都拒绝，不使用默认账号或自动替换模型。已删选择仍可重新打开选择器恢复，但新选择必须显式保存。
- Scripting 独立请求携带非空自定义 `systemPrompt`，因此禁用 Assistant Tools；只传一条当前任务 user 数据，不创建聊天会话，不带邮件凭据、收发件人表单、图片、附件或过去结果。
- 继续使用原有纯语言核心的输入/段落/输出限额、JSON 数据封装、严格解析与原生纯文本结果。结果、当前/上次对照只在工作台状态，不新增 Storage/磁盘/SQLite 持久化。
- 无自动重试、无跨服务回退。停止时取消流、抛弃迟到结果；已发出的文字和服务端计费不能撤回。替换写信正文、朗读、移除配置的独立确认仍保留，复制仍为明确点击后的本机一分钟剪贴板。

## 改动范围

生产：新增 `mail-language-assistant.ts`；定向调整 `mail-language-service.ts` 的只读 `prepare()`、`mail-language-runtime.ts` 的配置分派、`mail-language-ui.tsx` 的直接执行、`mail-language-settings.tsx` 的模型选择与验证保存。没有改邮件账户、同步、缓存、归档或发送逻辑。

## 本轮实际验证

### 离线运行

| 测试 | 断言 |
|---|---:|
| `qa-mail-language-tests.ts` | 205 |
| `qa-mail-language-service-tests.ts` | 211 |
| `qa-mail-language-runtime-tests.ts` | 19 |
| `qa-mail-language-speech-tests.ts` | 18 |
| `qa-mail-language-assistant-tests.ts` | 379 |
| `qa-mail-language-ui-guards.js` | 37 |
| `qa-mail-language-identity-guards.js` | 11 |
| `qa-mail-language-settings-guards.js` | 32 |
| **8 套合计（含边界/脱敏断言，不等于独立场景数）** | **912** |

另 `qa-mail-language-contracts.py`：78 项源代码契约通过；`qa-mail-language-ai-manifest.py`：9 份生产模块镜像逐字一致。重复运行只计最终一次，不累加。

重点覆盖：固定账号与模型、缺失/损坏配置不发送、不覆盖；验证先于保存；等待期间配置变更不覆盖；重复点击锁；页面销毁/身份失效不应用；getProviders/流创建/读取卡住时取消与短测试超时；迟到流取消；文字+reasoning 有界、reasoning 不成为结果；错误脱敏；应用正文与复制安全。

### 真实联网

`qa-mail-language-ai-live.ts` 已运行一次成功：

- App 本地元数据有 2 个账号、12 个模型。
- 当时无已保存本功能配置，测试入口使用第一个已配置 Scripting 账号的默认模型 `cn:deepseek-v4.1-flash`，固定精确账号 ID 发出 1 次请求。
- 固定测试文字收到符合要求的 `OK`，`verified:true`。
- 读取邮件 0，配置写入 0，失败回退尝试 0。没有为了测试替用户保存选择或更改全局默认。

这证明该账号/模型在当时可联网完成简单文字请求，不代表所有模型、长文本或真实邮件任务都已验收。测试入口可再次显式运行，但会联网并可能计费，不属于普通离线套件。

### 类型与原生挂载

- 原工程完整 TypeScript diagnostics 被共享 `.npm-store/postal-mime/4.2.1` 读取权限阻挡；未改依赖或权限，也未声称全项目通过。
- 独立 `Seek Mail AI QA` 工程包含 9 份逐字生产模块及两个新增 TS 验证入口，完整无过滤检查 **0 diagnostics**。9 份生产模块摘要已用 SHA-256 复核。镜像不含 npm 元数据，不等价于全项目检查。
- 浅色设置、深色大字号设置、深色写作三个合成预览成功原生挂载。预览没有读生产配置、调用模型、系统翻译、朗读或剪贴板；不等价于真实触控/VoiceOver/逐像素验收。
- 类型镜像可恢复归档：`Documents/scripting-agent/workspace/seek-mail-language-ai-20261207/typecheck-source/`，不留在用户脚本列表。

## 保留边界

- 没有发送真实邮件文字，没有实际保存或删除生产 Keychain 配置，也未做跨重启保存/加载的真机验收。
- 取消与超时分支使用注入 fake reader；成功联网流由真实 Assistant 提供。取消传播是 best-effort，不能保证服务端立即停止生成或停止计费。
- Scripting 内置传输超时沿用 App 行为，可能早于本模块 80 秒截止；不绕过到直连或另一服务。流 API 不公开 finish_reason，无法像自配 HTTP 那样逐项验证供应商终止状态；仍有核心输出解析与长度校验。
- 自配 HTTP 服务只做模拟回归，未在本轮连接真实自配端点。服务端保留/计费遵从所选服务政策，不承诺云端不留存。

## 使用

1. 退出旧 Seek Mail 页面，从脚本列表重新运行，无需清缓存或重新绑定邮箱。
2. 打开「设置 → 翻译与写作」，选 Scripting AI →「选择 Scripting 模型…」→「验证并保存 AI 配置」。也可保留原自配连接。
3. 工作台选择云端引擎并点击「开始 AI 处理」，之后不再弹服务/模型/范围确认。首次保存仍由用户明确完成。
