// No native stores, model calls, real email, or image network requests in this fixture.
import { Navigation, NavigationStack, useState } from 'scripting'
import { SparkReader } from './spark-reader'
import { landscape } from './qa-image-fixture'
const intro = '正文优先，图片由你决定。引用的历史回复保持折叠，展开后仍可完整阅读。'
export default function ReadingUpgradePreview({ appearance='dark', large=false, long=false, plain=false }: { appearance?:'light'|'dark';large?:boolean;long?:boolean;plain?:boolean }) {
  const dismiss=Navigation.useDismiss(), [rich,setRich]=useState(!plain)
  const text=(long?intro.repeat(35):intro)+'\n\n安全链接示例：https://example.test/meeting\n\nOn Monday, Preview wrote:\n> 历史回复合成内容。\n> 请核对正文后再操作。'
  const html='<h2>把注意力还给正文</h2><p>'+intro+'</p><table role="presentation" width="600"><tr><td><img src="cid:offline-image" width="600" height="240" alt="离线风景图片"></td></tr></table><p>固定宽度布局应适应屏幕，不让整封邮件横向滚动。</p><p>https://example.test/meeting</p><img src="https://images.example.test/news.png" alt="远程营销图片（不会请求）"><div class="gmail_quote"><p>On Monday, Preview wrote:</p><blockquote><p>历史回复合成内容。</p><p>第二段用于核对展开后高度变化。</p><p>这段必须可见，不被下一段或底栏覆盖。</p></blockquote></div><div class="gmail_signature">'+ '合成长签名 · Example Team · 联系与免责声明。'.repeat(8)+'</div><p>邮件末段，所有内容均为离线合成数据。</p>'
  const mail={subject:'更安静的阅读，更清楚的选择',fromAddress:'preview@example.test',fromName:'离线阅读体验',toAddress:'reader@example.test',receivedAt:'2026-11-29T12:00:00+08:00',bodyHtml:html,bodyText:text,isRead:false,isFlagged:false}
  return <NavigationStack preferredColorScheme={appearance} dynamicTypeSize={large?'xxxLarge':'large'}><SparkReader mail={mail} plainText={text} preview showRich={rich} remoteImages={false} inlineImages={{'offline-image':landscape}} setShowRich={setRich} retry={()=>{}} onBack={dismiss} onRead={()=>{}} onFlag={()=>{}} onReply={()=>{}} onForward={()=>{}} onDelete={()=>{}} /></NavigationStack>
}
