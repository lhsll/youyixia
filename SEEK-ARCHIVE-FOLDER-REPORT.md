# Seek 自定义归档文件夹

日期：2026-12-07（Asia/Shanghai）。用户在方案卡片中明确选择：**Seek 原生账户右滑移入“归档”自定义文件夹，不存在时首次确认创建**。本报告覆盖该选择后的增量；更早右滑标为已读及双向滑动手势证据为历史，不与本轮累计。

## 行为

- 聚合收件箱的右滑、长按、聚合详情中的同一归档动作统一为「归档邮件」。外部邮箱继续使用服务商 special-use archive；Seek 使用用户确认的文件夹方案，不再调用 `setRead(true)`。
- 读取当前账号的自定义目录，只采用唯一的中文「归档」名称（允许首尾空白）。非法/重复 ID、多个同名目录都停止，不按图标/顺序猜测，也不持久保存目录 ID。
- 缺少目标时先显示「创建并归档 / 取消」。取消只发生源/目录读取，不创建、不移动、不隐藏邮件、不报成功。确认后再次列目录，若其他客户端已建则复用；仍缺失时先复核源邮件，再只 POST 一次，验证合法回执及唯一同 ID 目录。
- 每次移动前重新核对源邮件、源邮箱、源文件夹和唯一目标，提交时仅展示层暂移，原 header 保留用于失败恢复。MOVE 后强制 GET 核验 `id/mailboxId/folderId`，一致才确认成功。
- 不写已读、星标或 `status=archived`，不承诺计入服务端 archiveCount。可从侧栏的经典文件夹选择器浏览「归档」并使用现有整理入口移回收件箱。
- 左滑仍进入原有删除确认；Seek 删除仍双重确认，外部删除仍明确移垃圾箱。没有改为无确认删除。

## 状态与边界

`seek-archive-folder.ts` 负责目录解析与会话创建屏障，`inbox-actions.ts` 的凭据级 gate 共享该解析器，所有 Seek mailbox 统一算一次凭据 scope。无磁盘任务队列、后台重放或记忆目录 ID。

`inbox-action-activity.ts` 新增 preparing，与 pending 分离：准备保留行、显示「尚未移动邮件」，不会假装已提交。实际弹窗才使用 begin/endConfirmation 独占；慢目录读取不冻结其他邮件。prepare 期间暂停来源重试、Junk、自动回填和预取，缓存 hydrate 继续保留恢复 header。

创建未知、畸形成功回执或无法回读目录时，本次停止并明确尚未移动邮件；不会自动再次 POST。后续任一邮箱成功列目录并确认唯一“归档”时，可清除解析器的创建屏障（uncertainCreation），但原操作邮件的 gate 锁仍保留，必须由该行显式 ack；复核成功不会自动解锁该邮件。若通过显式解锁解除创建屏障，则只有创建未知的所属 key 可执行；解锁无关删除不能清除它。MOVE 或写后回读未知则沿用原邮件级锁及跨重新连接屏障。该创建屏障仅存在于当前进程内存：页面重载或应用重启后丢失，恢复依赖重新列目录；若创建已成功但目录短时不可见（最终一致），重启后可能再次 POST，随后因同名歧义停止。

已保留的限制：

1. 仅本进程/当前 root 的凭据 gate 防重；官网没有名称唯一/原子 compare-and-move 保证，跨客户端竞态无法完全消除。发现同名歧义就停止。
2. 沿用 API 对写入前后的整凭据缓存失效，包括首次 createFolder；没有放宽未知移动的失效保护。正在同步的旧世代可能失效并提示刷新。这是缓存世代变更，不代表 API Key 一定改变。
3. 既有目录路径执行两次源 GET、两次目录 GET、一次 MOVE 和一次回读 GET；首次创建额外确认/relist/源复核/POST/目录验证。没有声称减少服务端耗时或测得帧率。
4. 搜索仍遵循已有缓存搜索范围，不另改成 inbox-only；若搜索命中已在目标目录的邮件，会提示无需重复归档，零移动。既有会话 ACK 投影不被旧缓存撤销；其他客户端将同一邮件移回后，本会话可能仍保守隐藏，重新打开同步为准。
5. 创建回执与目录回读均要求严格一致。真实 POST/GET 响应尚未联测；实际 JSON 包装、数字字符串 id 仍无证据。系统不以猜测方式兼容包装或字符串：遇到包装/字符串 id 会按现有规范化与身份校验安全停止（列表身份无效、创建无法核对或回读位置不一致），不宣称现网端到端兼容。
6. 只改聚合收件箱的同一动作链，未扩展经典或外部独立列表的手势。更详细的独立审查处置保存在本轮证据目录 `review-decisions.md`。
7. 新增的 HTTP 契约回归只使用内存假 fetch、假密钥与规范直出 `{ data: Folder }`；未执行三个 wrapper 的请求分支，也未取真实响应样本。实际 JSON 包装与字段类型仍属未实证边界，不能据此宣称已兼容。

## 验证记录

### 本轮已执行的回归

续接收尾实际复跑的最终结果如下：**9 套离线运行共 735 项断言，5 套静态共 201 项检查**，不跨重复运行累计。以下均为合成 header / 注入端口 / 源码静态检查，不访问真实邮箱、Keychain 或生产数据库。原生合成交互另列，不混入离线计数。本次续接未再修改生产逻辑；保留旧会话最终改动，新增 HTTP 与控制器 QA，并修正新增测试的一个类型注解和覆盖文案。

| 文件 | 断言/检查 | job |
| --- | ---: | --- |
| `qa-inbox-actions-tests.ts` | 63 | `4591B7D9-2B7D-4434-9012-C35A8165FBCD` |
| `qa-action-activity-tests.ts` | 100 | `D3724104-A50E-4745-98AA-7D3421D60389` |
| `qa-swipe-feedback-tests.ts` | 38 | `5CC42DA4-9240-4382-B860-936E219FCBC8` |
| `qa-spark-ui-tests.ts` | 71 | `CD9BD1AA-6712-4586-8C1C-E347B5713EE2` |
| `qa-interaction-latency-tests.ts` | 16 | `1D22AF39-184F-463E-930B-9C8E8A576ECC` |
| `qa-junk-ui-guards.js` | 39 | `B10529F3-1309-4E68-8E68-31D38936B76A` |
| `qa-seek-archive-folder-tests.ts` | 245 | `1A7B6F38-A583-441D-952E-02712907988B` |
| `qa-seek-archive-http-tests.ts` | 57 | `9EFD1B56-1019-4C44-8523-392B6B565385` |
| `qa-seek-archive-ui-guards.js` | 106 | `65705762-5FA3-48DC-9C70-77FAC0404305` |
| `qa-seek-archive-contracts.py` | 28 | `AD63EA97-CC9C-4DD7-8A3B-B628EE7FCB08` |
| `qa-action-ui-contracts.py` | 21 | `6D105431-CDC5-4245-ADAD-08BC74DF1E44` |
| `qa-swipe-feedback-contracts.py` | 29 | `6C67107E-1092-4FCD-8349-49C9957B907C` |
| `qa-source-retry-ui-contracts.py` | 109 | `35773D3E-7145-48D2-BF53-D8286AF2DD91` |
| `qa-interaction-latency-contracts.py` | 14 | `0BE9C913-3C60-4F71-BD54-335CCDA80DDA` |

`qa-seek-archive-contracts.py` 此前表记 26 为旧快照；按当前源码静态重跑为 28 项（24 个顶层检查 + 4 个端口循环检查）。`qa-junk-ui-guards.js` 只提取实际 Junk effect 并剥已知 TS 注解，使用假 refs/state/service；新增 preparing 零读取断言。它不是原生界面或归档 controller 的动态测试。

`qa-seek-archive-http-tests.ts` 只使用内存假 fetch、假密钥和 `request()` 的公开 transport/keyOverride 接缝：执行 `createFolder`/`moveMailToFolder` 的本地输入守卫，以及 list/create/move 的 GET/POST/PUT 路径、payload、次数与规范直出 Folder/Mail 归一化；13 次注入调用，0 网络/Keychain/持久 Storage。`listFolders/createFolder/moveMailToFolder` 的请求分支硬编码 `getKey()` 与默认 `fetch`，无测试钩子，故未执行，也未为测试扩大生产接口；不得把它表述为 wrapper 级 HTTP 或真实包装验证。

旧 `qa-inbox-actions-tests.ts` 首跑因已移动夹具被错误复用且顶层未回传 rejection 而超时；已改为明确的原位置夹具并为 main.catch 返回失败证据。没有通过改生产逻辑掩盖测试失败。旧 UI 静态期望同步为实际确认回调与新增准备态条件，未弱化删除确认顺序。

`qa-seek-archive-ui-guards.js` 运行时提取真实 `runInboxAction` / `unlockInboxAction`、相应 UI helpers、活动类、capability 和复合 key 函数，只剥明确 TS 注解；8 个内存场景、106 项断言。覆盖慢准备不冻结无关动作、仅真实弹窗互斥、首次创建/删除取消不 stage 且保留行、确认后 stage、失败恢复、账户切换旧 finally 不污染不同 key 新 scope、同 key 新 scope 的 unknown 锁保留、准备中/busy 时不清锁。Dialog/gate/state/refs 均假；本套件不执行真实 gate 内部、updated/read 分支、旧 scope 延迟成功或原生 UI。主线程在子代理中断后已独立读代码并复跑，不把中断摘要算作通过。

### 类型检查

原工程完整 diagnostics 仍被共享 `.npm-store/postal-mime/4.2.1` 权限阻挡，未更改依赖或权限。旧镜像虽 0 诊断，但 hash 复核发现落后四个最终改动文件，已保留 before 快照而不把它算最终通过。最终 **152 份 TS/TSX 逐字源码镜像、无文件过滤的完整项目检查 0 诊断**；省略 npm 元数据，镜像从未运行，不等同于原工程含 npm 依赖全量检查。JS 守卫由上述 node 运行验证，不混入 TS 文件数。

最终源码摘要：`a26c288ba61ecf370c2eabe68520d2619998c193faaf8efa49d82ae1f72c75eb`。镜像归档于 `Documents/scripting-agent/workspace/seek-mail-archive-folder-20261207/typecheck-source.final/`，附逐文件 manifest 与核验脚本。新增 HTTP 测试故意传入字符串 folderId 的断言曾有 TS2367，已仅在测试处标为 unknown 保持运行时语义，57 项复跑和最终完整镜像均通过。

### 界面验证

旧轮公共组件导入/挂载、前台未确认而取消的记录仅为历史。续接使用独立 QA 副本的逐字生产界面，入口硬编码 `preview=true`，将展示与 phone-use 自动化放在同一次运行。每次手势前通过 AX 核对准确的合成主题；未展示目标或锁屏即停止，不运行正式邮箱入口。

在 440×956 pt 真机上，**浅色、深色各 20 项原生合成交互检查通过**：轻右滑露出归档按钮；首次归档弹创建确认；取消保留原行且不报成功；整段右滑取消后仍再确认；确认后仅移除选中示例；再次归档不重复弹创建；整段左滑进入原有 Seek 两级删除确认；两处取消都保留行；两次都确认才移除示例，其他行保留。

- 浅色 job：`84E65264-4101-44AC-A1B1-9653E483D770`，摘要 `native-light-result.json`（完整 AX 在 job 输出）。
- 深色 job：`2B905F51-66B8-4EEB-B6D2-932DB5F29569`，原始 AX `native-dark-observations.json`。
- 创建/归档/删除均为 production preview controller 的内存模拟，不调用生产 gate 的服务器端口。不能拼接成真实服务端端到端验收。未做截图像素/配色、FPS、大字号/所有设备矩阵或专门的纵向滚动压力测试。
- 独立原生 QA 项目和类型镜像均已移出 scripts 列表归档，不留下常驻任务。失败探针和解决过程见 `continuation-troubleshooting.md`。

机器可复核摘要：项目 `SEEK-ARCHIVE-FOLDER-VALIDATION.json`；本轮证据根目录 `Documents/scripting-agent/workspace/seek-mail-archive-folder-20261207/`。

### 真实 IO

本轮没有创建真实文件夹，没有移动/删除/标记真实邮件，没有读取真实邮件或 API Key。仅实现应用在用户之后执行动作时按上述规则调用官方接口；真实创建/移动及实际权限仍未端到端联测。新增 HTTP 契约回归同样为纯合成响应；未取真实 `GET/POST /folders` 响应，实际 JSON 包装与字段类型仍未实证。

加载更新：关闭旧 Seek Mail 页面后重新运行；无需清缓存或重新绑定账户。首次真实右滑若缺目录，会显示创建确认；不确定时选取消即可保留邮件。
