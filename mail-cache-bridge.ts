import { EncryptedMailCache, CacheKind, CacheMeta } from './encrypted-mail-cache'
import { getMailCachePreferences, saveMailCachePreferences, MailCachePreferences } from './cache-preferences'
import type { UnifiedMail } from './aggregate-inbox'
import type { Mail } from './api'
import type { ExternalMessage } from './external-types'
import { resetUnopenedMailCache } from './mail-cache-recovery'
let cache: EncryptedMailCache | undefined
let preferences: MailCachePreferences | undefined
let problem = ''
let generation = 0
let initializing: Promise<void> | undefined
let globalBarrier: Promise<boolean> = Promise.resolve(true)
let globallyBlocked = false
const epochs = new Map<string,number>()
const barriers = new Map<string,Promise<boolean>>()
const blocked = new Set<string>()
const subscribers = new Set<() => void>()
function changed() { for (const callback of subscribers) { try { callback() } catch {} } }
function report(error: unknown) { problem = error instanceof Error && error.name === 'MailCacheError' ? error.message : '本地缓存暂不可用；不会改用明文存储。可在设置中确认清除离线副本后重建，联网读取仍可继续。'; changed() }
export function subscribeMailCache(callback: () => void): () => void { subscribers.add(callback); return () => { subscribers.delete(callback) } }
export function mailCacheStatus() { return { ready: !!cache && !globallyBlocked, enabled: preferences?.enabled !== false, error: problem } }
export function currentMailCachePreferences() { return preferences || getMailCachePreferences() }
export function seekCacheScope(credential: string): string { if (!credential) return ''; const data = Data.fromRawString('seek-cache-credential-v1:' + credential); if (!data) return ''; return 'seek:' + Crypto.sha256(data).toHexString() }
export function externalCacheScope(id: string, epoch: string): string { return `external:${id}:${epoch}` }
export function externalCacheId(folder: string, id: string): string { return JSON.stringify([folder,id]) }
export function externalAttachmentCacheId(folder:string,id:string,attachment:string):string { return JSON.stringify(['attachment',folder,id,attachment]) }
export function cacheGeneration(scope: string) { return `${generation}:${epochs.get(scope) || 0}` }
function usable(next:EncryptedMailCache,scope:string,token:string) { return cache===next && preferences?.enabled===true && !globallyBlocked && !blocked.has(scope) && token===cacheGeneration(scope) }
async function readyFor(scope:string) { await globalBarrier; await barriers.get(scope) }
export async function initializeMailCache(): Promise<void> {
  if (cache) return
  if (initializing) return initializing
  const token=generation
  const flight=(async()=>{
    preferences = getMailCachePreferences()
    if (!preferences.enabled) { changed(); return }
    try {
      const directory = FileManager.appGroupDocumentsDirectory + '/seek-mail-cache-v1'
      const path = directory + '/cache.sqlite'
      const keyName = 'seek-mail.cache-key.v1'
      const options = { synchronizable: false, accessibility: 'first_unlock_this_device' as const }
      const raw: unknown = Keychain.get(keyName, { synchronizable: false })
      let key: Data | null = null
      if (typeof raw === 'string') { key = Data.fromBase64String(raw); if (!key || key.size !== 32) throw new Error('invalid key') }
      else {
        if ((raw !== null && raw !== undefined) || Keychain.contains(keyName,{synchronizable:false}) !== false || FileManager.existsSync(path)) throw new Error('cache key inaccessible')
        key = Crypto.generateSymmetricKey(256)
        if (!Keychain.set(keyName,key.toBase64String(),options) || Keychain.get(keyName,{synchronizable:false}) !== key.toBase64String()) throw new Error('cache key write failed')
      }
      await FileManager.createDirectory(directory,true)
      const db = SQLite.open(path,{foreignKeysEnabled:true,readonly:false,label:'seek-encrypted-cache',busyMode:3,journalMode:'wal',maximumReaderCount:2})
      const fts = SQLite.openInMemory('seek-mail-fts-' + Crypto.generateSymmetricKey(128).toHexString())
      const next = new EncryptedMailCache(db,fts,key,{maxBytes:preferences.maxMiB*1024*1024,bodyDays:preferences.bodyDays})
      await next.initialize(); await next.prune()
      if(token!==generation||!preferences.enabled)return
      for(const scope of [...blocked]){await next.clearScope(scope);blocked.delete(scope)}
      if(token!==generation||!preferences.enabled)return
      cache = next; globallyBlocked=false; problem = ''; changed()
    } catch(error) { report(error) }
  })()
  initializing=flight
  try{await flight}finally{if(initializing===flight)initializing=undefined}
}
/** Test installation never touches the native Keychain, Storage, or filesystem. */
export function __installMailCacheForTests(next?: EncryptedMailCache) { cache=next; preferences={enabled:true,maxMiB:256,bodyDays:30,backfill:false};problem='';generation++;epochs.clear();barriers.clear();blocked.clear();globallyBlocked=false;globalBarrier=Promise.resolve(true) }
export async function cachedValue<T>(scope:string,id:string,kind:CacheKind):Promise<T|undefined> {
  const next=cache,token=cacheGeneration(scope)
  if (!next || !scope) return undefined
  await readyFor(scope)
  if(!usable(next,scope,token))return undefined
  try { const result=await next.get<T>(scope,id,kind); return usable(next,scope,token) ? result : undefined } catch(error) {report(error);return undefined}
}
export async function cacheValue<T>(scope:string,id:string,kind:CacheKind,value:T,meta:CacheMeta={}, token=cacheGeneration(scope), isCurrent?:()=>boolean):Promise<boolean> {
  const next=cache
  if (!next || !scope) return false
  await readyFor(scope)
  const current=()=>usable(next,scope,token)&&(!isCurrent||isCurrent())
  if(!current())return false
  try { await next.put(scope,id,kind,value,meta,current); return current() } catch(error){report(error);return false}
}
/** Advance synchronously, then serialize cleanup. Failed cleanup blocks reads as well as writes. */
function mutateScope(scope:string,action:(next:EncryptedMailCache)=>Promise<void>):Promise<boolean> {
  if(!scope)return Promise.resolve(false)
  epochs.set(scope,(epochs.get(scope)||0)+1)
  const next=cache,token=cacheGeneration(scope),prior=barriers.get(scope),global=globalBarrier
  blocked.add(scope)
  const job=(async()=>{
    await global; await prior
    if(!next||cache!==next)return false
    try { await action(next);if(cache===next&&token===cacheGeneration(scope))blocked.delete(scope);return true }
    catch(error){report(error);return false}
  })()
  barriers.set(scope,job)
  void job.then(()=>{if(barriers.get(scope)===job)barriers.delete(scope)})
  return job
}
export function invalidateLocalScope(scope:string):Promise<boolean> { return mutateScope(scope,next=>next.clearScope(scope)) }
function messageParts(id:string,kind:CacheKind):string[]|undefined {
  try {
    const parts=JSON.parse(id)
    if(Array.isArray(parts)&&parts.every(x=>typeof x==='string')){
      if((kind==='header'||kind==='body'||kind==='render')&&parts.length===2)return parts
      if(kind==='attachment'&&parts.length===4&&parts[0]==='attachment')return parts.slice(1,3)
    }
  }catch{}
  // Read/clean the former attachment-key format without trusting its filename/id suffix.
  if(kind==='attachment'){
    const match=/^attachment:(\["(?:\\.|[^"\\])*","(?:\\.|[^"\\])*"\]):/.exec(id)
    if(match)try{return JSON.parse(match[1])}catch{}
  }
}
export function applyExternalCacheRemovals(scope:string,folder:string,ids:string[],reset=false):Promise<boolean> {
  const removed=new Set(ids)
  return mutateScope(scope,next=>next.deleteMatching(scope,(id,kind)=>{
    if(reset&&kind==='checkpoint'&&id==='sync:'+folder)return true
    const parts=messageParts(id,kind)
    return !!parts&&parts[0]===folder&&(reset||removed.has(parts[1]))
  },reset?undefined:ids.map(id=>externalCacheId(folder,id))))
}
export async function removeCachedValue(scope:string,id:string,kind?:CacheKind) { return mutateScope(scope,next=>next.remove(scope,id,kind)) }
export async function clearLocalMailCache() {
  generation++;globallyBlocked=true
  const next=cache,prior=globalBarrier
  const job=(async()=>{
    await prior
    try{
      if(next)await next.clearAll()
      else{
        if(initializing)await initializing
        const directory=FileManager.appGroupDocumentsDirectory+'/seek-mail-cache-v1',keyName='seek-mail.cache-key.v1'
        await resetUnopenedMailCache({removeFiles:async()=>{if(FileManager.existsSync(directory))await FileManager.remove(directory)},filesAbsent:()=>!FileManager.existsSync(directory),removeKey:()=>Keychain.remove(keyName,{synchronizable:false}),keyAbsent:()=>Keychain.contains(keyName,{synchronizable:false})===false})
      }
      if(cache===next){blocked.clear();globallyBlocked=false;problem=''}
      changed();return true
    }catch(error){report(error);return false}
  })()
  globalBarrier=job
  if(!await job)throw new Error('本地缓存清理未能确认；离线读取已暂停。')
}
export async function localMailCacheStats(){ const next=cache;if(!next)return undefined;await globalBarrier;try{return await next.stats()}catch(error){report(error);return undefined} }
export async function updateMailCachePreferences(next:MailCachePreferences) {
  const old=currentMailCachePreferences()
  // Settings already asks for destructive confirmation. Disable writes before clearing.
  if(!next.enabled)preferences={...old,enabled:false}
  if(cache&&next.enabled)await cache.setPolicy({maxBytes:next.maxMiB*1024*1024,bodyDays:next.bodyDays})
  if(!next.enabled){try{await clearLocalMailCache()}catch(error){preferences=old;throw error}}
  try{preferences=saveMailCachePreferences(next)}catch(error){preferences=old;if(cache)await cache.setPolicy({maxBytes:old.maxMiB*1024*1024,bodyDays:old.bodyDays});throw error}
  if(next.enabled&&!cache)await initializeMailCache()
  if(cache||!next.enabled)problem='';changed()
}
export function isUnifiedHeader(value:any):value is UnifiedMail {return !!value&&typeof value.key==='string'&&typeof value.sourceId==='string'&&typeof value.messageId==='string'&&typeof value.folderId==='string'&&(value.sourceKind==='seek'||value.sourceKind==='external')}
async function readHeaders(scopes:string[],query?:string,limit=50000):Promise<UnifiedMail[]> {
  const next=cache,tokens=scopes.map(cacheGeneration)
  if(!next)return []
  await Promise.all(scopes.map(readyFor))
  if(!scopes.every((scope,index)=>usable(next,scope,tokens[index])))return []
  try{const rows=query===undefined?await next.list<UnifiedMail>(scopes,'header',limit):await next.search<UnifiedMail>(scopes,query);return scopes.every((scope,index)=>usable(next,scope,tokens[index]))?rows.filter(isUnifiedHeader):[]}catch(error){report(error);return []}
}
export function cachedUnifiedHeaders(scopes:string[],limit=50000):Promise<UnifiedMail[]> { return readHeaders(scopes,undefined,limit) }
export async function cachedUnifiedHeader(scope:string,id:string):Promise<UnifiedMail|undefined>{const value=await cachedValue<UnifiedMail>(scope,id,'header');return isUnifiedHeader(value)?value:undefined}
/** Read only small encrypted locators, never subject/sender/body payloads. */
export async function cachedExternalHeaderIds(scope:string,folder:string):Promise<string[]>{
  const next=cache,token=cacheGeneration(scope);if(!next||!scope)return []
  await readyFor(scope);if(!usable(next,scope,token))return []
  try{const ids=await next.listIds(scope,'header');return usable(next,scope,token)?ids.flatMap(id=>{const parts=messageParts(id,'header');return parts?.[0]===folder?[parts[1]]:[]}):[]}catch(error){report(error);return []}
}
export async function cacheHeaders(scope:string,entries:Array<{id:string;header:UnifiedMail}>,token=cacheGeneration(scope)):Promise<boolean>{
  const next=cache;if(!next||!scope)return false
  await readyFor(scope);if(!usable(next,scope,token))return false
  try{for(let index=0;index<entries.length;index+=200){if(!usable(next,scope,token))return false;await next.putMany(scope,entries.slice(index,index+200).map(entry=>({id:entry.id,kind:'header' as const,value:entry.header,meta:entry.header})),()=>usable(next,scope,token))}return usable(next,scope,token)}catch(error){report(error);return false}
}
export function searchCachedUnifiedHeaders(scopes:string[],query:string):Promise<UnifiedMail[]> { return readHeaders(scopes,query) }
export function cacheHeader(scope:string,id:string,item:UnifiedMail, token=cacheGeneration(scope)){return cacheValue(scope,id,'header',item,item,token)}
export function cacheSeekBody(scope:string,mail:Mail,token=cacheGeneration(scope)){return cacheValue(scope,String(mail.id),'body',mail,{receivedAt:mail.receivedAt||mail.createdAt,isRead:mail.isRead,isFlagged:mail.isFlagged},token)}
export function cacheExternalBody(scope:string,mail:ExternalMessage,token=cacheGeneration(scope),isCurrent?:()=>boolean){
 if(!mail.accountId||!scope.startsWith(`external:${mail.accountId}:`))return Promise.resolve(false)
 const value:ExternalMessage={...mail,attachments:mail.attachments?.map(({content,...metadata})=>metadata)}
 return cacheValue(scope,externalCacheId(mail.folderId,mail.id),'body',value,mail,token,isCurrent)
}
