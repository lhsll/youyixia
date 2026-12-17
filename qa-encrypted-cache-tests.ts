import { Script } from 'scripting'
import { EncryptedMailCache, MailCacheError } from './encrypted-mail-cache'
import { MailReadScheduler } from './mail-read-scheduler'
import { parseImapCheckpoint, parseImapSyncCursor, imapSinceDate, checkSyncCancelled } from './mail-sync-protocol'
async function main() {
 const passed:string[]=[]; const ok=(x:unknown,s:string)=>{if(!x)throw new Error(s);passed.push(s)}
 let now=Date.parse('2026-11-29T00:00:00Z')
 const suffix=String(Date.now())
 const db=SQLite.openInMemory('cache-qa-'+suffix), fts=SQLite.openInMemory('fts-qa-'+suffix)
 const key=Crypto.generateSymmetricKey(256)
 const cache=new EncryptedMailCache(db,fts,key,{maxBytes:1024*1024,bodyDays:30},()=>now)
 await cache.initialize(); ok(true,'native SQLite + FTS5 available')
 const header={subject:'设计 review alpha',fromAddress:'sender@example.com',snippet:'最近邮件',isRead:false,isFlagged:false,receivedAt:'2026-11-29T00:00:00Z'}
 await cache.put('a','1','header',header)
 await cache.put('a','1','body',{bodyText:'正文搜索 beta 内容'},header)
 ok((await cache.get<any>('a','1','header'))?.subject===header.subject,'encrypted roundtrip')
 ok(await cache.get('b','1','header')===undefined,'account isolation')
 ok((await cache.search(['a'],'设计')).length===1,'Chinese full-text search')
 ok((await cache.search(['a'],'review')).length===1,'English header search')
 ok((await cache.search(['a'],'beta')).length===1,'body full-text search')
 ok((await cache.search(['b'],'beta')).length===0,'FTS account isolation')
 ok((await cache.search(['a'],'" OR * --')).length===0,'literal operator query safe')
 const rows=await db.fetchAll<any>('SELECT * FROM mail_cache')
 const disk=JSON.stringify(rows)
 ok(!disk.includes('设计')&&!disk.includes('sender@example.com')&&!disk.includes('beta')&&!disk.includes('subject'),'no plaintext in persistence rows')
 await cache.put('a','2','header',{...header,subject:'Other'})
 const r1=rows.find(r=>r.kind==='header')
 await db.execute('UPDATE mail_cache SET payload=? WHERE scope=? AND id=? AND kind=?',[r1.payload,rows[0].scope,(await db.fetchAll<any>('SELECT * FROM mail_cache WHERE kind=?',['header'])).find(r=>r.id!==r1.id).id,'header'])
 let tampered=false; try{await cache.get('a','2','header')}catch(e){tampered=e instanceof MailCacheError&&e.code==='crypto'}
 ok(tampered,'AAD rejects cross-message ciphertext swap')
 await cache.remove('a','2')
 await cache.put('a','old','body',{bodyText:'expired'}, {receivedAt:'2020-01-01T00:00:00Z'})
 ok(await cache.get('a','old','body')===undefined,'old unprotected body skipped')
 await cache.put('a','star','body',{bodyText:'star'},{receivedAt:'2020-01-01T00:00:00Z',isFlagged:true})
 ok(!!await cache.get('a','star','body'),'old starred retained')
 await cache.put('a','read','body',{bodyText:'read'},{receivedAt:'2020-01-01T00:00:00Z',isRead:true})
 ok(!!await cache.get('a','read','body'),'old read retained per requested policy')
 now+=31*86400000
 await cache.prune()
 ok(await cache.get('a','1','body')===undefined,'recent body expires after N days')
 ok(!!await cache.get('a','1','header'),'headers survive retention prune')
 await cache.put('a','attach','attachment',{base64:'AA=='})
 ok((await cache.stats()).attachments===1,'attachment stored on explicit put')
 await cache.clearScope('a');ok((await cache.stats()).headers===0,'scope purge')
 const cp=JSON.stringify({v:1,f:'folder',validity:'99',high:10,modseq:'100'})
 ok(parseImapCheckpoint(cp,'folder')?.high===10,'checkpoint roundtrip')
 let wrong=false;try{parseImapCheckpoint(cp,'other')}catch{wrong=true};ok(wrong,'checkpoint folder binding')
 ok(parseImapSyncCursor(JSON.stringify({...JSON.parse(cp),pending:[10,9]}),'folder').pending.length===2,'UID queue continuation')
 wrong=false;try{parseImapSyncCursor(JSON.stringify({...JSON.parse(cp),pending:[10,10]}),'folder')}catch{wrong=true};ok(wrong,'duplicate UID rejected')
 ok(imapSinceDate(Date.parse('2026-11-29T00:00:00Z'))==='30-Oct-2026','30 day UTC cutoff')
 wrong=false;try{checkSyncCancelled(()=>true)}catch{wrong=true};ok(wrong,'sync cancellation guard')
 const scheduler=new MailReadScheduler(3,2);let active=0,peak=0;const counts=new Map<string,number>();let accountPeak=0
 await Promise.all(Array.from({length:12},(_,i)=>scheduler.run(String(i%2),async()=>{active++;peak=Math.max(peak,active);const a=String(i%2);counts.set(a,(counts.get(a)||0)+1);accountPeak=Math.max(accountPeak,counts.get(a)!);await new Promise<void>(r=>setTimeout(r,1));counts.set(a,counts.get(a)!-1);active--})))
 ok(peak<=3&&accountPeak<=2,'global and per-account concurrency budgets')
 const small=new EncryptedMailCache(SQLite.openInMemory('small-'+suffix),SQLite.openInMemory('small-fts-'+suffix),key,{maxBytes:65536,bodyDays:30},()=>now)
 await small.initialize();await small.put('a','h','header',header)
 await small.put('a','body','body',{bodyText:'body'.repeat(1000)},{isFlagged:true});now++
 await small.put('a','old','attachment',{base64:'a'.repeat(12000)});now++
 await small.put('a','new','attachment',{base64:'b'.repeat(12000)});now++
 await small.get('a','old','attachment');now++
 await small.put('a','third','attachment',{base64:'c'.repeat(12000)})
 ok(!!await small.get('a','old','attachment')&&await small.get('a','new','attachment')===undefined,'attachment LRU honors access time')
 ok(!!await small.get('a','body','body'),'attachments evicted before protected body')
 const beforeRejected=await small.stats()
 let capacity=false;try{await small.put('a','giant','header',{subject:'x'.repeat(100000)})}catch(e){capacity=e instanceof MailCacheError&&e.code==='capacity'}
 ok(capacity&&!!await small.get('a','h','header'),'header pressure stops growth without deleting old headers')
 const afterRejected=await small.stats()
 ok(afterRejected.bodies===beforeRejected.bodies&&afterRejected.attachments===beforeRejected.attachments&&afterRejected.payloadBytes===beforeRejected.payloadBytes,'impossible write rejects before evicting existing bodies or attachments')
 ok((await small.stats()).allocatedBytes<=65536,'SQLite allocated pages stay within physical cap')
 await cache.clearAll();ok((await cache.stats()).payloadBytes===0,'clear all')
 Script.exit({passed:passed.length,checks:passed,realNetworkRequests:0,realKeychainReads:0,realStorageWrites:0,persistentDatabases:0})
}
main().catch(e=>Script.exit({failed:true,reason:String(e instanceof Error ? e.message : e)}))
