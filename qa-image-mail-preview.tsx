// Synthetic images only. Never renders App, accesses credentials, or loads remote resources.
import { Navigation, NavigationStack, useState } from 'scripting'
import { SparkReader } from './spark-reader'
import type { ReaderMessage } from './reader-model'
import { landscape } from './qa-image-fixture'
export const imageMailHtml = `<p>你好，分享这周的旅行灵感。</p><table role="presentation" border="0" cellpadding="0" cellspacing="0" width="640"><tr><td align="center"><img src="${landscape}" width="640" height="256" alt="山间日落，全景图片"></td></tr><tr><td><h2>把风景，装进一封邮件</h2><p>横幅应完整显示，不裁切、不横向溢出。下方的双栏图文在手机上应按顺序阅读。</p></td></tr></table><table role="presentation" width="640"><tr><td><img src="${landscape}" width="280" height="112" alt="第二张山景图片"></td><td><h3>留一点空间给远方</h3><p>图片与文字自然衔接，不应出现数据表格的网格线。</p></td></tr></table><p>小图保持原有尺寸：<img src="${landscape}" width="72" height="29" alt="小尺寸图标"> 不要放大成横幅。</p><h3>图片异常时</h3><img src="data:image/png;base64,AAAA" width="640" height="400" alt="这是一张损坏的合成图片"><img src="https://example.invalid/blocked.png" alt="已关闭的远程图片"><img src="cid:offline-image" alt="附件内嵌图片"><p><strong>邮件末段。</strong>图片之后的正文仍应完整可见。</p>`
export default function ImageMailPreview({ appearance = 'light', large = false }: { appearance?: 'light' | 'dark'; large?: boolean }) {
  const dismiss = Navigation.useDismiss()
  const [rich, setRich] = useState(true)
  const mail: ReaderMessage = { fromAddress: 'studio@example.invalid', fromName: '图文阅读 · 离线示例', toAddress: 'preview@example.invalid', receivedAt: '2026-11-29T03:00:00+08:00', subject: '图片与文字，都值得好好阅读', isRead: true, bodyHtml: imageMailHtml }
  return <NavigationStack preferredColorScheme={appearance} dynamicTypeSize={large ? 'xxxLarge' : 'large'}><SparkReader mail={mail} inlineImages={{ 'offline-image': landscape }} plainText={'你好，分享这周的旅行灵感。\n\n把风景，装进一封邮件\n\n图片之外的完整文字依然可以阅读。\n\n邮件末段。'} preview showRich={rich} remoteImages={false} setShowRich={setRich} retry={() => {}} onBack={dismiss} onRead={() => {}} onFlag={() => {}} onReply={() => {}} onForward={() => {}} onComplete={() => {}} onDelete={() => {}} /></NavigationStack>
}
