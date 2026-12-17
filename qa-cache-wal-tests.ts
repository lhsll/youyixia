// Synthetic temporary disk only; never opens a user's cache or credentials.
import { Script } from 'scripting'
import { EncryptedMailCache } from './encrypted-mail-cache'
async function main(){
 const checks:string[]=[];const ok=(value:unknown,label:string)=>{if(!value)throw new Error(label);checks.push(label)}
 const root=FileManager.temporaryDirectory+'/seek-performance-wal-'+Crypto.generateSymmetricKey(128).toHexString();await FileManager.createDirectory(root,true)
 const path=root+'/synthetic.sqlite',key=Crypto.generateSymmetricKey(256)
 try{
  const db=SQLite.open(path,{foreignKeysEnabled:true,readonly:false,journalMode:'wal',maximumReaderCount:2,busyMode:3,label:'synthetic-performance-only'}),cache=new EncryptedMailCache(db,SQLite.openInMemory('performance-fts-'+Date.now()),key,{maxBytes:1024*1024,bodyDays:30})
  await cache.initialize()
  ok((await db.fetchOne<any>('PRAGMA journal_mode')).journal_mode==='wal','disk pool uses WAL')
  ok((await db.fetchOne<any>('PRAGMA synchronous')).synchronous===1,'native disk connection uses synchronous NORMAL')
  ok((await db.fetchOne<any>('PRAGMA auto_vacuum')).auto_vacuum!==1,'new disk cache does not use FULL auto vacuum')
  await cache.putMany('SYNTHETIC_SCOPE_146',[{id:'SYNTHETIC_MESSAGE_426',kind:'header',value:{subject:'SYNTHETIC_SUBJECT_987',fromAddress:'synthetic-secret@example.invalid',receivedAt:'2026-12-06T00:00:00Z',isRead:true}},{id:'SYNTHETIC_MESSAGE_426',kind:'body',value:{bodyText:'SYNTHETIC_BODY_358'},meta:{isRead:true}}])
  const row=await db.fetchOne<any>("SELECT * FROM mail_cache WHERE kind='header'")
  ok(row.received===Date.parse('2026-12-06T00:00:00Z')&&row.is_read===1&&row.is_flagged===0,'indexed timestamp and flags are populated')
  ok(!!row.identity&&!row.identity.includes('SYNTHETIC_MESSAGE'),'identity locator is separately encrypted')
  for(const suffix of ['','-wal','-shm'])if(FileManager.existsSync(path+suffix)){
   const raw=new TextDecoder().decode(await FileManager.readAsBytes(path+suffix))
   ok(!raw.includes('SYNTHETIC_')&&!raw.includes('synthetic-secret@example.invalid'),'no synthetic content/raw IDs in database'+(suffix||' main'))
  }
  const reopened=new EncryptedMailCache(SQLite.open(path,{foreignKeysEnabled:true,readonly:false,journalMode:'wal',maximumReaderCount:2,busyMode:3,label:'synthetic-performance-reopen'}),SQLite.openInMemory('performance-reopen-'+Date.now()),key,{maxBytes:1024*1024,bodyDays:30})
  await reopened.initialize();ok((await reopened.get<any>('SYNTHETIC_SCOPE_146','SYNTHETIC_MESSAGE_426','body'))?.bodyText==='SYNTHETIC_BODY_358','second WAL cache instance reads authenticated body')
  await reopened.flushAccesses();await reopened.clearAll();ok((await reopened.stats()).payloadBytes===0,'WAL cache clears and resets accounting')
 }finally{await FileManager.remove(root)}
 ok(!FileManager.existsSync(root),'synthetic disk and WAL files removed')
 Script.exit({passed:checks.length,checks,liveNetworkRequests:0,realKeychainReads:0,realStorageWrites:0,productionDatabaseAccesses:0,crossProcessRestartTested:false})
}
main().catch(error=>Script.exit({failed:true,reason:String(error)}))
