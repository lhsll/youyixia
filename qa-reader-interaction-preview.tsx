// Fixed offline fixture: no renderContext, credentials, mailbox API, remote images, model or native store.
// Not preview mode solely so retryBody reaches this local retry callback; Device network metadata is read.
import { Navigation, NavigationStack, Button, Text, useState } from 'scripting'
import { SparkReader, ReaderSection } from './spark-reader'
const mail={subject:'阅读错误来源离线回归',fromName:'离线合成邮件',fromAddress:'fixture@example.test',toAddress:'reader@example.test',receivedAt:'2026-11-29T21:00:00+08:00',bodyHtml:'<p>这段正文始终可读。模拟操作失败不应变成正文失败，也不能触发写操作重放。</p>',bodyText:'这段正文始终可读。模拟操作失败不应变成正文失败，也不能触发写操作重放。',isRead:false,isFlagged:false}
export default function ReaderInteractionPreview({appearance='light',large=false}:{appearance?:'light'|'dark';large?:boolean}) {
  const dismiss=Navigation.useDismiss(),[rich,setRich]=useState(true)
  const [bodyError,setBodyError]=useState(''),[operationError,setOperationError]=useState(''),[uncertain,setUncertain]=useState(false)
  const [reads,setReads]=useState(0),[writes,setWrites]=useState(0)
  function localOperationFailure(){setWrites(n=>n+1);setOperationError('SYNTHETIC_ACTION_ERROR');setUncertain(true)}
  return <NavigationStack preferredColorScheme={appearance} dynamicTypeSize={large?'xxxLarge':'large'}><SparkReader mail={mail} plainText={mail.bodyText} showRich={rich} setShowRich={setRich} remoteImages={false} error={bodyError} operationError={operationError} uncertain={uncertain} retry={()=>{setReads(n=>n+1);setBodyError('')}} onRead={localOperationFailure} onFlag={localOperationFailure} onBack={dismiss} recovery={<ReaderSection title="仅本地合成控制"><Text>{`本地重读次数：${reads}；本地写操作次数：${writes}；${uncertain?'待核对锁仍保持':'未锁定'}`}</Text><Button title="模拟操作失败" action={localOperationFailure} disabled={uncertain} /><Button title="模拟正文读取失败" action={()=>setBodyError('SYNTHETIC_BODY_ERROR')} /></ReaderSection>} /></NavigationStack>
}
