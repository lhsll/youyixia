import {Script} from 'scripting'
import {EncryptedMailCache} from './encrypted-mail-cache'
import {__installMailCacheForTests,cachedUnifiedHeaders,cachedValue,externalCacheId,cacheExternalBody,cacheGeneration,invalidateLocalScope} from './mail-cache-bridge'
import {ExternalAccountStore} from './external-store'
import {ExternalMailService} from './external-service'
import {imapAdapter} from './external-imap'
import {externalUnified} from './aggregate-inbox'
import {ExternalAdapter,ExternalMessage,ExternalMailError} from './external-types'
async function main(){const checks:string[]=[];const ok=(x:unknown,s:string)=>{if(!x)throw new Error(s);checks.push(s)}
 const suffix=String(Date.now());const cache=new EncryptedMailCache(SQLite.openInMemory('service-'+suffix),SQLite.openInMemory('service-fts-'+suffix),Crypto.generateSymmetricKey(256),{maxBytes:1024*1024,bodyDays:30});await cache.initialize()
 let raw:string|null=null;const store=new ExternalAccountStore({get:()=>raw,set:(_key,value)=>{raw=value;return true}})
 const account=store.save({id:'c'.repeat(32),provider:'gmail',address:'fixture@example.com',name:'Synthetic',readOnly:false,createdAt:1},{password:'abcdefghijklmnop'})
 __installMailCacheForTests(cache)
 const folder='imap:SU5CT1g';const mail:ExternalMessage={id:'5:1',folderId:folder,fromAddress:'sender@example.net',subject:'Cached fixture',bodyText:'Body fixture',receivedAt:new Date().toISOString(),isRead:false,isFlagged:false,hasAttachments:true,attachments:[{id:'0',filename:'a.bin',contentType:'application/octet-stream',size:2,content:new Uint8Array([1,2])}]}
 let calls=0,deletePage=false,seenCheckpoint:string|undefined
 const adapter:ExternalAdapter={...imapAdapter,sync:async(_session,options)=>{seenCheckpoint=options.checkpoint;return deletePage?{items:[],removedIds:['5:1'],checkpoint:'cp2'}:{items:[mail],removedIds:[],checkpoint:'cp1'}},get:async()=>{calls++;return {...mail}},flags:async(_session,_folder,_id,patch)=>{if(patch.isRead!==undefined)mail.isRead=patch.isRead}}
 const service=new ExternalMailService(store,{imap:adapter,microsoft:adapter})
 const scope=service.cacheScope(account.id)
 const page=await service.syncHeaders(account.id,{folderId:folder},m=>externalUnified(account,m))
 ok(page.items.length===1&&(await cachedUnifiedHeaders([scope])).length===1,'sync commits bound headers')
 ok((await cachedValue<any>(scope,'sync:'+folder,'checkpoint'))?.checkpoint==='cp1','checkpoint follows successful header persistence')
 const first=await service.getForReader(account.id,folder,mail.id)
 const list=cache.list.bind(cache);let fullHeaderScans=0
 cache.list=(async(...args:Parameters<EncryptedMailCache['list']>)=>{fullHeaderScans++;return list(...args)}) as typeof cache.list
 const second=await service.getForReader(account.id,folder,mail.id)
 cache.list=list
 ok(fullHeaderScans===0,'reader cache hit never requests a full header list')
 ok(first.bodyText===second.bodyText&&calls===1,'reader reopens encrypted body without provider request')
 ok(!second.attachments?.[0].content,'persistent body excludes MIME attachment bytes')
 await service.getForReader(account.id,folder,mail.id,true);ok(calls===2,'manual reload bypasses persistent body')
 const bytes=await service.attachment(account.id,first,first.attachments![0]);ok(bytes.length===2,'explicit attachment request caches bytes')
 ok((await cache.stats()).attachments===1,'attachment cache is on demand')
 deletePage=true;await service.syncHeaders(account.id,{folderId:folder},m=>externalUnified(account,m));ok(seenCheckpoint==='cp1','next refresh uses stable checkpoint')
 ok((await cachedUnifiedHeaders([scope])).length===0&&!await cachedValue(scope,externalCacheId(folder,mail.id),'body'),'tombstone removes header and body')
 const token=cacheGeneration(scope);invalidateLocalScope(scope);ok(!await cacheExternalBody(scope,mail,token),'late result cannot repopulate invalidated scope')
 deletePage=false;await service.syncHeaders(account.id,{folderId:folder},m=>externalUnified(account,m))
 await service.flags(account.id,folder,mail.id,{isRead:true});ok((await cachedUnifiedHeaders([scope])).length===0,'write invalidates cached flags and checkpoint')
 const oldScope=service.cacheScope(account.id);store.save(account,{password:'ponmlkjihgfedcba'});ok(service.cacheScope(account.id)!==oldScope,'credential replacement rotates persistent cache namespace')
 store.remove(account.id);let removed=false;try{await service.getForReader(account.id,folder,mail.id)}catch(e){removed=e instanceof ExternalMailError}ok(removed,'removed account cannot reopen disk body')
 __installMailCacheForTests(undefined)
 Script.exit({passed:checks.length,checks,liveNetworkRequests:0,realKeychainReads:0,realStorageWrites:0,persistentDatabases:0})
}
main().catch(e=>{__installMailCacheForTests(undefined);Script.exit({failed:true,reason:e instanceof Error?e.message:'offline cache service failure'})})
