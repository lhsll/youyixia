import { Script } from 'scripting'
import { EncryptedMailCache } from './encrypted-mail-cache'
import { __installMailCacheForTests, cacheValue, cachedValue, applyExternalCacheRemovals, externalCacheId, cacheGeneration } from './mail-cache-bridge'
let assertions=0
function check(value:unknown,label:string){if(!value)throw new Error(label);assertions++}
async function main(){
 let now=Date.parse('2026-11-29T00:00:00Z'); const suffix=String(Date.now()),key=Crypto.generateSymmetricKey(256)
 const db=SQLite.openInMemory('render-cache-'+suffix),fts=SQLite.openInMemory('render-fts-'+suffix)
 const cache=new EncryptedMailCache(db,fts,key,{maxBytes:1024*1024,bodyDays:30},()=>now)
 await cache.initialize()
 const value={document:'<!doctype html><p>synthetic-private-content</p>'}
 await cache.put('account-a','1','render',value,{isRead:true})
 check((await cache.get<any>('account-a','1','render'))?.document===value.document,'render AES-GCM roundtrip')
 check(await cache.get('account-b','1','render')===undefined,'render account isolation')
 check(!JSON.stringify(await db.fetchAll('SELECT * FROM mail_cache')).includes('synthetic-private-content'),'no HTML plaintext in SQLite payload')
 await cache.put('account-a','1','body',{bodyText:'original'},{isRead:true})
 check((await cache.get<any>('account-a','1','body'))?.bodyText==='original'&&!!await cache.get('account-a','1','render'),'render and body have independent kind AAD')
 await cache.put('account-a','old','render',value,{receivedAt:'2020-01-01T00:00:00Z'})
 check(await cache.get('account-a','old','render')===undefined,'old unprotected render not retained')
 await cache.put('account-a','expires','render',value,{receivedAt:'2026-11-29T00:00:00Z'});now+=31*86400000;await cache.prune()
 check(await cache.get('account-a','expires','render')===undefined&&!!await cache.get('account-a','1','render'),'render retention equals body retention')
 __installMailCacheForTests(cache)
 const scope='external:synthetic:epoch',id=externalCacheId('folder','1'),other=externalCacheId('folder','2')
 await cacheValue(scope,id,'render',value,{isRead:true});await cacheValue(scope,other,'render',value,{isRead:true})
 const old=cacheGeneration(scope);await applyExternalCacheRemovals(scope,'folder',['1'])
 check(await cachedValue(scope,id,'render')===undefined&&!!await cachedValue(scope,other,'render'),'tombstone removes only target render')
 check(!await cacheValue(scope,id,'render',value,{isRead:true},old),'tombstone generation rejects late render write')
 await applyExternalCacheRemovals(scope,'folder',[],true)
 check(await cachedValue(scope,other,'render')===undefined,'folder reset removes related render')
 const small=new EncryptedMailCache(SQLite.openInMemory('render-small-'+suffix),SQLite.openInMemory('render-small-fts-'+suffix),key,{maxBytes:65536,bodyDays:30},()=>now)
 await small.initialize();await small.put('a','h','header',{subject:'keep'});await small.put('a','b','body',{bodyText:'b'.repeat(4000)},{isRead:true});now++
 await small.put('a','attachment','attachment',{base64:'a'.repeat(10000)});now++
 await small.put('a','r','render',{document:'x'.repeat(10000)},{isRead:true});now++
 await small.put('a','next','attachment',{base64:'n'.repeat(14000)})
 check(await small.get('a','r','render')===undefined&&!!await small.get('a','attachment','attachment')&&!!await small.get('a','b','body'),'rebuildable render evicted before attachments and body')
 await cache.remove('account-a','1')
 check(await cache.get('account-a','1','render')===undefined&&await cache.get('account-a','1','body')===undefined,'message remove includes derived HTML')
 __installMailCacheForTests()
 Script.exit({suite:'render-persistence',passed:true,assertions,persistentDatabases:0,realKeychainReads:0,realStorageWrites:0,realNetworkRequests:0})
}
main().catch(error=>Script.exit({suite:'render-persistence',passed:false,assertions,failure:error instanceof Error?error.message:'failed'}))
