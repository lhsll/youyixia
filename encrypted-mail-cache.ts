/** Native SQLite persistence. Mail content and raw IDs are AES-256-GCM encrypted.
 * Indexed timestamps/flags are non-content eviction metadata, not plaintext mail.
 * The FTS5 database is IN MEMORY ONLY: no plaintext search terms are persisted.
 * Imports have no storage side effects. Call initialize() explicitly.
 */
export type CacheKind = 'header' | 'body' | 'attachment' | 'checkpoint' | 'render'
export interface CachePolicy { maxBytes: number; bodyDays: number }
export interface CacheMeta { receivedAt?: string; isRead?: boolean; isFlagged?: boolean }
interface Envelope<T> { v: 1; scope: string; id: string; value: T; meta: CacheMeta }
interface Row { scope: string; id: string; kind: CacheKind; payload: string; bytes: number; accessed: number; identity?: string | null; received: number; read: number; flagged: number }
export interface CacheEntry<T = unknown> { id: string; kind: CacheKind; value: T; meta?: CacheMeta }
const ROW_KEY = (row: {scope:string;id:string;kind:CacheKind}) => JSON.stringify([row.scope,row.id,row.kind])
const yieldToReader = () => new Promise<void>(resolve => setTimeout(resolve,0))
export class MailCacheError extends Error { constructor(public code: 'capacity' | 'crypto' | 'storage' | 'invalid', message: string) { super(message); this.name = 'MailCacheError' } }
function data(text: string): Data { const d = Data.fromRawString(text); if (!d) throw new MailCacheError('crypto', '缓存编码失败。'); return d }
function text(value: unknown): string { return typeof value === 'string' ? value : '' }
function searchable(value: any): string {
  if (!value || typeof value !== 'object') return ''
  return ['subject','fromAddress','fromName','toAddress','snippet','bodyText','bodyHtml'].map(k => text(value[k])).join(' ').replace(/<[^>]*>/g, ' ').slice(0, 4 * 1024 * 1024)
}
/** Unicode61 plus CJK unigrams/bigrams; literal query terms never become FTS operators. */
export function mailSearchTokens(value: string): string[] {
  const normalized = value.toLowerCase().normalize('NFKC')
  const words = normalized.match(/[a-z0-9_@.\-]+|[\u3400-\u9fff]/g) || []
  const result: string[] = []
  for (let i = 0; i < words.length; i++) {
    const word = words[i]; result.push(word)
    if (/^[\u3400-\u9fff]$/.test(word) && /^[\u3400-\u9fff]$/.test(words[i + 1] || '')) result.push(word + words[i + 1])
  }
  return result
}
export class EncryptedMailCache {
  private tail: Promise<unknown> = Promise.resolve()
  private initialized = false
  private setupFlight?: Promise<void>
  private indexReady = false
  private indexVersion = 0
  private searchTail: Promise<unknown> = Promise.resolve()
  private usedBytes?: number
  private touches = new Map<string,{row:Pick<Row,'scope'|'id'|'kind'>;at:number}>()
  private touchTimer?: ReturnType<typeof setTimeout>
  private accessFlushQueued = false
  constructor(private db: SQLite.Database, private searchDb: SQLite.Database, private key: Data, private policy: CachePolicy, private now = () => Date.now()) {
    if (key.size !== 32) throw new MailCacheError('crypto', '本地缓存密钥长度无效。')
  }
  private serial<T>(task: () => Promise<T>): Promise<T> { const job = this.tail.then(task, task); this.tail = job.catch(() => {}); return job }
  private hash(value: string): string { return Crypto.hmacSHA256(data(value), this.key).toHexString() }
  private ids(scope: string, id: string) { return { scope: this.hash('scope:' + scope), id: this.hash('id:' + JSON.stringify([scope, id])) } }
  private aad(scopeHash: string, idHash: string, kind: string): Data { return data(JSON.stringify(['seek-cache-v1', scopeHash, idHash, kind])) }
  private encrypt<T>(scope: string, id: string, kind: CacheKind, value: T, meta: CacheMeta): string {
    const ids = this.ids(scope, id)
    const encrypted = Crypto.encryptAESGCM(data(JSON.stringify({ v: 1, scope, id, value, meta: {receivedAt:meta.receivedAt,isRead:meta.isRead,isFlagged:meta.isFlagged} })), this.key, { aad: this.aad(ids.scope, ids.id, kind) })
    if (!encrypted) throw new MailCacheError('crypto', '缓存加密未完成，未写入明文。')
    return encrypted.toBase64String()
  }
  private decrypt<T>(row: Row): Envelope<T> {
    try {
      const bytes = Data.fromBase64String(row.payload)
      if (!bytes) throw new Error()
      const opened = Crypto.decryptAESGCM(bytes, this.key, this.aad(row.scope, row.id, row.kind))
      const parsed = JSON.parse(opened?.toRawString() || '') as Envelope<T>
      const ids = this.ids(parsed.scope, parsed.id)
      if (parsed.v !== 1 || ids.scope !== row.scope || ids.id !== row.id || !parsed.meta || typeof parsed.meta !== 'object') throw new Error()
      return parsed
    } catch { throw new MailCacheError('crypto', '本地缓存无法通过完整性验证。请清除缓存后重试；不会显示未经核验的数据。') }
  }
  async initialize(): Promise<void> { await this.setup() }
  private async setup(): Promise<void> {
    if (this.initialized) return
    if (this.setupFlight) return this.setupFlight
    const flight = this.configure()
    this.setupFlight = flight
    try { await flight; this.initialized = true } finally { if(this.setupFlight===flight)this.setupFlight=undefined }
  }
  private async configure() {
    // Message content/raw IDs stay encrypted, including WAL; timestamps and
    // read/star booleans are intentionally indexed metadata, not ciphertext.
    // WAL is selected on pool open. The transaction wrapper cannot set
    // synchronous here; native NORMAL is verified by the synthetic WAL test.
    await this.db.execute('PRAGMA temp_store=MEMORY; PRAGMA secure_delete=ON; PRAGMA wal_autocheckpoint=256; PRAGMA journal_size_limit=1048576;')
    // FULL -> INCREMENTAL needs no VACUUM; leave existing NONE databases alone.
    if((await this.db.fetchOne<{auto_vacuum:number}>('PRAGMA auto_vacuum')).auto_vacuum===1)await this.db.execute('PRAGMA auto_vacuum=INCREMENTAL')
    // Honor an enlarged user budget before schema/identity migration needs pages.
    await this.applyPageLimit()
    await this.db.execute('CREATE TABLE IF NOT EXISTS mail_cache (scope TEXT NOT NULL,id TEXT NOT NULL,kind TEXT NOT NULL,payload TEXT NOT NULL,bytes INTEGER NOT NULL,accessed REAL NOT NULL,identity TEXT,received REAL NOT NULL DEFAULT 0,is_read INTEGER NOT NULL DEFAULT 0,is_flagged INTEGER NOT NULL DEFAULT 0,meta_ready INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(scope,id,kind));')
    const columns = new Set((await this.db.fetchAll<{name:string}>('PRAGMA table_info(mail_cache)')).map(column=>column.name))
    for(const [name,type] of [['identity','TEXT'],['received','REAL NOT NULL DEFAULT 0'],['is_read','INTEGER NOT NULL DEFAULT 0'],['is_flagged','INTEGER NOT NULL DEFAULT 0'],['meta_ready','INTEGER NOT NULL DEFAULT 0']]) if(!columns.has(name))await this.db.execute(`ALTER TABLE mail_cache ADD COLUMN ${name} ${type}`)
    // Eviction already merges pending in-memory touches; the old accessed index
    // added write amplification without serving a query. Replace it with a tiny
    // partial migration index so upgraded caches do not scan payloads on launch.
    await this.db.execute('DROP INDEX IF EXISTS mail_cache_lru; CREATE INDEX IF NOT EXISTS mail_cache_pending_meta ON mail_cache(meta_ready) WHERE meta_ready=0; CREATE INDEX IF NOT EXISTS mail_cache_latest ON mail_cache(kind,received DESC,scope,id); CREATE INDEX IF NOT EXISTS mail_cache_scope_latest ON mail_cache(scope,kind,received DESC,id);')
    // One-time legacy upgrade in bounded batches; ordinary reads never scan payloads.
    while(true){
      const rows=await this.db.fetchAll<Row>('SELECT * FROM mail_cache WHERE meta_ready=0 LIMIT 100')
      if(!rows.length)break
      const steps:SQLite.TransactionStep[]=[]
      for(const row of rows){const opened=this.decrypt<any>(row),meta=this.metadata(row.kind,opened.value,opened.meta),identity=this.sealIdentity(opened.id,row)
        steps.push({sql:'UPDATE mail_cache SET identity=?,received=?,is_read=?,is_flagged=?,meta_ready=1,bytes=? WHERE scope=? AND id=? AND kind=?',args:[identity,meta.received,meta.read,meta.flagged,row.bytes+identity.length,row.scope,row.id,row.kind]})}
      await this.db.transaction(steps);await yieldToReader()
    }
    // Fails explicitly if this native SQLite build lacks FTS5; never substitutes plaintext disk indexing.
    await this.searchDb.execute('PRAGMA temp_store=MEMORY; CREATE VIRTUAL TABLE IF NOT EXISTS mail_fts USING fts5(scope UNINDEXED,id UNINDEXED,content);')
    this.usedBytes=(await this.db.fetchOne<{used:number}>('SELECT COALESCE(SUM(bytes),0) AS used FROM mail_cache')).used
    await this.applyPageLimit()
  }
  private metadata(kind:CacheKind,value:any,meta:CacheMeta={}) {
    const source=kind==='header'?{...meta,...value}:meta,time=Date.parse(source.receivedAt||'')
    return {received:Number.isFinite(time)?time:0,read:source.isRead===true?1:0,flagged:source.isFlagged===true?1:0}
  }
  private sealIdentity(id:string,row:{scope:string;id:string;kind:CacheKind}):string {
    const encrypted=Crypto.encryptAESGCM(data(JSON.stringify(id)),this.key,{aad:this.aad(row.scope,row.id,row.kind+'-identity')})
    if(!encrypted)throw new MailCacheError('crypto','缓存标识加密失败。')
    return encrypted.toBase64String()
  }
  private openIdentity(row:Row,scope:string):string {
    if(!row.identity)return this.decrypt(row).id // Compatibility only for interrupted/legacy upgrades.
    try{const bytes=Data.fromBase64String(row.identity);if(!bytes)throw new Error();const opened=Crypto.decryptAESGCM(bytes,this.key,this.aad(row.scope,row.id,row.kind+'-identity'));const id=JSON.parse(opened?.toRawString()||'');if(typeof id!=='string'||this.ids(scope,id).id!==row.id)throw new Error();return id}catch{throw new MailCacheError('crypto','本地缓存标识完整性验证失败。')}
  }
  private async identityFor(row:Row,scope:string):Promise<string|undefined>{
    // Legacy/interrupted/downgraded writers may lack a locator. Load only that
    // exact payload before using the authenticated fallback, never the account.
    const full=row.identity?row:await this.loadRow(row)
    return full?this.openIdentity(full,scope):undefined
  }
  private invalidateIndex(){this.indexReady=false;this.indexVersion++}
  private async applyPageLimit() {
    if (!Number.isSafeInteger(this.policy.maxBytes) || this.policy.maxBytes < 65536 || !Number.isSafeInteger(this.policy.bodyDays) || this.policy.bodyDays < 1 || this.policy.bodyDays > 3650) throw new MailCacheError('invalid', '本地缓存容量或保留天数无效。')
    const page = await this.db.fetchOne<{page_size: number}>('PRAGMA page_size')
    await this.db.execute(`PRAGMA max_page_count=${Math.floor(this.policy.maxBytes / page.page_size)}`)
  }
  private async rows(scope?: string, kind?: CacheKind, metadataOnly = false): Promise<Row[]> {
    const clauses: string[] = []; const args: SQLite.DatabaseValue[] = []
    if (scope !== undefined) { clauses.push('scope=?'); args.push(this.hash('scope:' + scope)) }
    if (kind) { clauses.push('kind=?'); args.push(kind) }
    return this.db.fetchAll<Row>((metadataOnly ? "SELECT scope,id,kind,'' AS payload,bytes,accessed,identity,received,is_read AS read,is_flagged AS flagged FROM mail_cache" : 'SELECT * FROM mail_cache') + (clauses.length ? ' WHERE ' + clauses.join(' AND ') : ''), args)
  }
  private async one(scope: string, id: string, kind: CacheKind): Promise<Row | undefined> {
    const h = this.ids(scope, id)
    return (await this.db.fetchAll<Row>('SELECT *,is_read AS read,is_flagged AS flagged FROM mail_cache WHERE scope=? AND id=? AND kind=?', [h.scope, h.id, kind]))[0]
  }
  private async loadRow(row:Row):Promise<Row|undefined>{return row.payload?row:(await this.db.fetchAll<Row>('SELECT * FROM mail_cache WHERE scope=? AND id=? AND kind=?',[row.scope,row.id,row.kind]))[0]}
  private retain(meta: CacheMeta) { const time = Date.parse(meta.receivedAt || ''); return meta.isRead === true || meta.isFlagged === true || (Number.isFinite(time) && time >= this.now() - this.policy.bodyDays * 86400000) }
  private retainRow(row:{received:number;read:number;flagged:number}) { return row.read===1||row.flagged===1||(row.received>0&&row.received>=this.now()-this.policy.bodyDays*86400000) }
  private async used(){if(this.usedBytes===undefined)this.usedBytes=(await this.db.fetchOne<{used:number}>('SELECT COALESCE(SUM(bytes),0) AS used FROM mail_cache')).used;return this.usedBytes}
  private async victims(required=0,replacing:Row[]=[],expireBodies=false):Promise<Row[]> {
    const budget=this.policy.maxBytes-Math.min(65536,Math.floor(this.policy.maxBytes/4)),replace=new Set(replacing.map(ROW_KEY))
    let used=(await this.used())-replacing.reduce((n,row)=>n+row.bytes,0)
    if(!expireBodies&&used+required<=budget)return []
    // Joining indexed metadata avoids decrypting headers/bodies under pressure.
    const all=await this.db.fetchAll<Row>("SELECT c.scope,c.id,c.kind,'' AS payload,c.bytes,c.accessed,COALESCE(h.received,c.received) AS received,COALESCE(h.is_read,c.is_read) AS read,COALESCE(h.is_flagged,c.is_flagged) AS flagged FROM mail_cache c LEFT JOIN mail_cache h ON h.scope=c.scope AND h.id=c.id AND h.kind='header'")
    const eligible=(row:Row)=>!replace.has(ROW_KEY(row))&&(row.kind==='render'||row.kind==='attachment'||row.kind==='body')
    const fixed=all.filter(row=>!replace.has(ROW_KEY(row))&&!eligible(row)).reduce((n,row)=>n+row.bytes,0)
    const capacity=()=>new MailCacheError('capacity','邮件头已接近本地容量上限。旧邮件头不会自动删除；请增大容量或手动清除缓存。')
    if(fixed+required>budget)throw capacity()
    const selected=all.filter(row=>eligible(row)&&(row.kind==='body'||row.kind==='render')&&!this.retainRow(row)),removed=new Set(selected.map(ROW_KEY))
    used-=selected.reduce((n,row)=>n+row.bytes,0)
    const rank=(kind:CacheKind)=>kind==='render'?0:kind==='attachment'?1:2
    const at=(row:Row)=>this.touches.get(ROW_KEY(row))?.at??row.accessed
    const candidates=all.filter(row=>eligible(row)&&!removed.has(ROW_KEY(row))).sort((a,b)=>rank(a.kind)-rank(b.kind)||at(a)-at(b))
    for(const row of candidates){if(used+required<=budget)break;selected.push(row);used-=row.bytes}
    if(used+required>budget)throw capacity()
    return selected
  }
  private async commit(steps:SQLite.TransactionStep[],delta:number,removed:Row[]=[],indexChanged=true) {
    if(!steps.length)return
    try{await this.db.transaction(steps);if(this.usedBytes!==undefined)this.usedBytes+=delta;for(const row of removed)this.touches.delete(ROW_KEY(row));if(indexChanged)this.invalidateIndex()}
    catch(error){this.usedBytes=undefined;this.invalidateIndex();throw error}
  }
  private deletion(row:Row):SQLite.TransactionStep{return {sql:'DELETE FROM mail_cache WHERE scope=? AND id=? AND kind=?',args:[row.scope,row.id,row.kind]}}
  private async pruneInternal(required=0,replacing?:Row,expireBodies=false){const removed=await this.victims(required,replacing?[replacing]:[],expireBodies);await this.commit(removed.map(row=>this.deletion(row)),-removed.reduce((n,row)=>n+row.bytes,0),removed)}
  async put<T>(scope:string,id:string,kind:CacheKind,value:T,meta:CacheMeta={},isCurrent=()=>true):Promise<void>{return this.putMany(scope,[{id,kind,value,meta}],isCurrent)}
  /** One bounded transaction per provider page; old sizes are fetched in one query. */
  async putMany(scope:string,entries:CacheEntry[],isCurrent=()=>true):Promise<void> {
    return this.serial(async()=>{
      if(!isCurrent())return;await this.setup();if(!isCurrent())return
      if(!scope||scope.length>32768||entries.length>400)throw new MailCacheError('invalid','缓存批次或标识无效。')
      const unique=new Map<string,CacheEntry>()
      for(const entry of entries){if(!entry.id||entry.id.length>32768||!['header','body','attachment','checkpoint','render'].includes(entry.kind))throw new MailCacheError('invalid','缓存标识无效。');unique.set(JSON.stringify([entry.id,entry.kind]),entry)}
      if(!unique.size)return
      const prepared:Array<{row:Row;keep:boolean}>=[]
      for(const entry of unique.values()){
        const h=this.ids(scope,entry.id),meta=entry.meta||{},indexed=this.metadata(entry.kind,entry.value,meta),keep=!['body','render'].includes(entry.kind)||this.retain(meta)
        const row:Row={...h,kind:entry.kind,payload:'',identity:'',bytes:0,accessed:this.now(),...indexed}
        if(keep){row.payload=this.encrypt(scope,entry.id,entry.kind,entry.value,meta);row.identity=this.sealIdentity(entry.id,row);row.bytes=row.payload.length+row.identity.length+256}
        prepared.push({row,keep});if(prepared.length%50===0){await yieldToReader();if(!isCurrent())return}
      }
      const args:SQLite.DatabaseValue[]=[this.hash('scope:'+scope)]
      for(const {row} of prepared)args.push(row.id,row.kind)
      const old=await this.db.fetchAll<Row>(`SELECT scope,id,kind,bytes,accessed FROM mail_cache WHERE scope=? AND (id,kind) IN (${prepared.map(()=>'(?,?)').join(',')})`,args)
      const required=prepared.reduce((n,item)=>n+item.row.bytes,0),removed=await this.victims(required,old)
      if(!isCurrent())return
      const steps=removed.map(row=>this.deletion(row))
      for(const {row,keep} of prepared)steps.push(keep?{sql:'INSERT OR REPLACE INTO mail_cache(scope,id,kind,payload,bytes,accessed,identity,received,is_read,is_flagged,meta_ready) VALUES(?,?,?,?,?,?,?,?,?,?,1)',args:[row.scope,row.id,row.kind,row.payload,row.bytes,row.accessed,row.identity||'',row.received,row.read,row.flagged]}:this.deletion(row))
      try{await this.commit(steps,required-old.reduce((n,row)=>n+row.bytes,0)-removed.reduce((n,row)=>n+row.bytes,0),[...removed,...old],prepared.some(item=>item.row.kind==='header'||item.row.kind==='body')||removed.some(row=>row.kind==='header'||row.kind==='body'))}
      catch{throw new MailCacheError('capacity','本地缓存写入失败或已达容量上限。邮件仍保留在服务器。')}
    })
  }
  private touch(row:Row){
    // Retain only hashes/timestamps, never a second copy of a large ciphertext.
    const key=ROW_KEY(row);this.touches.delete(key)
    this.touches.set(key,{row:{scope:row.scope,id:row.id,kind:row.kind},at:this.now()})
    if(this.touches.size>2048)this.touches.delete(this.touches.keys().next().value!)
    if(this.touches.size>=1024){this.queueAccessFlush();return}
    if(this.touchTimer===undefined)this.touchTimer=setTimeout(()=>{this.touchTimer=undefined;this.queueAccessFlush()},5000)
  }
  private queueAccessFlush(){
    if(this.accessFlushQueued)return
    this.accessFlushQueued=true
    void this.flushAccesses().catch(()=>{}).finally(()=>{
      this.accessFlushQueued=false
      if(this.touches.size&&this.touchTimer===undefined)this.touchTimer=setTimeout(()=>{this.touchTimer=undefined;this.queueAccessFlush()},5000)
    })
  }
  /** Loss of unflushed LRU hints on exit affects eviction order only, never mail. */
  async flushAccesses():Promise<void>{return this.serial(async()=>{
    if(this.touchTimer!==undefined){clearTimeout(this.touchTimer);this.touchTimer=undefined}
    const pending=[...this.touches.entries()];if(!pending.length)return
    await this.setup()
    await this.db.transaction(pending.map(([,entry])=>({sql:'UPDATE mail_cache SET accessed=? WHERE scope=? AND id=? AND kind=?',args:[entry.at,entry.row.scope,entry.row.id,entry.row.kind]})))
    for(const [key,entry]of pending)if(this.touches.get(key)===entry)this.touches.delete(key)
  })}
  async get<T>(scope:string,id:string,kind:CacheKind):Promise<T|undefined>{
    // Read independently of the writer/search queues. WAL handles native isolation.
    await this.setup();const row=await this.one(scope,id,kind);if(!row)return undefined
    const opened=this.decrypt<T>(row)
    if(kind==='body'||kind==='render'){
      const h=this.ids(scope,id),header=(await this.db.fetchAll<{received:number;read:number;flagged:number}>('SELECT received,is_read AS read,is_flagged AS flagged FROM mail_cache WHERE scope=? AND id=? AND kind=?',[h.scope,h.id,'header']))[0]
      if(header?!this.retainRow(header):!this.retain(opened.meta))return undefined
    }
    this.touch(row)
    // Decryption/JSON.parse already produced an unshared object for this read.
    return opened.value
  }
  async list<T>(scopes:string[],kind:CacheKind,limit=50000):Promise<T[]>{
    await this.setup();const hashes=[...new Set(scopes.map(scope=>this.hash('scope:'+scope)))],bound=Math.max(0,Math.min(50000,Math.floor(limit)))
    if(!hashes.length||!bound||!Number.isFinite(bound))return []
    const rows=await this.db.fetchAll<Row>(`SELECT * FROM mail_cache WHERE kind=? AND scope IN (${hashes.map(()=>'?').join(',')}) ORDER BY received DESC,scope,id LIMIT ?`,[kind,...hashes,bound]),result:T[]=[]
    for(const row of rows){result.push(this.decrypt<T>(row).value);if(result.length%50===0)await yieldToReader()}
    return result
  }
  /** IDs have their own small authenticated envelope; header payloads stay sealed. */
  async listIds(scope:string,kind:CacheKind):Promise<string[]>{
    await this.setup();const rows=await this.rows(scope,kind,true),result:string[]=[]
    let count=0
    for(const row of rows){const id=await this.identityFor(row,scope);if(id!==undefined)result.push(id);if(++count%100===0)await yieldToReader()}
    return result
  }
  async remove(scope:string,id:string,kind?:CacheKind):Promise<void>{return this.serial(async()=>{await this.setup();const h=this.ids(scope,id),rows=await this.db.fetchAll<Row>('SELECT scope,id,kind,bytes FROM mail_cache WHERE scope=? AND id=?'+(kind?' AND kind=?':''),kind?[h.scope,h.id,kind]:[h.scope,h.id]);await this.commit(rows.map(row=>this.deletion(row)),-rows.reduce((n,row)=>n+row.bytes,0),rows)})}
  /** Atomic deletion of an external message/folder and its separately keyed attachments. */
  async deleteMatching(scope: string, matches: (id: string, kind: CacheKind) => boolean, directIds?: string[]): Promise<void> {
    return this.serial(async () => {
      await this.setup()
      const removed:Row[]=[];let count=0
      const direct=directIds?new Set(directIds.map(id=>this.ids(scope,id).id)):undefined
      let candidates:Row[]
      if(direct){
        // Tombstones/Graph upserts already identify header/body/render rows. Only
        // separately keyed attachments need their small locators inspected.
        candidates=await this.rows(scope,'attachment',true)
        const hashes=[...direct],scopeHash=this.hash('scope:'+scope)
        for(let offset=0;offset<hashes.length;offset+=400){const chunk=hashes.slice(offset,offset+400);candidates.push(...await this.db.fetchAll<Row>(`SELECT scope,id,kind,'' AS payload,bytes,accessed,identity,received,is_read AS read,is_flagged AS flagged FROM mail_cache WHERE scope=? AND kind IN ('header','body','render') AND id IN (${chunk.map(()=>'?').join(',')})`,[scopeHash,...chunk]))}
      }else candidates=await this.rows(scope,undefined,true)
      for(const row of candidates){
        if(direct?.has(row.id)&&row.kind!=='attachment')removed.push(row)
        else{const id=await this.identityFor(row,scope);if(id!==undefined&&matches(id,row.kind))removed.push(row)}
        if(++count%100===0)await yieldToReader()
      }
      await this.commit(removed.map(row=>this.deletion(row)),-removed.reduce((n,row)=>n+row.bytes,0),removed)
    })
  }
  async clearScope(scope:string):Promise<void>{return this.serial(async()=>{await this.setup();const hash=this.hash('scope:'+scope),total=await this.db.fetchOne<{used:number}>('SELECT COALESCE(SUM(bytes),0) AS used FROM mail_cache WHERE scope=?',[hash]);await this.commit([{sql:'DELETE FROM mail_cache WHERE scope=?',args:[hash]}],-total.used);for(const [key,entry]of this.touches)if(entry.row.scope===hash)this.touches.delete(key)})}
  async clearAll():Promise<void>{return this.serial(async()=>{await this.setup();await this.db.execute('DELETE FROM mail_cache');this.usedBytes=0;this.touches.clear();if(this.touchTimer!==undefined){clearTimeout(this.touchTimer);this.touchTimer=undefined}this.invalidateIndex();const clear=this.searchTail.then(()=>this.searchDb.execute('DELETE FROM mail_fts'),()=>this.searchDb.execute('DELETE FROM mail_fts'));this.searchTail=clear.catch(()=>{});await clear})}
  private async buildIndex() {
    if (this.indexReady) return
    const version=this.indexVersion
    await this.searchDb.execute('DELETE FROM mail_fts')
    const rows = await this.rows(undefined,'header',true)
    const steps: SQLite.TransactionStep[] = []; let indexedTextBytes=0
    for (const row of rows) {
      const loaded=await this.loadRow(row);if(!loaded)continue
      const opened = this.decrypt<any>(loaded)
      const bodyRows=await this.db.fetchAll<Row>('SELECT * FROM mail_cache WHERE scope=? AND id=? AND kind=?',[row.scope,row.id,'body'])
      const body=bodyRows[0]?this.decrypt<any>(bodyRows[0]):undefined
      const bodyText=body&&this.retain({...body.meta,...opened.value})?searchable(body.value):''
      const content = searchable(opened.value) + ' ' + bodyText
      const indexed=content + ' ' + mailSearchTokens(content).join(' ')
      indexedTextBytes+=indexed.length*2
      if(indexedTextBytes>32*1024*1024){await this.searchDb.execute('DELETE FROM mail_fts');throw new MailCacheError('capacity','本地全文索引超过 32 MiB 文本预算，已停止构建以保护内存。请缩短正文保留期或使用服务端完整搜索。')}
      steps.push({ sql: 'INSERT INTO mail_fts(scope,id,content) VALUES(?,?,?)', args: [row.scope,row.id,indexed] })
      if (steps.length >= 100) { await this.searchDb.transaction(steps.splice(0)); }
    }
    if (steps.length) await this.searchDb.transaction(steps)
    this.indexReady = this.indexVersion===version
  }
  async search<T>(scopes: string[], query: string, limit = 200): Promise<T[]> {
    const task=async () => { await this.setup(); const tokens = [...new Set(mailSearchTokens(query.trim().slice(0,200)))].slice(0,40); if (!tokens.length || !scopes.length) return []
      const version=this.indexVersion
      await this.buildIndex()
      if(version!==this.indexVersion)return []
      const match = tokens.map(token => '"' + token.replace(/"/g,'""') + '"').join(' AND ')
      const hashes = [...new Set(scopes.map(s => this.hash('scope:' + s)))]
      const matches = await this.searchDb.fetchAll<{scope:string;id:string}>(`SELECT scope,id FROM mail_fts WHERE mail_fts MATCH ? AND scope IN (${hashes.map(() => '?').join(',')}) LIMIT ?`, [match,...hashes,Math.min(500,Math.max(1,limit))])
      const output: T[] = []
      for (const item of matches) { const row = (await this.db.fetchAll<Row>('SELECT * FROM mail_cache WHERE scope=? AND id=? AND kind=?',[item.scope,item.id,'header']))[0]; if (row) output.push(this.decrypt<T>(row).value) }
      return version===this.indexVersion?output:[]
    }
    const job=this.searchTail.then(task,task);this.searchTail=job.catch(()=>{});return job
  }
  async setPolicy(policy: CachePolicy): Promise<void> { return this.serial(async () => { await this.setup(); const old = this.policy; this.policy = policy; try { await this.pruneInternal(0,undefined,true); await this.applyPageLimit(); const pages = await this.db.fetchOne<{page_count:number}>('PRAGMA page_count'); const size = await this.db.fetchOne<{page_size:number}>('PRAGMA page_size'); if (pages.page_count * size.page_size > policy.maxBytes) throw new MailCacheError('capacity', '现有数据库分配空间大于新上限，请保留原容量或先清理缓存。') } catch (error) { this.policy = old; await this.applyPageLimit(); throw error } }) }
  async prune(): Promise<void> { return this.serial(async () => { await this.setup(); await this.pruneInternal(0,undefined,true) }) }
  async stats(): Promise<{ headers:number; bodies:number; attachments:number; payloadBytes:number; allocatedBytes:number; maxBytes:number }> {
    await this.setup();const totals=await this.db.fetchOne<{headers:number;bodies:number;attachments:number;used:number}>("SELECT COALESCE(SUM(kind='header'),0) AS headers,COALESCE(SUM(kind='body'),0) AS bodies,COALESCE(SUM(kind='attachment'),0) AS attachments,COALESCE(SUM(bytes),0) AS used FROM mail_cache"),count=await this.db.fetchOne<{page_count:number}>('PRAGMA page_count'),size=await this.db.fetchOne<{page_size:number}>('PRAGMA page_size');return {...totals,payloadBytes:totals.used,allocatedBytes:count.page_count*size.page_size,maxBytes:this.policy.maxBytes}
  }
}
