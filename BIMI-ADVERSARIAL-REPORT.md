# BIMI 自动域名 Logo 对抗性审核

日期：2026-12-07  

> **主代理最终复验补记**：最终 `qa-bimi-adversarial-tests.ts` 为 **484 项硬断言、0 失败、`gaps: []`**（任务 `6E055026-5D1D-439A-9FC2-EE34F6A51AC6`）。下文保留并行审查当时的过程快照，不作为现行待办：TXT 引号前空白、只有证书/无 Logo 的 `no-logo` 状态、`TC: 1` 拒绝和 `V=` 标签兼容均已修复，并把 4 个 gap 升级成通过的硬断言。`spark-components.tsx` 当前已有可见的「Logo 未验证」标签；阅读页同时有精确地址。默认开启为本次用户明确要求自动识别后的产品选择，已在 README/最终交付说明第三方 DNS/Logo 隐私并提供独立关闭；不假装已经取得额外弹窗同意。最终服务/公共联网/类型与原生验证以 `BIMI-REPORT.md`、`BIMI-VALIDATION.json` 为准。

范围：`mail-bimi-core.ts`、`mail-bimi-svg.ts`、`mail-bimi-service.ts`，并核对 `mail-bimi-runtime.ts` / `mail-bimi-ui.tsx` 的认证措辞。  
测试：`qa-bimi-adversarial-tests.ts`，纯函数离线运行，未访问网络、Keychain、Storage、磁盘缓存或原生 UI。

## 并行审查时的运行结果（已由顶部复验更新）

```text
scripting-ts run qa-bimi-adversarial-tests.ts
suite: bimi-adversarial-offline
passed: 480
failed: 0
gaps: 4
networkRequests: 0
keychainAccesses: 0
persistentStorageAccesses: 0
```

`gaps` 是互操作/正确性观察，不是安全不变量失败；安全断言全部通过。

## 生产补丁复验（硬断言）

主代理补丁落地后重新运行，以下项已从 gap 提升为硬断言并通过：

- `bimiLogoUrl` 现在重建小写主机名（`HTTPS://CDN.EXAMPLE.COM/Logo.SVG` → `https://cdn.example.com/Logo.SVG`），避免 `response.url` 精确比较的大小写偏差。
- `publicBimiAddress` 显式拒绝首尾空白；IPv4 与 IPv6 空白样本均拒绝。
- SVG `fill/stroke` 只允许引用渐变，`clip-path` 只允许引用 `clipPath`；两类目标类型混淆均拒绝。
- 只放在 `defs/clipPath/gradient` 内的形状不再计作可见 `hasShape`，defs-only 文档拒绝。
- `viewBox` 中的 `%` 拒绝（补丁新增）。
- 紧凑路径小数 `.5.5` 已由补丁中的受限 tokenizer 接受；测试改为硬断言“当前接受”，不再列为 gap。若产品仍希望保守拒绝，需要回退该 tokenizer 段落。

## 结论

1. **没有发现 SVG XSS 绕过。** 消毒器在交给原生 SVG 前重建标签/属性，拒绝 `script/style/image/use/a/foreignObject/text`、`on*`、`href/xlink:href`、DOCTYPE/ENTITY/PI/CDATA、外部 `url()`、递归 clip-path 和已定义类型不符的引用；输出被重新转义。
2. **没有发现地址预检绕过。** IPv4 覆盖 0/8、10/8、127/8、169.254/16、172.16/12、192.168/16、100.64/10、192.0.0/24、192.0.2/24、192.88.99/24、198.18/15、198.51.100/24、203.0.113/24、224/4；IPv6 只放行 2000::/3，并排除 Teredo、benchmark、ORCHID、6to4、2001:db8、3fff::/20、ULA、link-local 和 NAT64。
3. **数据模型没有“已认证/已验证”字段。** `BimiResult` 只有 `status/svg/logoUrl/certificatePublished`；`certificatePublished` 仅表示记录声明了 `a=` URL，不代表 VMC/CMC 证书链、DMARC 或邮件身份已验证。UI 目前把它解释为“记录声明了证书地址，但未校验证书”。
4. **UI 没有公然的认证徽章**，阅读页文案明确写“未验证这封邮件的 DMARC、VMC/CMC 证书链及 Logo 绑定；发件地址仍可能被伪造”，并显示精确发件地址与可见的“BIMI 域名 Logo · 未验证”；列表行 accessibilityLabel 也已标注未验证。但视觉列表仍只有品牌 Logo，仍有“看起来像认证”的 UX 风险，见下。

## 审查时的建议（最终处置见顶部）

### P1｜自动发现默认开启，首次启动没有用户确认

`mail-bimi-runtime.ts` 的 `normalizeBimiEnabled(value)` 对 `null/undefined/true` 都返回 `true`。因此未保存过设置时 BIMI 自动查询是**开启**的；`BimiSettingsSection` 的确认对话框只在用户从关到开时出现，首次安装不会出现。列表/阅读页一出现就会把发件域名发给 Cloudflare DoH。

- 影响：隐私预期与“privacy-minded”定位不一致；用户未明确选择就产生第三方域名查询。
- 建议：默认改为 `false`，或首次展示显式同意卡片；保留蜂窝/计费/低数据/未知网络暂缓。
- 相关：`mail-bimi-runtime.ts` `normalizeBimiEnabled`、`getBimiEnabled`、`BimiSettingsSection`。

### P1｜列表页视觉上仍只有品牌 Logo；未验证提示目前主要靠无障碍标签

`spark-components.tsx` 在 `avatars` 列表样式下调用 `BimiSenderAvatar`，头像容器仍是 `accessibilityHidden`；Logo 来自发件域名的 DNS 记录，**不校验这封邮件的 DMARC/身份**。攻击者伪造 `From: ceo@bank.com` 时，只要 bank.com 发布了 BIMI Logo，列表里就会显示银行官方 Logo。用户可能把“品牌 Logo”理解成“已认证”，尤其 Gmail 等产品只在认证通过时显示 BIMI。

- 进展：列表行 `accessibilityLabel` 已包含“BIMI 域名 Logo，邮件身份未验证”；阅读页已显示精确 `mail.fromAddress` 和可见的“BIMI 域名 Logo · 未验证”。
- 影响：视觉列表仍没有可见文字标签；BIMI 仅证明“该域名发布过 Logo”，不证明“这封信来自该域名”。
- 建议：在头像旁加可见的“域名 Logo · 未验证”小标签，或仅阅读页显示品牌 Logo；不要只依赖无障碍标签。
- 相关：`mail-bimi-ui.tsx` `BimiLogoImage`、`BimiSenderAvatar`；`spark-components.tsx` 列表行；`spark-reader.tsx` 阅读页头部。

## 审查时的互操作/正确性问题（以下四项已修复）

| 级别 | 位置 | 问题 | 建议 |
|---|---|---|---|
| P2 | `mail-bimi-core.ts` `parseBimiRecord` / `bimiRecordFromDns` | 合法但只含 `a=` 的 VMC 记录（`v=BIMI1; a=https://...`，无 `l=`）被归为 `invalid-record`。UI 会显示“域名记录无效或不唯一”，这对 VMC-only 记录是误导。 | 仅做 Logo 发现时，把“无 l= 但有 a=”归为 `unsupported-logo`（或 `not-found`），不要叫 invalid。 |
| P2 | `mail-bimi-core.ts` `bimiRecordFromDns` | 候选正则 `^\s*v\s*=\s*BIMI1...` 对标签名大小写敏感，而 `parseBimiRecord` 对标签名不敏感。`V=BIMI1; l=...` 会被漏掉并报 `not-found`。 | 只对 `v` 标签名做大小写不敏感匹配，`BIMI1` 值仍保持大小写敏感。 |
| P3 | `mail-bimi-core.ts` `decodeDnsTxt` | 首个引号前有空白时走“未加引号”分支，返回带引号的原文，导致候选正则漏掉。DoH JSON 通常会去掉这种空白，影响有限。 | 跳过前导空白后再判断是否以 `"` 开头。 |
| P3 | `mail-bimi-core.ts` `parseDnsAnswer` | 只拒绝 `TC === true`；`TC: 1` 会被当作未截断。 | 用 `item.TC` 真值判断，或只接受 `false/undefined`。 |

## 服务层审核

**做得好的部分：**

- `readBimiText` 有状态码、MIME、重定向取消、`response.url` 精确比较、`Content-Length`/`expectedContentLength` 和流式解压后字节上限；`no-store/no-cache` 置 0，`max-age` 上限 86400。
- `discover` 只查 `default._bimi.<domain>`，不猜父域，不读 `BIMI-Location`，不读原始邮件 `Authentication-Results`；失败状态固定，不记录域名/URL/原生错误。
- `BimiResolver` 仅会话内缓存：2 并发、26 个 job、96 条/2 MiB、正负 TTL、in-flight 去重、epoch/cancel 防止取消后写缓存；超时/取消不污染缓存。
- Logo 主机先查 A+AAAA 并逐个做公网地址预检，非公网直接 `unsafe-host`，不下载 SVG。

**残余风险（非当前可利用漏洞，建议加固）：**

1. `readBimiText` 没有检查 `response.redirected === true`；目前依赖 `handleRedirect: () => null` + 状态码 + URL 精确比较。建议像 `mail-language-service.ts` 一样显式检查 `redirected`。
2. 注释写“No cookies”，但 `RequestInit` 没有 `credentials`/`cache` 选项；无法从代码层保证平台不会附带该主机的 Cookie。建议做一次运行时验证，或在文档中改为“不主动设置 Cookie/Authorization”。
3. A/AAAA 预检与实际 Logo fetch 是两次独立解析，理论上存在 DNS rebinding 窗口；HTTPS 证书校验把影响限制得很低，但若要更强保证，需要把 fetch 固定到预检地址（若平台 API 支持）或至少记录这一残余风险。
4. `Promise.all([dns(A), dns(AAAA)])` 中一个失败时，另一个不会被立即 abort，会继续到自身 6s 超时/20s 总超时；影响很小。
5. `BimiLogoImage` 直接信任 `result.svg`；当前唯一生产者是消毒后的 resolver，但组件是导出的。建议组件内再消毒一次，或用 branded type 限制“只能传消毒后的 SVG”，防止未来调用方传入原始 SVG。
6. 解码后遇到 U+FFFD 一律拒绝；合法 SVG 若包含 U+FFFD 字符也会被拒。BIMI Logo 几乎不会需要，属于可接受的保守行为。

## UI 认证措辞核对

- `BimiLogoImage`：`accessibilityLabel="BIMI 域名 Logo，邮件身份未验证"`——正确。
- `BimiReaderDetails`：`已发现域名发布的 Logo · 未验证`；`记录声明了证书地址，但未校验证书。`；`未验证这封邮件的 DMARC、VMC/CMC 证书链及 Logo 绑定；发件地址仍可能被伪造，请勿仅凭 Logo 信任邮件或链接。`——正确，且明确。
- 设置页：`Logo 仅用于辨认域名，不代表这封邮件已通过身份认证。`——正确。
- **不要**把 `certificatePublished` 映射成勾选/盾牌/“BIMI 认证”；它只是 `a=` URL 是否存在。若未来要显示认证，必须另做 DMARC 对齐/通过 + VMC/CMC 证书链 + Logo 绑定校验，本模块不提供这些结论。

## 复现

```bash
cd "/path/to/scripts/Seek Mail"
scripting-ts run qa-bimi-adversarial-tests.ts
```

测试文件：`qa-bimi-adversarial-tests.ts`  
机器可读结果：`BIMI-ADVERSARIAL-VALIDATION.json`

## 边界

- 本次只运行纯 `mail-bimi-core.ts` / `mail-bimi-svg.ts`；没有真实 DNS/HTTPS、没有 `BimiResolver` 集成测试、没有 Keychain/Storage/生产缓存、没有原生 UI 截图。
- 未做全项目诊断，避免与主代理并行修改冲突。
- 服务层结论来自静态审核；`URL` 主机大小写行为已用 `scripting-ts eval` 实测。
