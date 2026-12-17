// Synthetic-only: no mailbox, network, Keychain, Storage or production cache access.
import { Script } from 'scripting'
import { normalizeReadingPreferences } from './preferences'
import { SenderImageTrust, imageSender, remoteImagePermission } from './mail-image-policy'
import { prepareRichHtml } from './mail-content'
import { safeReaderLink, mailTextSpans, plainMailParts } from './mail-reader-links'
import { readerSummaryInput } from './mail-reader-summary'
import { prepareCachedRichDocument, renderInput, CURRENT_RENDER_VERSION } from './mail-render-cache'
import type { RenderCacheIO, ReaderRenderContext } from './mail-render-cache'
import { bitmapPixelSize, dataUriPixelSize } from './mail-inline-images'
import { Buffer } from 'node:buffer'
let assertions = 0
function check(value: unknown, label: string) { if (!value) throw new Error(label); assertions++ }
function hash(value: string) { return Crypto.sha256(Data.fromRawString(value)!).toHexString() }
async function main() {
  for (const value of [null,undefined,{}, { remoteImages:true }, { remoteImages:true,imagePrivacyVersion:1 }, {remoteImages:'true',imagePrivacyVersion:2}]) check(!normalizeReadingPreferences(value).remoteImages, 'no implicit consent')
  check(normalizeReadingPreferences({rich:false,remoteImages:true,imagePrivacyVersion:2}).remoteImages, 'explicit versioned permission')
  check(!normalizeReadingPreferences({rich:false}).rich, 'plain preference preserved')
  const storage = new Map<string,string>(); let writes=0
  const trust = new SenderImageTrust({hash,read:key=>storage.get(key)??null,write:(key,value)=>{storage.set(key,value);writes++;return true}})
  check(imageSender('Team@EXAMPLE.COM')==='Team@example.com', 'normalize only sender domain')
  for (const value of ['Name <x@example.com>','x@example.com\nBcc:a@example.com','https://example.com','a@localhost','']) check(!imageSender(value), 'invalid sender cannot be trusted')
  check(!trust.allows('one','a@example.com'), 'unknown sender blocked')
  trust.set('one','a@example.com',true)
  check(trust.allows('one','a@example.com')&&!trust.allows('two','a@example.com')&&!trust.allows('one','A@example.com')&&!trust.allows('one','b@example.com'), 'exact sender and account isolation')
  check(![...storage.values()].join('').includes('example.com'), 'only hashes stored')
  trust.set('one','a@example.com',false); check(!trust.allows('one','a@example.com')&&writes===2,'revocation persisted')
  const broken = new SenderImageTrust({hash,read:()=>'{broken',write:()=>{throw new Error('must not overwrite')}})
  check(!broken.allows('one','a@example.com'),'corrupt trust fails closed')
  let failed=false;try{broken.set('one','a@example.com',true)}catch{failed=true}check(failed,'corrupt record not silently replaced')
  for (const network of ['checking','limited','unknown'] as const) check(!remoteImagePermission({preview:false,network,global:true,trusted:true}), 'automatic images wait on limited or unknown path')
  check(remoteImagePermission({preview:false,network:'limited',global:false,trusted:false,override:true}), 'explicit one-time permission may override limited network')
  check(!remoteImagePermission({preview:false,network:'normal',global:true,trusted:true,override:false}), 'local hide overrides automatic permission')
  check(!remoteImagePermission({preview:true,network:'normal',global:true,trusted:true,override:true}), 'preview never requests remote images')
  const defaultImage = prepareRichHtml('<p>Body</p><img src="https://images.example.test/a.png"><img src="https://example.test/pixel" width="1" height="1">')
  check(defaultImage.imageCount===0&&defaultImage.remoteImageCount===1&&!defaultImage.document.includes('src="https:'),'default no remote request including beacon')
  const quoted = prepareRichHtml('<p>Current</p><div class="gmail_quote"><p>On Monday wrote:</p><blockquote>Old content</blockquote></div>')
  check(quoted.foldCount===1&&quoted.document.includes('<details class="mail-fold">')&&quoted.document.includes('Old content')&&quoted.document.includes('Current'),'class quote folded intact once')
  const bq = prepareRichHtml('<p>Now</p><blockquote>History</blockquote>');check(bq.foldCount===1&&bq.document.includes('History'),'blockquote fold')
  const tail = prepareRichHtml('<p>Current message</p><p>On Monday, Tester wrote:</p><p>quoted message</p>');check(tail.foldCount===1&&tail.document.includes('quoted message'),'text tail fold')
  const signature=prepareRichHtml('<p>Main</p><div class="gmail_signature">'+ 'Company signature '.repeat(20)+'</div>');check(signature.foldCount===1,'long signature fold')
  check(prepareRichHtml('<p>Main</p><div class="gmail_signature">Short name</div>').foldCount===0,'short signature remains visible')
  const malicious=prepareRichHtml('<p>Safe</p><script>bad()</script><div class="gmail_quote" onclick="bad()"><iframe src="https://bad.test"></iframe><p>Old</p></div></details><img src="file:///secret">')
  check(!/<script|onclick=|<iframe|file:\/\//i.test(malicious.document)&&malicious.document.includes('Safe'),'folding preserves allowlist safety')
  const gif=prepareRichHtml('<img src="https://example.test/a.gif" alt="合成动图">',true)
  check(gif.document.includes('data-mail-animated-src="https://')&&!gif.document.includes(' src="https://')&&gif.document.includes('播放动态图'),'recognized GIF waits for click without starting a request')
  const capped = prepareRichHtml('<img src="https://example.test/a.png">'.repeat(300),true)
  check(capped.imageCount===128&&capped.imagePlaceholderCount===1,'image count budget prevents unbounded requests')
  check(defaultImage.document.includes('font: 17px/1.5 -apple-system')&&defaultImage.document.includes('filter: none !important')&&defaultImage.document.includes('prefers-color-scheme: dark'),'dynamic font and noninverted images')
  for(const bad of ['javascript:bad()','file:///secret','data:text/html,x','https://user:pass@example.com','https://example.com\nnext','mailto:a@example.com?body=secret','tel:+123;phone-context=x'])check(!safeReaderLink(bad),'unsafe navigation rejected')
  for(const good of ['https://example.com/path','http://example.com','mailto:a@example.com','tel:+123456789'])check(!!safeReaderLink(good),'supported navigation normalized')
  const spans=mailTextSpans('Hello https://example.com/test. Email team@example.com, phone +86 138 0000 0000.')
  check(spans.filter(x=>x.url).length===3&&spans.map(x=>x.text).join('')==='Hello https://example.com/test. Email team@example.com, phone +86 138 0000 0000.','text links preserve exact text')
  check(mailTextSpans('*[do not interpret](javascript:bad())*').every(x=>!x.url),'text never parsed as sender markdown')
  const parts=plainMailParts('Current\n\n-- \nName\nCompany\nPhone\nAddress\n\nOn Monday Test wrote:\n> Old\n> older')
  check(parts.main.includes('Current')&&parts.signature.includes('Company')&&parts.quote.includes('older'),'plain quote and signature partitions')
  check(plainMailParts('Only a name\n--\nName').signature==='','short plain signature not folded')
  check(readerSummaryInput('x'.repeat(3000)).truncated&&readerSummaryInput('x'.repeat(3000)).text.length===2400&&!readerSummaryInput('short').truncated,'summary budget and partial scope explicit')
  const png=new Uint8Array(24);png.set([137,80,78,71,13,10,26,10]);png[19]=1;png[23]=1
  check(bitmapPixelSize(png,'image/png')?.width===1,'PNG header metadata without decode')
  const pixel='data:image/png;base64,'+Buffer.from(png).toString('base64')
  check(dataUriPixelSize(pixel)?.height===1&&prepareRichHtml('<img src="'+pixel+'">').imageCount===0,'undeclared embedded pixel removed')
  png[16]=1;check(prepareRichHtml('<img src="data:image/png;base64,'+Buffer.from(png).toString('base64')+'">').imageCount===0,'pixel-bomb header suppressed')
  let epoch='1', reads=0, puts=0, record:any
  const io:RenderCacheIO={generation:()=>epoch,hash,read:async()=>{reads++;return record},write:async(_s,_i,v)=>{puts++;record=v}}
  const context:ReaderRenderContext={scope:'synthetic-account',id:'1',generation:'1',meta:{isRead:true}}
  const a=await prepareCachedRichDocument(context,'<p>Cached</p>',false,{},io)
  const b=await prepareCachedRichDocument(context,'<p>Cached</p>',false,{},io)
  check(a.document===b.document&&reads===2&&puts===1,'same content served from processed cache')
  check(record.version===CURRENT_RENDER_VERSION&&!record.fingerprint.includes('Cached'),'versioned opaque fingerprint')
  await prepareCachedRichDocument(context,'<p>Changed</p>',false,{},io);check(puts===2,'body change invalidates')
  await prepareCachedRichDocument(context,'<p>Changed</p>',true,{},io);check(puts===3,'image policy change invalidates')
  await prepareCachedRichDocument(context,'<p>Changed</p>',true,{a:'data:image/png;base64,aGVsbG8='},io);check(puts===4,'CID variant invalidates')
  check(renderInput('x',false,{a:'1',b:'2'})===renderInput('x',false,{b:'2',a:'1'}),'CID order canonical')
  record.version=-1;await prepareCachedRichDocument(context,'<p>Changed</p>',true,{a:'data:image/png;base64,aGVsbG8='},io);check(puts===5,'obsolete sanitizer version rejected')
  epoch='2';await prepareCachedRichDocument(context,'<p>Stale</p>',false,{},io);check(puts===5&&reads===6,'stale context does not read or reinsert')
  epoch='1';const race:RenderCacheIO={...io,read:async()=>{epoch='2';return record}}
  await prepareCachedRichDocument(context,'<p>Race</p>',false,{},race);check(puts===5,'clear during read prevents reinsertion')
  const throwing:RenderCacheIO={...io,generation:()=> '1',read:async()=>{throw new Error('synthetic')},write:async()=>{throw new Error('synthetic')}}
  check((await prepareCachedRichDocument(context,'<p>Fresh safe fallback</p>',false,{},throwing)).hasContent,'cache errors preserve readable sanitized fallback')
  Script.exit({suite:'reading-upgrade',passed:true,assertions,liveNetworkRequests:0,keychainAccesses:0,storageAccesses:0,modelCalls:0})
}
main().catch(error=>Script.exit({suite:'reading-upgrade',passed:false,assertions,failure:error instanceof Error?error.message:'failed'}))
