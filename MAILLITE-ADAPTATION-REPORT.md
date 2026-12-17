# MailLite 本地提码与确认链接适配 — 收尾报告

日期：2026-12-06（Asia/Shanghai）。本报告记录“完善 SeekMail”续接的最终离线复核，不将原会话测试次数累加成覆盖数。

## 状态

**本轮可离线完成的收尾已完成**：旧静态断言修正、最后改动后的完整源码镜像类型复核、验证报告同步及本轮临时工程归档。原工程含 npm 依赖的全量类型检查仍被环境权限阻挡，真实账户/原生动作端到端未测，不能据此称产品级完整验收。

## 参考与实现范围

- 用户提供项目：<https://github.com/jzPPP3333/MailLite>，上一会话保留的参考快照 `4a6dbe70667f204e9fd1fb128e604e848465259e`，主要参考 `internal/otp/extractor.go` 与对应测试类别。署名及 MIT 许可见 `THIRD-PARTY-NOTICES.md`；本续接未重新拉取或运行上游程序。
- `mail-smart-actions.ts` 为独立编写的有界本地识别引擎。识别中英文验证码（4–8 位数字、5–8 位混合字母数字，兼容全角和常见分组）及最多 3 条确认/激活/登录/重置 HTTPS 链接。歧义不自动选码，限额有提示。
- `mail-reader-smart-actions.tsx` 挂在 `spark-reader.tsx` 的共用阅读器中，适用 Seek、IMAP、Microsoft 已打开的邮件。初次原生视图挂载后再做识别，不新增 WebView，不额外读取正文。
- 链接显示实际目标域名；复制或查看均为显式动作。打开前显示完整地址与影响，再检查当前身份/缓存世代后交给浏览器。规则命中不是域名认证或安全背书，不预取链接。
- 复制申请 `localOnly: true` 和 60 秒原生 `expirationDate`，只写文本，无读取剪贴板、无较弱回退、无定时器清空后续用户内容。到期行为是系统请求，本轮未实际测量系统清除。
- 不额外持久化或上报派生验证码/链接，不调用云端 AI，不自动扫描其它邮件。已有原始正文缓存策略不变。
- 保留原有账户、同步/缓存、收件箱和滑动服务器写操作逻辑。本轮不移植 Go 后台、TeleMail、IDLE 常驻、代理分流、推送或桌面托盘能力。

## 续接实际修复

1. **旧静态契约失配**：原测试只匹配 `pending.current || !isCurrent(key)` 的旧合并写法，当前实现已分离防双击和账户失效提示。已改成分别验证守卫及先后顺序，并覆盖锁定、释放与预览短路，没有回退生产逻辑来迁就旧测试。
2. **中途失效导致按钮一直禁用**：原 `finally` 只在 `isCurrent(key)` 为真时清 busy。确认/复制期间缓存世代失效、但页面仍挂载时会留下禁用按钮。现区分 `isSamePage` 与 `isCurrent`：原生动作仍必须有效身份，同一页面的 busy 收尾不依赖账户继续有效，失效有“请重新打开邮件”提示；卸载/换页不做迟到 UI 更新。
3. **转发历史误识别**：识别引擎增加 Gmail `Forwarded message`、iOS `Begin forwarded message:` 及“转发的邮件”边界，仅保留分隔符之前的当前文本；不改变正文渲染、折叠或缓存。增加 5 类边界 × 4 项回归，覆盖旧码/旧链接排除及保留新的码/链接。
4. **实际 UI 函数回归**：新增 `qa-smart-actions-ui-guards.js`，读取生产 `perform` 函数及同页守卫，仅移除已知 TypeScript 注解，用内存状态和动作端口执行；非复制一套伪实现。覆盖双击、前置/中途失效、退出/换页、取消/失败和合成预览。不渲染原生视图，不调用真实剪贴板/浏览器。反例副本只恢复旧 finally 后能明确失败在中途失效解锁断言。

本续接生产代码只改 `mail-reader-smart-actions.tsx` 与 `mail-smart-actions.ts`；测试改 `qa-smart-actions-tests.ts`、`qa-smart-actions-contracts.py`，新增上述 JS 测试，文档另计。未做括号模板放宽等额外功能扩展。

## 最终实际运行结果

| 运行套件 | 最终断言 |
| --- | ---: |
| `qa-smart-actions-tests.ts` | 143 |
| `qa-smart-actions-ui-guards.js` | 23 |
| `qa-reader-content-tests.ts` | 31 |
| `qa-reader-display-fix-tests.ts` | 81 |
| `qa-image-mail-tests.ts` | 43 |
| `qa-swipe-feedback-tests.ts` | 38 |
| `qa-reading-upgrade-tests.ts` | 65 |
| **合计（7 套）** | **424** |

| 静态源码契约 | 检查 |
| --- | ---: |
| `qa-smart-actions-contracts.py` | 54 |
| `qa-reader-navigation-contracts.py` | 55 |
| `qa-reader-layout-contracts.py` | 6 |
| `qa-reader-error-contracts.py` | 35 |
| `qa-swipe-feedback-contracts.py` | 18 |
| **合计（5 套）** | **168** |

- Python 修改文件语法诊断为 0。运行套件使用合成邮件、内存注入端口；报告中的零真实 I/O 字段为测试设计和返回声明，不是系统全局插桩监控。
- 旧断言失败与旧 busy 反例失败均为已记录的预期反例，不计入最终成功断言数。143 项不再与较早重复执行的 123 项相加。
- 具体任务 ID、命令、结果及边界见 `MAILLITE-VALIDATION.json`。

## 类型检查及源码一致性

- 原工程 `get_typescript_diagnostics(script_name="Seek Mail")` 本续接再次受 `Documents/.npm-store/postal-mime/4.2.1` 读取权限阻挡；未修改共享依赖权限，也不称原工程全量类型通过。
- 最终全部 **137 份 TS/TSX** 逐字复制，不改业务源码、不复制 `package.json` / lock / node_modules，构建临时 `Seek Mail MailLite Typecheck`。调用 diagnostics 时**不传 file_path**，得到**完整镜像项目 0 诊断**；镜像从未运行。
- 最终 TS/TSX 摘要：`2eab0660164c469ef6ea3b7e26c7162675611c855ed02f082be1ee47e7bea764`。
- 算法：按相对 POSIX 路径排序，每项拼接 `UTF-8 路径 + NUL + 原始 SHA-256 的32字节 + LF`，再做 SHA-256。逐文件大小/摘要在归档 `source-manifest.json`。
- JS 动作测试由 Node 实际执行验证，不属于这 137 份 TS/TSX 镜像；Python 静态脚本也不混入镜像诊断数量。

## 合成预览及未测边界

- 最终浅色 `kind=both`、深色大字号 `kind=both`、浅色普通邮件 `kind=ordinary` 均原生挂载 6 秒成功。
- 浅色提供截图附件的媒体文字描述，包含验证码 004812、域名 auth.example.com、复制/查看动作与隐私说明；本会话没有可直接检查的图像像素，不称像素级视觉验收。深色/普通邮件仅挂载结果，没有本轮视觉或触控验收。
- `preview` 阻止账户正文读取、远程图片、生产正文缓存、真实复制和浏览器启动；导入/主题可能读取本机非敏感显示偏好，不将纯引擎测试的 storageAccesses=0 冒充预览的实测计数。
- **未做**真实邮箱读取或写操作、普通联网入口、真实剪贴板写入/系统到期、真实确认/重置链接打开、VoiceOver 逐项、手势/FPS、Spark 对照或系统端到端验证。
- 规则保守且可漏检/误检；并非完整 HTML/CSS 浏览器可见性实现，对未知样式或未识别转发/引用格式不作绝对保证。显示域名不能防止钓鱼、DNS 重绑定或目标服务器副作用，链接点击可能直接登录/确认/重置。

## 归档与恢复

归档根：`Documents/scripting-agent/workspace/seek-mail-maillite-20261206/`。

- `typecheck-project.before-continuation/`：移出脚本列表的上一会话残留镜像。
- `typecheck-project.final/`：已完成全镜像类型检查的最终工程，同样移出脚本列表；`typecheck-source/` 为相同源码快照。
- `source-manifest.before-continuation.json` 保留旧摘要，`source-manifest.json` 为最终摘要。
- `busy-guard-regression/`：故意恢复旧 finally 的离线反例；不要当可运行产品版本。
- 原有 `Seek Mail Action QA Temporary` 属其它阶段，不在本轮清理范围内，未移动或删除。
- 仅移动本轮临时诊断工程，不删除账户、缓存、Keychain、Storage 或用户脚本。

加载更新：关闭仍运行的旧 Seek Mail 页面后重新运行正式工程，无需清缓存或重新绑定邮箱。
