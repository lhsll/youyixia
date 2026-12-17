// Synthetic reader only. No API, Keychain, Storage, attachments or remote image resources.
import { Navigation, NavigationStack, useState, useEffect } from 'scripting'
import { SparkReader } from './spark-reader'
import type { ReaderMessage } from './reader-model'
const short = '<p>你好，</p><p>会议已调整至明天下午三点，日程确认后请回复。谢谢！</p>'
const full = '<h2>让阅读回到内容本身</h2><p>清晰的层级、舒展的行距，让每一封长邮件都更容易读完。正文不再挤在固定高度的小窗口里。</p><h3>这次更新</h3><ul><li><strong>自然展开</strong>：短邮件紧凑，长邮件连贯。</li><li><strong>有序排版</strong>：标题、段落和列表各有节奏。</li></ul><blockquote><p>好的阅读体验，是让界面退后一步，让内容向前一步。</p></blockquote><h3>项目安排</h3><table><caption>合成数据 · 宽表格可左右滑动</caption><tr><th>阶段</th><th>负责人</th><th>状态</th><th>开始时间</th><th>结束时间</th><th>备注</th></tr><tr><td>排版</td><td>设计组</td><td>完成</td><td>周一</td><td>周二</td><td>保持原有功能</td></tr><tr><td>验收</td><td>产品组</td><td>进行中</td><td>周三</td><td>周四</td><td>浅深色与大字号</td></tr></table><h3>代码与长地址</h3><pre><code>const reading = {\n  comfortable: true,\n  remoteImages: false\n}</code></pre><p>https://example.com/a/very-long-address-without-spaces-that-should-wrap-inside-the-mail-content-area</p><hr><p><strong>邮件结束。</strong>表格之后的内容和这一段都应完整可读，不被悬浮操作栏遮挡。</p>'
export default function RichLayoutPreview({ appearance = 'light', variant = 'full', large = false, autoClose = false }: { appearance?: 'light' | 'dark'; variant?: 'short' | 'full' | 'long'; large?: boolean; autoClose?: boolean }) {
  const dismiss = Navigation.useDismiss()
  const [rich, setRich] = useState(true)
  useEffect(() => { if (!autoClose) return; const timer = setTimeout(dismiss, 6000); return () => clearTimeout(timer) }, [autoClose])
  const html = variant === 'short' ? short : variant === 'long' ? full + Array.from({ length: 80 }, (_, n) => `<p>长正文第 ${n + 1} 段：持续滚动可阅读完整邮件，界面不应吞掉后续内容。</p>`).join('') + '<p>超长邮件最后一段。</p>' : full
  const mail: ReaderMessage = { fromAddress: 'team@example.com', fromName: 'Seek Mail 设计团队', toAddress: 'preview@example.com', receivedAt: '2026-11-29T03:00:00+08:00', subject: variant === 'short' ? '明天的会议时间已更新' : '一封邮件，舒适地读完', isRead: true, bodyHtml: html }
  return <NavigationStack preferredColorScheme={appearance} dynamicTypeSize={large ? 'xxxLarge' : 'large'}><SparkReader mail={mail} plainText={variant === 'short' ? '你好，\n\n会议已调整至明天下午三点，日程确认后请回复。谢谢！' : '让阅读回到内容本身\n\n清晰的层级、舒展的行距，让每一封长邮件都更容易读完。\n\n此为离线纯文本切换验证。'} preview showRich={rich} remoteImages={false} setShowRich={setRich} retry={() => {}} onBack={dismiss} onRead={() => {}} onFlag={() => {}} onReply={() => {}} onForward={() => {}} onComplete={() => {}} onDelete={() => {}} /></NavigationStack>
}
