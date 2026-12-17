// Synthetic-only reader display regression. No native stores, mailbox, model or image network access.
import { Script } from 'scripting'
import { Buffer } from 'node:buffer'
import { prepareRichHtml } from './mail-content'
import { htmlToText, plainBody, normalizeReaderPlainText } from './mail/richtext'
import { plainExternalBody } from './external-validation'
import { SenderImageTrust } from './mail-image-policy'
import { inlineImageDataUris, HIDDEN_INLINE_IMAGE_SOURCE } from './mail-inline-images'
import { prepareCachedRichDocument, CURRENT_RENDER_VERSION, renderInput } from './mail-render-cache'
import type { RenderCacheIO } from './mail-render-cache'
import { RICH_LAYOUT_PROBE } from './rich-layout'
let assertions = 0
function check(value: unknown, label: string) { if (!value) throw new Error(label); assertions++ }
function body(source: unknown, remote = true, inline: Record<string, string> = {}) { return prepareRichHtml(source as string, remote, inline).document.split('<body>')[1].split('</body>')[0] }
function png(width: number, height: number) { const bytes = new Uint8Array(24); bytes.set([137,80,78,71,13,10,26,10]); for (let i=0;i<4;i++) { bytes[19-i]=Math.floor(width / 256**i)%256; bytes[23-i]=Math.floor(height / 256**i)%256 } return bytes }
function uri(bytes: Uint8Array, mime = 'image/png') { return `data:${mime};base64,${Buffer.from(bytes).toString('base64')}` }
async function main() {
  for (const source of [undefined,null,0,false,{},[]]) { const rich=prepareRichHtml(source as any); check(!rich.hasContent && rich.textLength===0 && rich.imageCount===0,'nullish/non-string HTML safely empty') }
  const declarations = '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN" "http://www.w3.org/TR/html4/loose.dtd">'
  const head = '<head><title>PRIVATE_HEAD</title><style>PRIVATE_STYLE</style><script>PRIVATE_SCRIPT</script></head>'
  const conditional = '<!--[if mso]><p>PRIVATE_MSO</p><![endif]--><![if !mso]><p>正文</p><![endif]>'
  const html = '<?xml version="1.0"?>'+declarations+'<html>'+head+'<body>'+conditional+'</body></html>'
  const visible = body(html)
  check(visible.includes('<p>正文</p>') && !/DOCTYPE|PRIVATE_|\[endif|\[if|<\?xml|&lt;!/i.test(visible),'document headers and conditional syntax never become visible')
  check(htmlToText(html)==='正文' && plainExternalBody({bodyHtml:html})==='正文','native fallback shares header/comment cleaning across providers')
  check(!prepareRichHtml(declarations+head+'<!-- metadata -->').hasContent,'metadata-only document does not select rich body')
  check(htmlToText('<p>正文</p><head>private-source')==='正文','unclosed head is dropped')
  check(plainBody({bodyText:html})==='正文' && normalizeReaderPlainText(html)==='正文','full HTML document accidentally stored as plain text is normalized')
  const text='Here is code: <widget>raw</widget>\n1 < 2\n\nPlain paragraphs.'
  check(plainBody({bodyText:text})===text && plainExternalBody({bodyText:text})===text,'ordinary text/plain and code examples retain exact content')
  check(plainExternalBody({bodyHtml:'<head><title>secret</title></head><p>&#20320;&#x597d;</p>'})==='你好','external native fallback removes head and decodes numeric entities')
  for (const remote of [false,true]) {
    for (const edge of ['width','height']) for (const size of [0,1,2,3]) {
      const rich=prepareRichHtml(`<img src="https://images.example.test/spacer.gif" ${edge}="${size}" alt="TRACKER">`,remote)
      check(rich.imageCount===0 && rich.imagePlaceholderCount===0 && rich.remoteImageCount===0 && !rich.hasContent && !body(`<img src="https://images.example.test/spacer.gif" ${edge}="${size}">`,remote).includes('播放动态图'),'either tiny declared edge disappears without labels or counts')
    }
    for (const attrs of ['style="display:none"','style="DISPLAY : none !important"','style="display:/* hidden */none"','hidden','hidden="hidden"','style="visibility:hidden"','style="width:2.5px;height:400px"','style="height:3px"']) {
      const rich=prepareRichHtml(`<img src="https://images.example.test/spacer.gif" ${attrs}>`,remote)
      check(!rich.hasContent && rich.imageCount===0 && rich.imagePlaceholderCount===0 && rich.remoteImageCount===0,'hidden/CSS-sized image cannot become placeholder or animation label')
    }
  }
  check(body('<div style="display:none"><div><img src="https://images.example.test/hidden.gif"></div></div><p>保留</p>')==='<main id="mail-content" dir="auto"><p>保留</p></main>','hidden ancestor cannot promote a child image and following content survives')
  check(body('<img src="https://images.example.test/photo.png" alt="a hidden photo" title="hidden image">').includes('<img'),'hidden inside attribute text is not the boolean hidden flag')
  check(!prepareRichHtml('<img src="https://images.example.test/p.gif" width="&#51;">',true).hasContent,'entity-encoded tiny width is still filtered')
  const budget=prepareRichHtml('<img src="https://images.example.test/s.gif" width="1">'.repeat(160)+'<img src="https://images.example.test/photo.png">'.repeat(128),true)
  check(budget.imageCount===128 && budget.imagePlaceholderCount===0 && budget.remoteImageCount===128,'hidden images do not consume visible-image budget')
  for (const ext of ['png','jpg','jpeg','webp']) check(!body(`<img src="https://images.example.test/photo.${ext}">`).includes('播放动态图'),'ordinary bitmap is not labeled as animated')
  const gif=body('<img src="https://images.example.test/animation.gif" width="320" height="180" alt="演示">')
  check(gif.includes('播放动态图') && gif.includes('data-mail-animated-src=') && !gif.includes(' src="https:'),'recognizable GIF remains click-to-play')
  const small=body('<img src="https://images.example.test/icon.png" width="72" height="29" style="background:url(https://bad.test)" onclick="bad()">')
  check(small.includes('mail-image-inline') && small.includes('width="72"') && small.includes('height="29"') && !/onclick|style=|bad.test/.test(small),'two-dimensional small icon keeps bounded size without sender CSS')
  check(body('<img src="https://images.example.test/icon.png" width="24">').includes('mail-image-inline'),'single-width icon stays inline')
  const heightOnly=body('<img src="https://images.example.test/icon.png" height="24">')
  check(heightOnly.includes('height="24"') && heightOnly.includes('height:24px;width:auto') && heightOnly.includes('mail-image-inline'),'single-height icon receives only safe host-generated sizing')
  check(body('<img src="https://images.example.test/banner.png" width="1200" height="300">').includes('mail-image-banner'),'wide banner receives bounded-height class')
  for (const [w,h] of [[1,100],[100,2],[3,500],[500,3]]) {
    const bytes=png(w,h), data=uri(bytes)
    check(!prepareRichHtml(`<img src="${data}">`).hasContent,'intrinsic PNG tiny edge hidden before labels')
    const cid='pixel@example.test', map=inlineImageDataUris([{id:'1',filename:'p.png',contentType:'image/png',size:bytes.length,content:bytes,contentId:cid,related:true,isInline:true}])
    check(map[cid]===HIDDEN_INLINE_IMAGE_SOURCE && !prepareRichHtml(`<img src="cid:${cid}">`,false,map).hasContent,'known tiny CID remains hidden rather than missing-image placeholder')
  }
  const gifHeader=new Uint8Array([71,73,70,56,57,97,2,0,100,0])
  check(!prepareRichHtml(`<img src="${uri(gifHeader,'image/gif')}">`).hasContent,'intrinsic GIF tiny edge gets no animation summary')
  const hash=(value:string)=>Crypto.sha256(Data.fromRawString(value)!).toHexString()
  let stored:string|undefined
  const trust=new SenderImageTrust({hash,read:()=>stored,write:(_key,value)=>{stored=value;return true}})
  check(!trust.allows('test-account','sender@example.test'),'undefined key means no implicit permission')
  trust.set('test-account','sender@example.test',true)
  check(trust.allows('test-account','sender@example.test'),'first-time sender permission saves without raw.length failure')
  trust.set('test-account','sender@example.test',false)
  check(!trust.allows('test-account','sender@example.test'),'revocation still fails closed')
  for (const record of [false,{},12,'broken']) { const invalid=new SenderImageTrust({hash,read:()=>record as any,write:()=>{throw new Error('must not write')}}); check(!invalid.allows('test-account','sender@example.test'),'non-string/corrupt permission cannot grant trust'); let failed=false; try { invalid.set('test-account','sender@example.test',true) } catch { failed=true } check(failed,'invalid record is not silently overwritten') }
  let writes=0
  const ctx={scope:'synthetic-account',id:'message',generation:'1'}
  const io:RenderCacheIO={generation:()=> '1',hash,read:async()=>({version:CURRENT_RENDER_VERSION-1,fingerprint:hash(renderInput('<p>Fresh</p>',false,{})),rich:{...prepareRichHtml('<p>OLD_SOURCE</p>')}}),write:async()=>{writes++}}
  const fresh=await prepareCachedRichDocument(ctx,'<p>Fresh</p>',false,{},io)
  check(writes===1 && fresh.document.includes('<p>Fresh</p>') && !fresh.document.includes('OLD_SOURCE'),'older sanitizer document is not reused')
  check(!(await prepareCachedRichDocument(ctx,undefined as any,false,{},io)).hasContent,'cached path accepts missing HTML')
  check(RICH_LAYOUT_PROBE.includes('naturalWidth <= 3 || image.naturalHeight <= 3') && RICH_LAYOUT_PROBE.includes("closest('details.mail-animation')"),'post-load tiny images remove animation wrapper as well')
  Script.exit({suite:'reader-display-fix',passed:true,assertions,liveNetworkRequests:0,keychainAccesses:0,storageAccesses:0,modelCalls:0})
}
main().catch(error=>Script.exit({suite:'reader-display-fix',passed:false,assertions,failure:error instanceof Error?error.message:'failed'}))
