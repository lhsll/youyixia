import { List,Section,Text,Button,Picker,Toggle,VStack,useState,useEffect } from 'scripting'
import { defaultMailCachePreferences,cacheCapacityChoices,cacheBodyDayChoices,MailCachePreferences } from './cache-preferences'
import { currentMailCachePreferences,updateMailCachePreferences,localMailCacheStats,clearLocalMailCache,mailCacheStatus } from './mail-cache-bridge'
import { spark } from './spark-theme'
export function LocalCacheSettings({preview=false}:{preview?:boolean}) {
 const [preferences,setPreferences]=useState<MailCachePreferences>(()=>preview?{...defaultMailCachePreferences}:currentMailCachePreferences())
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[stats,setStats]=useState<Awaited<ReturnType<typeof localMailCacheStats>>>()
 async function refresh(){if(!preview){setStats(await localMailCacheStats());const status=mailCacheStatus();if(status.error)setError(status.error)}}
 useEffect(()=>{void refresh()},[])
 async function change(patch:Partial<MailCachePreferences>){
  if(busy)return
  const next={...preferences,...patch}
  if(preferences.enabled&&!next.enabled&&!preview&&!await Dialog.confirm({title:'关闭并清除本地缓存？',message:'将删除本机缓存的邮件头、正文与附件，不影响服务器邮件或账户凭据。',confirmLabel:'关闭并清除',cancelLabel:'取消'}))return
  setBusy(true);setError('')
  try{if(!preview)await updateMailCachePreferences(next);setPreferences(next);await refresh()}catch(e){setError(e instanceof Error?e.message:'缓存设置未能保存。')}finally{setBusy(false)}
 }
 async function clear(){if(preview||busy)return;if(!await Dialog.confirm({title:'清除本地邮件缓存？',message:'仅删除此客户端的离线副本和增量检查点，不会删除服务器邮件或邮箱账户。下次同步将重建邮件头。',confirmLabel:'清除本地缓存',cancelLabel:'取消'}))return;setBusy(true);try{await clearLocalMailCache();await refresh();setError('')}catch{setError('本地缓存清理未能确认，请稍后重试。')}finally{setBusy(false)}}
 return <List navigationTitle="同步与本地缓存" navigationBarTitleDisplayMode="inline" listStyle="insetGroup" tint={spark.blue}>
  {error?<Section><Text font="caption" foregroundStyle={spark.priority}>{error}</Text></Section>:null}
  <Section footer={<Text font="caption">邮件记录使用 AES-256-GCM 加密，密钥仅存本机 Keychain。SQLite 磁盘库不存明文邮件；FTS5 全文索引仅在内存构建，不跨设备同步。</Text>}>
   <Toggle title="加密本地缓存" systemImage="lock.shield" value={preferences.enabled} onChanged={(enabled:boolean)=>{void change({enabled})}} disabled={busy}/>
   <Picker title="总容量上限" value={String(preferences.maxMiB)} onChanged={(value:string)=>{void change({maxMiB:Number(value)})}} disabled={busy||!preferences.enabled}>{cacheCapacityChoices.map(value=><Text key={value} tag={String(value)}>{value===1024?'1 GiB':`${value} MiB`}</Text>)}</Picker>
   <Picker title="最近正文保留" value={String(preferences.bodyDays)} onChanged={(value:string)=>{void change({bodyDays:Number(value)})}} disabled={busy||!preferences.enabled}>{cacheBodyDayChoices.map(value=><Text key={value} tag={String(value)}>{value} 天</Text>)}</Picker>
  </Section>
  <Section header={<Text>分层策略</Text>}>
   <Text font="subheadline">邮件头持续保留；正文按需读取，保留最近设定天数、星标及已读的邮件。这里的“已读”按你的要求保留，不会替你改为“未读”。</Text>
   <Text font="caption" foregroundStyle={spark.secondary}>附件只在主动读取时缓存，按最近使用时间淘汰。达到容量上限时，先清理附件，再清理正文（包括星标和已读副本）；不会自动删除旧邮件头。邮件头超限时会暂停新缓存并提示增容。</Text>
  </Section>
  <Section header={<Text>同步</Text>} footer={<Text font="caption">回填只在收件箱保持打开、未阅读或搜索时运行；不是 iOS 后台任务。推送、IMAP IDLE 常驻、Gmail API history 和完整 QRESYNC 尚未接入。</Text>}>
   <Toggle title="空闲时回填旧邮件头" systemImage="clock.arrow.circlepath" value={preferences.backfill} onChanged={(backfill:boolean)=>{void change({backfill})}} disabled={busy||!preferences.enabled}/>
   <Text font="caption" foregroundStyle={spark.secondary}>IMAP 优先最近 30 天，CONDSTORE 可用时读取变更；微软使用 Graph delta。每批 20 封，账户最多 2 个并发读任务、全局最多 4 个。后台回填分轮限速，仍可手动加载更多。</Text>
  </Section>
  <Section header={<Text>本机占用</Text>}>
   <Text font="subheadline">{preview?'离线界面预览':stats?`${stats.headers} 个邮件头 · ${stats.bodies} 份正文 · ${stats.attachments} 份附件`:'尚无可用缓存统计'}</Text>
   {stats?<Text font="caption" foregroundStyle={spark.secondary}>数据库已分配 {(stats.allocatedBytes/1024/1024).toFixed(1)} MiB / {preferences.maxMiB} MiB；加密记录 {(stats.payloadBytes/1024/1024).toFixed(1)} MiB。删除记录后，SQLite 可能保留可复用页，不能据文件大小判断邮件仍可读取。</Text>:null}
   <Button title={busy?'正在处理…':'清除本地缓存'} role="destructive" action={()=>{void clear()}} disabled={busy||preview}/>
  </Section>
 </List>
}
