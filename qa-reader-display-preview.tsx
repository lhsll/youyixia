// Offline-only actual reader fixture: no mailbox, image request, model or native store IO.
import { Navigation, NavigationStack, useState } from 'scripting'
import { Buffer } from 'node:buffer'
import { SparkReader } from './spark-reader'
import { htmlToText } from './mail/richtext'
import { landscape } from './qa-image-fixture'
function demoGif(): string {
  const bytes = [...Buffer.from('GIF89a'),32,0,32,0,128,0,0,0,109,218,106,180,255]
  bytes.push(33,255,11,...Buffer.from('NETSCAPE2.0'),3,1,0,0,0)
  for (const color of [0,1]) {
    bytes.push(33,249,4,0,70,0,0,0,44,0,0,0,0,32,0,32,0,0,2)
    const codes:number[]=[]; for (let i=0;i<1024;i++) codes.push(4,color); codes.push(5)
    let bits=0, count=0; const data:number[]=[]
    for (const code of codes) { bits|=code<<count; count+=3; while(count>=8) { data.push(bits&255); bits>>=8; count-=8 } }
    if(count) data.push(bits&255)
    for(let i=0;i<data.length;i+=255) { const block=data.slice(i,i+255); bytes.push(block.length,...block) }
    bytes.push(0)
  }
  bytes.push(59)
  return 'data:image/gif;base64,'+Buffer.from(bytes).toString('base64')
}
const animation=demoGif()
const tracking=Array.from({length:20},(_,i)=>`<img src="https://images.example.test/spacer-${i}.gif" ${i%3===0?'width="1" height="400"':i%3===1?'height="3"':'style="display:none"'} alt="不应显示的追踪图">`).join('')
export default function ReaderDisplayPreview({appearance='light',large=false,failed=false,long=false}:{appearance?:'light'|'dark';large?:boolean;failed?:boolean;long?:boolean}) {
  const dismiss=Navigation.useDismiss(),[rich,setRich]=useState(true)
  const html='<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN" "http://www.w3.org/TR/html4/loose.dtd"><html><head><title>不应进入正文的文档头</title><style>body{display:none}</style></head><body><!--[if mso]><p>不应出现的条件注释</p><![endif]--><![if !mso]><h2>正文从这里开始</h2><![endif]>'+tracking+'<p>没有文档头、报错或追踪图标签。左右统一 16pt，正文使用 17pt 与 1.5 倍行高。</p><p><img src="cid:icon" width="72" height="29" alt="72×29小图标"> 小图标保留原尺寸，不拉成整行。</p><table role="presentation" width="600"><tr><td><img src="cid:banner" width="600" height="150" alt="离线横幅"></td></tr></table><p>普通图片没有“播放动态图”标签。下方只有真正的 GIF 提供播放入口。</p><img src="'+animation+'" width="32" height="32" alt="合成GIF演示"><img src="https://images.example.test/news.png" alt="远程图片离线占位"><div class="gmail_quote"><p>历史回复内容。</p><p>展开后应重新计算正文高度。</p></div>'+(long?'<p>'+ '这是仅用于离线验证阅读详情和长正文的合成段落。'.repeat(60)+'</p>':'')+'<p>邮件末段。隐私说明和端侧摘要已收进“详情”。</p></body></html>'
  const mail={subject:'正文与图片显示回归',fromName:'离线合成邮件',fromAddress:'fixture@example.test',toAddress:'reader@example.test',receivedAt:'2026-11-29T17:00:00+08:00',bodyHtml:html,bodyText:htmlToText(html),isRead:false,isFlagged:false}
  return <NavigationStack preferredColorScheme={appearance} dynamicTypeSize={large?'xxxLarge':'large'}><SparkReader mail={mail} plainText={mail.bodyText} error={failed?"undefined is not an object (evaluating 'raw.length')":''} preview showRich={rich} remoteImages={false} inlineImages={{icon:landscape,banner:landscape}} setShowRich={setRich} retry={()=>{}} onBack={dismiss} onRead={()=>{}} onFlag={()=>{}} onReply={()=>{}} onForward={()=>{}} onDelete={()=>{}} /></NavigationStack>
}
