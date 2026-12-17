# 阅读页 WebView 轮询与控制器生命周期优化（2026-12-06）

## 核实结论

- `mail-content.tsx` 原实现确实在每次富文本挂载后执行 `setInterval(() => check(), 250)`。每次 `check()` 先调用 `RICH_ENVIRONMENT`，再调用 `RICH_LAYOUT_PROBE` / `RICH_LAYOUT_FINAL_PROBE`，即每 250ms 两次桥调用。
- `readerLayoutChanged` observer 原本已存在，但只在第一次有效探针返回后才安装；安装前的高度变化只能靠 250ms 轮询发现。
- 已用 `scripting_reference` 核对官方 API，不依赖猜测：
  - `addScriptMessageHandler(name, handler, options)`；同名 handler 在同一 content world 内替换，不同 world 相互独立。
  - `WebViewMessageOptions` 支持 `contentWorld` 与 `includeFrameInfo`。
  - `WebViewMessageInfo.frame` 为 `WebViewFrameInfo`，包含 `isMainFrame`。
  - `allowsContentJavaScript` 只限制网页自带脚本；宿主 `callAsyncJavaScript` 仍可用。

## 实现

### 1. 取消固定轮询，改用现有 observer

- 删除 250ms `setInterval`；不再用周期探针发现高度变化。
- 在 `loadHTML` 前注册 `readerLayoutChanged` handler；文档加载完成后安装一次现有 `RICH_LAYOUT_OBSERVER`，随后只测量一次。
- observer 继续覆盖 `ResizeObserver`、图片 `load` / `error`、`details` toggle、窗口 resize 和深色模式变化；历史引用展开、GIF 播放后的高度仍会重新测量。
- 首次布局就绪前保留有界退避重试（200ms 起、上限 2s），仅用于 `loadHTML` 已完成但 DOM 尚未可测量的短窗口；不是周期轮询。
- 保留 12 秒硬截止：`stopLoading` 后做一次最终探针，仍可把未完成图片标为超时占位。
- 并发测量请求合并为一次 `pendingCheck`；失败后 `gaveUp` 阻止后台退避继续空转。
- 典型简单正文的桥调用从「每 250ms 两次」降为「安装 observer 一次 + 1–2 次测量（每次仍为环境+探针两次）」。单次测量未合并，避免改动已验证的字体/配色脚本作用域。

### 2. 控制器生命周期

- `WebViewController` 创建提升到 `RichMailBody` 外层，每个挂载的富文本正文只有一个控制器；系统字号/浅深色变化只重渲染 `EnvironmentValuesReader` 子层，不再重新创建控制器。
- 控制器仍在富文本正文卸载时 `dispose()`，并清空引用；读信页按邮件 key 挂载，因此跨邮件不复用。
- 本次没有新增跨邮件复用池或预热。跨邮件共享需要额外的所有权、导航取消、handler 替换和迟到回调隔离；在现有结构下直接池化会扩大生命周期风险，收益不足以抵消回归风险。当前保持 ephemeral、每邮件隔离、卸载即释放。

### 3. 纯文字正文不创建 WebView

- 新增 `richBodyNeedsWebView(rich, plainText)`：
  - 有图片、图片占位、远程图或折叠历史时，保留 WebView；
  - 正文只含 `p` / `div` / `span` / `br`，且没有 `dir` / `title` 时才可能走原生文本；
  - 清洗后正文文本与 `plainText` 归一化后必须逐字一致，否则回退 WebView，避免丢内容。
- `SparkReader` 用 `useMemo` 缓存判定；满足条件时直接使用现有 `PlainMailBody`，不创建控制器、WebView 或 observer。
- 任何格式、链接、列表、表格、标题、强调、引用或文本差异都会保守回退 WebView；富文本显示路径不变。

### 4. 安全边界未放宽

ephemeral WebView、关闭网页脚本、严格 CSP、禁止原邮件导航、隔离 content world、链接确认、远程图片许可与网络限制均保持不变。observer 仍只回传布尔值，探针仍只回传有界高度和图片计数。

## 验证

全部为合成数据离线测试；未访问真实邮箱、远程图片、Keychain、生产缓存或模型。

| 入口 | 结果 |
|---|---|
| 新增 `qa-reader-performance-tests.ts` | 14 项运行断言通过 |
| 新增 `qa-reader-performance-contracts.py` | 10 项静态源码契约通过 |
| `qa-reader-display-fix-tests.ts` | 81 项通过 |
| `qa-reading-upgrade-tests.ts` | 65 项通过 |
| `qa-rich-layout-tests.ts` | 59 项通过 |
| `qa-reader-interaction-tests.ts` | 15 项通过 |
| `qa-render-persistence-tests.ts` | 11 项通过 |
| `qa-spark-interaction-check.tsx` | 仅导入烟雾：`SparkReader` 等组件均为函数，未渲染 |
| `qa-reader-layout-contracts.py` | 6 项静态契约通过 |
| `qa-reader-navigation-contracts.py` | 55 项静态契约通过 |
| `qa-reader-error-contracts.py` | 35 项静态契约通过 |

新增运行断言覆盖：纯文字等价正文跳过 WebView、文本不一致/强调/列表/RTL/title/分隔线/图片占位/引用折叠保留 WebView、observer 仍包含 `readerLayoutChanged` / `ResizeObserver` / `toggle` 信号。新增静态契约覆盖：无 `setInterval`、handler 先注册、observer 加载后安装一次、12 秒截止与 `stopLoading` 保留、仅保留有界退避、单一控制器创建路径、外层持有控制器、纯文字判定使用 `useMemo`。

### 类型检查

- 项目级诊断仍被共享 `.npm-store/postal-mime/4.2.1` 读取权限阻挡。
- 按历史做法建立不含 npm 元数据的临时源码镜像：本次改动的 `mail-content.tsx`、`spark-reader.tsx`、`qa-reader-performance-tests.ts` 均为 **0 诊断**；临时镜像已删除。
- 同一镜像的全项目中另有 11 项与本次改动文件无关的诊断（`external-imap.ts`、`external-mime.ts`、`qa-cache-wal-tests.ts`），本次未修改这些文件，也未把它们算作本次修复通过。

## 未验证与边界

- 没有做真机截图、原生交互或真实桥调用计数；本次结论来自源码契约与纯函数/清洗逻辑离线测试。历史阅读显示修复的原生证据未被本次重新采集，因此不声称重新完成原生 UI 验收。
- 单次高度测量仍保留「环境脚本 + 探针」两次桥调用；优化点是取消 250ms 周期触发。
- 纯文字判定是保守的逐字等价检查；任何无法证明等价的内容都会继续使用 WebView。
- 未实现跨邮件 WebView 复用/预热；如需实现，应先补充控制器所有权、导航/回调代际隔离和跨页面释放测试。

## 改动文件

- `mail-content.tsx`：移除轮询、observer 先装后测、有界退避、控制器提升到外层、纯文字判定。
- `spark-reader.tsx`：缓存纯文字判定；等价时走原生 `PlainMailBody`。
- 新增 `qa-reader-performance-tests.ts`。
- 新增 `qa-reader-performance-contracts.py`。
- `README.md`：同步 observer 驱动、纯文字跳过 WebView 与未实现复用池的说明。
- 新增本报告与 `READER-PERFORMANCE-VALIDATION.json`。
