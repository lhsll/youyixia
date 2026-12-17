// Synthetic TLS/HTTP only. No native account, Keychain, Storage, or live network.
import { Script } from 'scripting'
import { Buffer } from 'node:buffer'
import { imapAdapter,__setImapTestHooks } from './external-imap'
import { microsoftAdapter,__setMicrosoftTestHooks } from './external-microsoft'
import { ExternalMailError,ProviderSession,ExternalMessage,HeaderSyncOptions,EXTERNAL_PAGE_SIZE,EXTERNAL_BACKFILL_PAGE_SIZE } from './external-types'
import { validateAccount } from './external-validation'
const checks:string[]=[]
function ok(x:unknown,s:string){if(!x)throw new Error(s);checks.push(s)}
const inbox='imap:SU5CT1g'
function session():ProviderSession{return {account:validateAccount({id:'a'.repeat(32),provider:'gmail',address:'fixture@example.com',name:'Synthetic',readOnly:true,createdAt:1}),secret:{password:'abcdefghijklmnop'},saveSecret:()=>{throw new Error('unexpected secret write')}}}
class Socket {
 authorized=true;destroyed=false;writes:string[]=[];listeners=new Map<string,Function[]>();constructor(private condstore=true,private validity='5'){}
 on(k:string,fn:Function){this.listeners.set(k,[...(this.listeners.get(k)||[]),fn]);return this}
 emit(k:string,...args:any[]){for(const fn of this.listeners.get(k)||[])fn(...args)}
 setTimeout(){return this}
 later(fn:()=>void){setTimeout(()=>{if(!this.destroyed)fn()},0)}
 send(value:string|Uint8Array){this.emit('data',typeof value==='string'?Buffer.from(value):value)}
 start(){this.emit('secureConnect');this.send('* OK synthetic\r\n')}
 private sendHeader(sequence:number,id:number){const raw=Buffer.from(`From: synthetic@example.net\r\nTo: fixture@example.com\r\nSubject: message ${id}\r\nDate: 29 Nov 2026 00:00:00 +0000\r\n\r\n`);this.send(`* ${sequence} FETCH (UID ${id} FLAGS () INTERNALDATE "29-Nov-2026 00:00:00 +0000" BODY[HEADER.FIELDS (FROM TO SUBJECT DATE)] {${raw.length}}\r\n`);this.send(new Uint8Array(raw));this.send(')\r\n')}
 write(input:string|Uint8Array,callback?:(error?:Error|null)=>void){const line=String(input);this.writes.push(line);this.later(()=>{callback?.(null);const tag=/^S\d+/.exec(line)?.[0]||'S0000'
 if(line.includes(' CAPABILITY'))this.send(`* CAPABILITY IMAP4rev1${this.condstore?' CONDSTORE':''}\r\n${tag} OK caps\r\n`)
 else if(line.includes(' LOGIN '))this.send(`${tag} OK login\r\n`)
 else if(line.includes(' EXAMINE '))this.send(`* 40 EXISTS\r\n* OK [UIDVALIDITY ${this.validity}] valid\r\n${this.condstore?'* OK [HIGHESTMODSEQ 101] current\r\n':''}${tag} OK examine\r\n`)
 else if(line.includes('UID SEARCH'))this.send(`* SEARCH ${line.includes('SINCE')?'31 32 33 34 35 36 37 38 39 40':Array.from({length:40},(_,i)=>i+1).join(' ')}\r\n${tag} OK search\r\n`)
 else if(line.includes('CHANGEDSINCE'))this.send(`* 1 FETCH (UID 7 FLAGS (\\Seen) MODSEQ (101))\r\n${tag} OK changed\r\n`)
 else if(line.includes('UID FETCH *'))this.send(`* 40 FETCH (UID 40)\r\n${tag} OK uid\r\n`)
 else if(line.includes('UID FETCH')){const ids=/UID FETCH ([\d,]+)/.exec(line)?.[1].split(',').map(Number)||[];for(const id of ids)if(id>=1&&id<=40)this.sendHeader(id,id);this.send(`${tag} OK headers\r\n`)}
 else if(/ FETCH (\d+):(\d+) /.test(line)){const match=/ FETCH (\d+):(\d+) /.exec(line)!;const lo=Number(match[1]);const hi=Number(match[2]);for(let seq=lo;seq<=hi;seq++)this.sendHeader(seq,seq);this.send(`${tag} OK headers\r\n`)}
 else this.send(`${tag} BAD unexpected\r\n`)
 });return true}
 destroy(){this.destroyed=true;this.emit('close');return this}
}
async function imap(options:Partial<HeaderSyncOptions>={},condstore=true,validity='5'){
 const sockets:Socket[]=[]
 // This suite asserts per-operation connection lifecycle; reuse is covered by
 // qa-imap-session-tests.ts.
 const restore=__setImapTestHooks({tlsConnect:(()=>{const s=new Socket(condstore,validity);sockets.push(s);s.later(()=>s.start());return s}) as any,sessionIdleMs:0})
 try{return {page:await imapAdapter.sync!(session(),{folderId:inbox,...options}),writes:sockets.flatMap(s=>s.writes),closed:()=>sockets.every(s=>s.destroyed)}}finally{restore()}
}
function response(status:number,data:any){return {status,ok:status>=200&&status<300,headers:{get:()=>null},json:async()=>data}}
const graphSession:ProviderSession={account:{id:'b'.repeat(32),provider:'microsoft',address:'fixture@example.com',name:'Synthetic',readOnly:true,createdAt:1,clientId:'12345678-1234-1234-1234-123456789abc'},secret:{accessToken:'synthetic-token'},saveSecret:()=>{throw new Error('unexpected refresh')}}
const graphBase='https://graph.microsoft.com/v1.0/me/mailFolders/opaque-folder/messages/delta'
async function graph(payload:any,options:Partial<HeaderSyncOptions>={},status=200){let count=0;const restore=__setMicrosoftTestHooks({fetch:(async(_url:any,init:any)=>{count++;ok(init.redirect==='error'&&init.method!== 'POST','delta is read-only and rejects redirects');return response(status,payload)}) as any});try{return {page:await microsoftAdapter.sync!(graphSession,{folderId:'opaque-folder',...options}),count}}finally{restore()}}
async function main(){
 const first=await imap();ok(first.page.items.length===EXTERNAL_PAGE_SIZE&&!!first.page.nextCursor&&!first.page.checkpoint,'initial headers paginated before checkpoint commit');ok(first.closed(),'sync closes TLS');ok(first.writes.some(x=>x.includes('(CONDSTORE)')),'CONDSTORE negotiated after capability');ok(first.writes.some(x=>/ FETCH 11:40 /.test(x)),'cold sync uses one bounded sequence window');ok(!first.writes.some(x=>x.includes('UID SEARCH')),'cold sync never inventories the mailbox');ok(!first.writes.some(x=>x.includes('BODY.PEEK[]')||x.includes('STORE ')),'header sync fetches no MIME or writes');ok(first.page.items.filter(x=>Number(x.id.split(':')[1])>=31).length===10,'all recent headers in first batch')
 const second=await imap({cursor:first.page.nextCursor});ok(second.page.items.length===40-EXTERNAL_PAGE_SIZE&&!second.page.nextCursor&&!!second.page.checkpoint,'continuation backfills up to '+EXTERNAL_BACKFILL_PAGE_SIZE+' and completes stable checkpoint');ok(!second.writes.some(x=>x.includes('UID SEARCH')),'continuation avoids inventory rescan');
 const cp=JSON.stringify({v:1,f:inbox,validity:'5',modseq:'100',high:39})
 const delta=await imap({checkpoint:cp,knownIds:Array.from({length:39},(_,i)=>`5:${i+1}`).concat('5:99')});ok(delta.page.items.length===2&&delta.page.items.some(x=>x.id==='5:7')&&delta.page.items.some(x=>x.id==='5:40'),'delta fetches only changed and new headers');ok(delta.page.removedIds.length===0,'legacy first page does not guess deletions');ok(delta.writes.some(x=>x.includes('UID FETCH * (UID)')),'new UIDs are bounded by a max-UID probe');ok(delta.writes.some(x=>x.includes('UID SEARCH UID 40:40')),'legacy checkpoint searches only the bounded new-UID span');ok(delta.writes.some(x=>/ FETCH 1:40 \(UID FLAGS\) \(CHANGEDSINCE 100\)/.test(x)),'MODSEQ changes use a sequence span');ok(!delta.writes.some(x=>x.includes('SEARCH ALL')),'legacy first page never inventories the mailbox');const deferred=await imap({checkpoint:delta.page.checkpoint,knownIds:Array.from({length:39},(_,i)=>`5:${i+1}`).concat('5:99')});ok(deferred.page.removedIds.includes('5:99'),'deferred reconciliation checks known IDs');ok(deferred.writes.some(x=>x.includes('UID FETCH 99,39,')),'deferred reconciliation uses targeted UID batches');ok(!deferred.writes.some(x=>x.includes('SEARCH ALL')),'deferred reconciliation never lists the mailbox');
 const reset=await imap({checkpoint:cp,knownIds:['5:1']},true,'6');ok(reset.page.reset&&reset.page.items.every(x=>x.id.startsWith('6:')),'UIDVALIDITY reset rejects old identity')
 const midReset=await imap({cursor:first.page.nextCursor,knownIds:['5:40']},true,'6');ok(midReset.page.reset&&midReset.page.items.every(x=>x.id.startsWith('6:'))&&!!midReset.page.nextCursor,'UIDVALIDITY change during initial pagination rebuilds instead of persisting a stuck cursor')
 const fallback=await imap({},false);ok(!fallback.writes.some(x=>x.includes('(CONDSTORE)')||x.includes('CHANGEDSINCE')),'unsupported CONDSTORE safely falls back');ok(fallback.writes.some(x=>/ FETCH 11:40 /.test(x))&&!fallback.writes.some(x=>x.includes('UID SEARCH')),'unsupported CONDSTORE still uses the bounded sequence window')
 let rejected=false;try{await imap({checkpoint:cp.replace(inbox,'other')})}catch(e){rejected=e instanceof ExternalMailError}ok(rejected,'wrong-folder checkpoint rejected')
 rejected=false;try{await imap({isCancelled:()=>true})}catch(e){rejected=e instanceof ExternalMailError&&e.code==='cancelled'}ok(rejected,'cancel before opening sync')
 const raw={id:'message-1',subject:'Synthetic',isRead:false,hasAttachments:false,flag:{flagStatus:'notFlagged'},from:{emailAddress:{address:'from@example.net'}},parentFolderId:'opaque-folder',receivedDateTime:'2026-11-29T00:00:00Z'}
 const g=await graph({value:[raw,{'id':'gone','@removed':{reason:'deleted'}}],'@odata.deltaLink':graphBase+'?$deltatoken=next'});ok(g.page.items.length===1&&g.page.removedIds[0]==='gone'&&!!g.page.checkpoint&&g.page.reset===true,'Graph initial snapshot resets stale headers and commits deltaLink')
 const both=await graph({value:[raw,{id:'message-1','@removed':{reason:'deleted'}}],'@odata.deltaLink':graphBase+'?$deltatoken=both'});ok(both.page.items.length===0&&both.page.removedIds.includes('message-1'),'same-page tombstone wins over duplicate upsert')
 const n=await graph({value:[],'@odata.nextLink':graphBase+'?$skiptoken=next'});ok(!!n.page.nextCursor&&!n.page.checkpoint,'empty Graph page can continue')
 for(const link of ['https://evil.example/messages/delta','https://graph.microsoft.com/v1.0/me/mailFolders/wrong/messages/delta',graphBase.replace('/delta',''),graphBase+'#fragment']){rejected=false;try{await graph({value:[],'@odata.deltaLink':link})}catch(e){rejected=e instanceof ExternalMailError}ok(rejected,'reject untrusted delta endpoint')}
 for(const query of ['?$expand=attachments','?$select=id,body','?$top=100','?$skiptoken=a&$skiptoken=b']){rejected=false;try{await graph({value:[],'@odata.deltaLink':graphBase+query})}catch(e){rejected=e instanceof ExternalMailError}ok(rejected,'reject invalid or body-bearing delta parameters')}
 const continued=await graph({value:[],'@odata.deltaLink':graphBase+'?$deltatoken=completed'},{cursor:graphBase+'?$skiptoken=page2'});ok(!continued.page.reset,'Graph continuation does not clear earlier snapshot pages')
 const missing=await graph({}, {checkpoint:graphBase+'?$deltatoken=old'},404);ok(missing.page.reset&&!!missing.page.nextCursor&&missing.count===1,'missing Graph checkpoint resets in one request')
 let partialCalls=0;const restorePartial=__setMicrosoftTestHooks({fetch:(async()=>{partialCalls++;return partialCalls===1?response(200,{value:[{id:'vanished',isRead:true}],'@odata.deltaLink':graphBase+'?$deltatoken=partial'}):response(404,{})}) as any});try{const page=await microsoftAdapter.sync!(graphSession,{folderId:'opaque-folder'});ok(page.items.length===0&&page.removedIds.includes('vanished')&&partialCalls===2,'partial delta entry disappearing before header resolution becomes a tombstone')}finally{restorePartial()}
 const expired=await graph({}, {checkpoint:graphBase+'?$deltatoken=old'},410);ok(expired.page.reset&&!!expired.page.nextCursor&&expired.count===1,'expired Graph token resets without retry')
 rejected=false;try{await graph({value:[],'@odata.nextLink':graphBase+'?$skiptoken=x'},{cursor:graphBase+'?$skiptoken=x'})}catch(e){rejected=e instanceof ExternalMailError}ok(rejected,'Graph repeated cursor rejected')
 Script.exit({passed:checks.length,checks,liveNetworkRequests:0,realKeychainReads:0,realStorageWrites:0})
}
main().catch(e=>Script.exit({failed:true,reason:e instanceof Error?e.message:'offline protocol assertion failed'}))
