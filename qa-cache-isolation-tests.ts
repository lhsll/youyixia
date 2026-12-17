// Offline: native IN-MEMORY SQLite only; injected accounts/providers and recovery IO.
import {Script} from 'scripting'
import {EncryptedMailCache} from './encrypted-mail-cache'
import {__installMailCacheForTests,cachedValue,cacheValue,cacheExternalBody,cacheGeneration,invalidateLocalScope,clearLocalMailCache,applyExternalCacheRemovals,externalCacheId,externalAttachmentCacheId} from './mail-cache-bridge'
import {ExternalAccountStore} from './external-store'
import {ExternalMailService} from './external-service'
import {ExternalAdapter,ExternalMessage,ExternalMailError} from './external-types'
import {externalUnified} from './aggregate-inbox'
import {resetUnopenedMailCache,UnopenedCacheResetIO} from './mail-cache-recovery'
const checks:string[]=[]
function ok(value:unknown,label:string){if(!value)throw new Error(label);checks.push(label)}
function gate<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(accept=>{resolve=accept});return {promise,resolve}}
async function rejects(action:()=>Promise<unknown>,label:string,code?:string){let error:unknown;try{await action()}catch(e){error=e};ok(!!error&&(!code||(error instanceof ExternalMailError&&error.code===code)),label)}
const folder='imap:SU5CT1g',otherFolder='imap:QXJjaGl2ZQ'
function fixture(id='5:1'):ExternalMessage{return {id,folderId:folder,fromAddress:'synthetic@example.net',subject:'Synthetic body',receivedAt:new Date().toISOString(),bodyText:'private fixture',isRead:false,isFlagged:false,hasAttachments:true,attachments:[{id:'0',filename:'a.bin',contentType:'application/octet-stream',size:2,content:new Uint8Array([1,2])}]}}
async function main(){
 const suffix=String(Date.now()),cache=new EncryptedMailCache(SQLite.openInMemory('isolation-'+suffix),SQLite.openInMemory('isolation-fts-'+suffix),Crypto.generateSymmetricKey(256),{maxBytes:1024*1024,bodyDays:30});await cache.initialize();__installMailCacheForTests(cache)
 let raw:string|null=null;const store=new ExternalAccountStore({get:()=>raw,set:(_key,value)=>{raw=value;return true}})
 const a=store.save({id:'a'.repeat(32),provider:'gmail',address:'a@example.com',name:'A',readOnly:false,createdAt:1},{password:'abcdefghijklmnop'})
 const b=store.save({...a,id:'b'.repeat(32),address:'b@example.com',name:'B'},{password:'ponmlkjihgfedcba'})
 let providerCalls=0,attachmentCalls=0,mode='normal',readGate:ReturnType<typeof gate<void>>|undefined,readStarted:ReturnType<typeof gate<void>>|undefined
 const adapter:ExternalAdapter={verify:async s=>({address:s.account.address}),folders:async()=>[],list:async()=>({items:[fixture()]}),sync:async()=>({items:[fixture()],removedIds:[],checkpoint:'cp'}),get:async(s,_folder,id)=>{providerCalls++;readStarted?.resolve();if(readGate)await readGate.promise;return {...fixture(id),bodyText:s.account.id,accountId:mode==='wrong-account'?b.id:undefined,folderId:mode==='wrong-folder'?otherFolder:folder,id:mode==='wrong-id'?'5:999':id}},flags:async()=>{},send:async()=>({accepted:true}),attachment:async()=>{attachmentCalls++;readStarted?.resolve();if(readGate)await readGate.promise;return new Uint8Array([1,2])}}
 const service=new ExternalMailService(store,{imap:adapter,microsoft:adapter}),scopeA=service.cacheScope(a.id),scopeB=service.cacheScope(b.id)
 const first=await service.getForReader(a.id,folder,'5:1'),second=await service.getForReader(b.id,folder,'5:1')
 ok(first.accountId===a.id&&second.accountId===b.id&&first.bodyText!==second.bodyText,'provider results bind to requested account before persistence')
 const calls=providerCalls;await service.getForReader(a.id,folder,'5:1');await service.getForReader(b.id,folder,'5:1');ok(providerCalls===calls,'same opaque IDs reopen isolated encrypted bodies without provider reads')
 ok((await service.list(a.id,{folderId:folder})).items[0].accountId===a.id,'legacy list results are also account-bound')
 const synced=await service.syncHeaders(a.id,{folderId:folder},mail=>externalUnified(a,mail));ok(synced.items[0].accountId===a.id,'incremental results are account-bound')
 for(const variant of ['wrong-account','wrong-folder','wrong-id']){mode=variant;await rejects(()=>service.getForReader(a.id,folder,'5:2',true),'reject '+variant+' provider detail','protocol')};mode='normal'
 ok(!await cachedValue(scopeA,externalCacheId(folder,'5:2'),'body'),'rejected provider identity never persists')
 await cacheValue(scopeA,externalCacheId(folder,'5:3'),'body',{...fixture('5:3'),accountId:b.id,bodyText:'wrong account'},fixture())
 const beforePoison=providerCalls;const recovered=await service.getForReader(a.id,folder,'5:3');ok(providerCalls===beforePoison+1&&recovered.accountId===a.id,'cached body with mismatched account is bypassed rather than displayed')
 await rejects(()=>service.attachment(b.id,first,first.attachments![0]),'reject attachment under another account','protocol')
 await rejects(()=>service.attachment(a.id,{...first,accountId:undefined},first.attachments![0]),'reject unbound attachment source','protocol')
 ok(attachmentCalls===0,'cross-account and unbound attachments do not reach providers')
 readGate=gate<void>();readStarted=gate<void>();const duplicateOne=service.getForReader(a.id,folder,'5:4'),duplicateTwo=service.getForReader(a.id,folder,'5:4');await readStarted.promise;const duringDuplicate=providerCalls;readGate.resolve();await Promise.all([duplicateOne,duplicateTwo]);ok(providerCalls===duringDuplicate,'concurrent detail opens share one provider flight');readGate=undefined;readStarted=undefined
 readGate=gate<void>();readStarted=gate<void>();const late=service.getForReader(a.id,folder,'5:5');await readStarted.promise;await invalidateLocalScope(scopeA);readGate.resolve();await rejects(()=>late,'invalidate rejects late provider body','cancelled');readGate=undefined;readStarted=undefined
 ok(!await cachedValue(scopeA,externalCacheId(folder,'5:5'),'body'),'late body cannot repopulate invalidated scope')
 // Delay a bridge put BEFORE its native serial guard. The old implementation's
 // post-put clearScope erased the fresh value in this exact ordering.
 const put=cache.put.bind(cache),putStarted=gate<void>(),putGate=gate<void>()
 cache.put=async(...args:Parameters<EncryptedMailCache['put']>)=>{if(args[1]==='stale'){putStarted.resolve();await putGate.promise};return put(...args)}
 const stale=cacheValue(scopeA,'stale','checkpoint',{old:true});await putStarted.promise;await invalidateLocalScope(scopeA);ok(await cacheValue(scopeA,'fresh','checkpoint',{fresh:true}),'new generation writes after cleanup barrier');putGate.resolve();ok(!await stale,'old generation queued put is rejected');ok(!!await cachedValue(scopeA,'fresh','checkpoint')&&!await cachedValue(scopeA,'stale','checkpoint'),'late put cannot delete fresh generation or resurrect stale data');cache.put=put
 const clearScope=cache.clearScope.bind(cache);cache.clearScope=async()=>{throw new Error('synthetic cleanup failure')}
 ok(!await invalidateLocalScope(scopeA),'cleanup failure is reported without unhandled rejection')
 ok(!await cachedValue(scopeA,'fresh','checkpoint')&&!await cacheValue(scopeA,'blocked','checkpoint',{}),'failed cleanup blocks both reads and writes')
 cache.clearScope=clearScope;ok(await invalidateLocalScope(scopeA)&&await cacheValue(scopeA,'retry','checkpoint',{}),'successful retry releases failed-cleanup barrier')
 // Both modern and former attachment IDs must be deleted along with a tombstone.
 const kept={...fixture('5:keep'),accountId:a.id},gone={...fixture('5:gone'),accountId:a.id},other={...fixture('5:other'),folderId:otherFolder,accountId:a.id}
 for(const mail of [kept,gone,other]){await cacheExternalBody(scopeA,mail);await cacheValue(scopeA,externalCacheId(mail.folderId,mail.id),'header',externalUnified(a,mail));await cacheValue(scopeA,externalAttachmentCacheId(mail.folderId,mail.id,'0'),'attachment',{base64:'AQI='})}
 await cacheValue(scopeA,'attachment:'+externalCacheId(folder,gone.id)+':legacy','attachment',{base64:'AQI='})
 await cacheValue(scopeA,'sync:'+folder,'checkpoint',{checkpoint:'inbox-cp'});await cacheValue(scopeA,'sync:'+otherFolder,'checkpoint',{checkpoint:'archive-cp'})
 const oldToken=cacheGeneration(scopeA);ok(await applyExternalCacheRemovals(scopeA,folder,[gone.id]),'tombstone commits related-record transaction')
 ok(!await cachedValue(scopeA,externalCacheId(folder,gone.id),'body')&&!await cachedValue(scopeA,externalAttachmentCacheId(folder,gone.id,'0'),'attachment')&&!await cachedValue(scopeA,'attachment:'+externalCacheId(folder,gone.id)+':legacy','attachment'),'tombstone removes body and both attachment key formats')
 ok(!await cacheExternalBody(scopeA,gone,oldToken),'tombstone invalidates already-running old body writes')
 ok(!!await cachedValue(scopeA,externalCacheId(folder,kept.id),'body')&&!!await cachedValue(scopeB,externalCacheId(folder,'5:1'),'body'),'tombstone preserves unrelated message and account')
 await applyExternalCacheRemovals(scopeA,folder,[],true)
 ok(!await cachedValue(scopeA,externalCacheId(folder,kept.id),'header')&&!await cachedValue(scopeA,'sync:'+folder,'checkpoint'),'folder reset removes its headers and checkpoint')
 ok(!!await cachedValue(scopeA,externalCacheId(otherFolder,other.id),'body')&&!!await cachedValue(scopeA,externalAttachmentCacheId(otherFolder,other.id,'0'),'attachment')&&!!await cachedValue(scopeA,'sync:'+otherFolder,'checkpoint'),'folder reset preserves other-folder body attachment and checkpoint')
 await clearLocalMailCache();ok((await cache.stats()).payloadBytes===0,'global clear empties all installed in-memory cache records')
 // A reset page may re-add a key that existed before the reset; it must not also
 // return that same key as a tombstone to the aggregate engine.
 await service.syncHeaders(a.id,{folderId:folder},mail=>externalUnified(a,mail))
 const sync=adapter.sync!;adapter.sync=async()=>({items:[fixture()],removedIds:[],checkpoint:'new-cp',reset:true})
 const reset=await service.syncHeaders(a.id,{folderId:folder},mail=>externalUnified(a,mail));ok(reset.items.length===1&&(!('removedKeys' in reset)||!(reset.removedKeys as string[]).includes(externalUnified(a,fixture()).key)),'reset page does not tombstone its own reinserted message');adapter.sync=sync
 // Graph may update content under an existing ID: keep only the fresh header.
 const graphAccount=store.save({...a,id:'c'.repeat(32),provider:'microsoft',address:'graph@example.com',clientId:'12345678-1234-1234-1234-123456789abc'},{accessToken:'synthetic-token'})
 const graphScope=service.cacheScope(graphAccount.id),graphMail=await service.getForReader(graphAccount.id,folder,'5:graph')
 await service.attachment(graphAccount.id,graphMail,graphMail.attachments![0]);ok(!!await cachedValue(graphScope,externalCacheId(folder,'5:graph'),'body')&&!!await cachedValue(graphScope,externalAttachmentCacheId(folder,'5:graph','0'),'attachment'),'Graph fixture begins with separately cached body and attachment')
 adapter.sync=async()=>({items:[fixture('5:graph')],removedIds:[],checkpoint:'graph-updated'})
 await service.syncHeaders(graphAccount.id,{folderId:folder},mail=>externalUnified(graphAccount,mail))
 ok(!await cachedValue(graphScope,externalCacheId(folder,'5:graph'),'body')&&!await cachedValue(graphScope,externalAttachmentCacheId(folder,'5:graph','0'),'attachment'),'Graph upsert discards prior body and attachment with the same opaque ID')
 ok(!!await cachedValue(graphScope,externalCacheId(folder,'5:graph'),'header')&&(await cachedValue<any>(graphScope,'sync:'+folder,'checkpoint'))?.checkpoint==='graph-updated','Graph upsert commits fresh header and checkpoint after content invalidation')
 adapter.sync=sync;store.remove(graphAccount.id)
 // Reconnect with the same local id but a changed mailbox fingerprint.
 const previousScope=service.cacheScope(a.id);const changed=store.save({...a,address:'changed@example.com'},{password:'new-password'});ok(changed.id===a.id&&store.list().length===2&&service.cacheScope(a.id)!==previousScope,'same-id mailbox edit replaces entry and rotates cache namespace without duplicate IDs')
 const beforeConflict=raw;await rejects(async()=>{store.save({...changed,address:b.address},{password:'new-password'})},'reject same-id edit colliding with another mailbox','validation');ok(raw===beforeConflict&&store.list().length===2,'account collision leaves stored accounts unchanged')
 // Recovery tests use injected no-op IO: never remove real files or keys.
 let order:string[]=[];const io:UnopenedCacheResetIO={removeFiles:async()=>{order.push('files')},filesAbsent:()=>true,removeKey:()=>{order.push('key');return true},keyAbsent:()=>true}
 await resetUnopenedMailCache(io);ok(order.join(',')==='files,key','explicit unopened-cache reset removes files before cache key')
 order=[];await rejects(()=>resetUnopenedMailCache({...io,removeFiles:async()=>{throw new Error('delete failed')}}),'failed file deletion rejects reset');ok(order.length===0,'file deletion failure never deletes key')
 order=[];await rejects(()=>resetUnopenedMailCache({...io,filesAbsent:()=>false}),'remaining files reject reset');ok(!order.includes('key'),'unconfirmed file deletion preserves decryption key')
 await rejects(()=>resetUnopenedMailCache({...io,removeKey:()=>false}),'key deletion failure is not reported as success')
 await rejects(()=>resetUnopenedMailCache({...io,keyAbsent:()=>false}),'key absence must independently confirm reset')
 __installMailCacheForTests(undefined)
 Script.exit({passed:checks.length,checks,liveNetworkRequests:0,realKeychainReads:0,realStorageWrites:0,persistentDatabases:0,realFileRemovals:0})
}
main().catch(error=>{__installMailCacheForTests(undefined);Script.exit({failed:true,checksPassed:checks.length,reason:error instanceof Error?error.message:'offline isolation failure'})})
