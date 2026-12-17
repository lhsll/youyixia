# BIMI 域名 Logo 自动识别

日期：2026-12-07。用户请求：添加自动识别 BIMI（品牌认证 logo）。

## 交付范围

已实现 **BIMI DNS Logo 发现**，而非完整 BIMI 邮件认证。现有 Seek、IMAP 与 Graph 数据契约没有可直接信任的 BIMI 认证结论，原始 `Authentication-Results` / `BIMI-Location` 不提升为可信身份；不显示认证勾。

- 按精确、归一化的 ASCII/punycode From 域名查 `default._bimi.<domain>`，不猜父域，不读邮件头中的任意图片地址。固定 Cloudflare JSON DoH；单个有界 CNAME 链、TXT 分块与转义、多记录歧义/截断/格式严格处理。
- `v=BIMI1` 版本值精确；标签名兼容大小写。有效的空 `l=`、仅 `a=` 或缺少 `l=` 为 `no-logo`，不误报无效记录，也不会下载证书。
- 只取 HTTPS 公开域名 URL；拒绝用户信息、非默认端口、fragment、IP/本地域与异常字符。下载前对主机 A/AAAA 做全地址公网预检；拒绝重定向、非 200、非 SVG MIME、超限声明/解压后响应。
- SVG 仅接受 Tiny PS 1.2 根声明和正方形 viewBox，重建有限的无活动几何/渐变/剪裁白名单后交给原生 `SVG code`。禁止脚本、事件、href、外链/内嵌图片、use、文本渲染、DTD/实体/PI/CDATA、递归剪裁和引用类型混淆。不是完整 SVG Tiny PS 规范验证器，复杂 Logo 可能保守回退。
- 头像列表替换首字母；没有 Logo/失败仍显示首字母。默认简洁列表不变，不为隐藏头像做查询。列表显示「Logo 未验证」，阅读页有 Logo 时同时显示精确发件地址与「BIMI 域名 Logo · 未验证」；折叠详情解释 DMARC/证书/绑定均未验证。
- 设置 → 邮件查看器 → BIMI 品牌 Logo：独立开关与清除本次缓存。与正文远程图片许可分离；按用户本次明确自动识别请求，未设置时默认开启，不是复用旧图片许可。重新由关到开会再次说明隐私。
- 仅前台、页面实际出现且非预览时发起查询；列表在阅读/侧栏/弹窗/同步与操作期间暂停。每阶段重查网络，蜂窝、计费、低数据、未知路径暂缓。前后台/页面消失、关开关或清缓存有取消和旧轮次拒收。

## 隐私、预算与缓存

- 仅发送待查询域名与公共 Logo URL，不传完整邮箱地址、正文、附件、账户或邮件 ID、Authorization/Referer/Cookie。Scripting 文档说明 fetch 不自动收发持久 Cookie；代码不主动设置。固定公共联测例外只用公开 `paypal.com`，不读取邮件。
- DNS 与 Logo 站点仍可见网络地址、域名与时间；已经发出的请求无法撤回。用户可关闭 BIMI，不影响正文显示和原有图片权限。
- 单个 DNS JSON ≤32 KiB；SVG ≤64 KiB 解压后字节；SVG ≤768 元素、≤24 层，路径/坐标另有限额，原生画布固定 128×128。每次 HTTP 6 秒、整条链 20 秒；无自动重试。
- 全局最多 2 个域名任务、24 个等待任务。同域共享在途；取消未执行行即时移出队列。会话内 LRU ≤96 条/2 MiB；正缓存受 DNS/CNAME/地址/HTTP max-age 与 24h 上限约束，no-store/no-cache/TTL=0 不写正缓存。无记录/无效等有限负缓存；没有新磁盘域名历史、Keychain 或生产缓存写入。

## 验证

只计每套最终一次成功，不把重复运行或 gap 计为通过。

| 离线运行 | 断言 |
|---|---:|
| qa-bimi-tests.ts | 112 |
| qa-bimi-adversarial-tests.ts | 484 |
| qa-reading-upgrade-tests.ts | 65 |
| qa-reader-display-fix-tests.ts | 81 |
| qa-spark-ui-tests.ts | 71 |
| **合计** | **813** |

另：`qa-bimi-contracts.py` 60 项、`qa-reader-layout-contracts.py` 6 项静态检查；静态不算运行断言。

- 包含模拟有界 HTTP 流、MIME/大小/重定向、同域去重、TTL/no-store、负缓存、LRU、2 并发/队列压力、取消/清空迟到响应、私网地址拒绝、SVG 攻击与预算样本。4 个格式兼容 gap 全部修复为硬断言，最终 `gaps: []`。
- 原工程 diagnostics 仍被共享 `.npm-store/postal-mime/4.2.1` 读取权限阻挡，未改依赖或权限。全部 **199 份 TS/TSX 逐字镜像**（不复制 npm 元数据）完整检查 **0 diagnostics**。不能等同原工程含 npm 的全量检查通过；SHA-256 清单在归档镜像中。
- 原生合成挂载：BIMI 浅色组件、深色 xxxLarge 组件、深色 xxxLarge 设置、真实统一阅读器合成邮件，以及真实设置阅读路径均执行成功。浅色输出曾生成截图及媒体描述；不声称像素级、触控、VoiceOver 或所有真实 Logo 的视觉验收。后续生产补丁为格式/清洗/取消及可见性守卫，未重做浅色截图。
- **固定公共域名真实集成**：`qa-bimi-public-probe.ts` 成功完成 `paypal.com` 的 TXT/A/AAAA/SVG 共 4 次公共请求，得到清洗后 845 字符 SVG，声明证书地址。不是读取用户邮件，也不是验证 PayPal 邮件、DMARC 或证书；未挂载该真实 Logo 到生产邮箱页面。

## 明确保留的边界

1. 域名发布 Logo ≠ 此邮件来自该域名。伪造 From 仍可能触发该域名 Logo；UI 不以此降低钓鱼警告或隐去地址。未做 DMARC/DKIM 重验、VMC/CMC 证书链/有效期/撤销和 Logo 哈希绑定，不能标“品牌已认证”。
2. 默认 selector、精确域名与受限 SVG 会漏掉一些品牌；不支持父域回退、邮件自定义 selector、证书内嵌 Logo 或跨脚本运行头像缓存。
3. 公网 A/AAAA 预检不等于把 URLSession 连接固定到该 IP；仍有独立解析/DNS rebinding 窗口，HTTPS 信任链仍由系统核验。没有宣称完整 SSRF 消除或完整网络沙箱。
4. 取消/超时依赖原生 fetch 的 AbortSignal，已发请求与域名暴露无法撤回；没有真实后台事件、蜂窝切换、跨进程重启、设置持久化端到端、所有提供商真实邮件/手势联测。UI/runtime 相关部分有静态接线核对，不能冒称已做系统事件全链路验收。

## 使用

退出旧 Seek Mail 页面，从脚本列表重新运行，无需清缓存或重绑邮箱。阅读页自动识别；列表需要在「设置 → 收件箱」开启「显示发件人头像」。BIMI 独立控制在「设置 → 邮件查看器」。
