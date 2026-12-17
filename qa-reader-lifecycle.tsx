import { NavigationStack, useState, useEffect } from 'scripting'
import { SparkReader } from './spark-reader'
import type { ReaderMessage } from './reader-model'
const sample: ReaderMessage = { fromAddress: 'team@example.com', fromName: '离线正文验证', toAddress: 'preview@example.com', subject: '正文加载与切换回归', receivedAt: '2026-11-29T01:00:00+08:00', isRead: true, bodyText: '正文已经恢复。\n\n这封合成邮件用于验证真实读信布局。\n富文本、纯文本、加载状态均不应留下空白。\n\n最后一段可通过滚动查看，不应被底栏遮挡。', bodyHtml: '<h2>正文已经恢复</h2><p>这封合成邮件用于验证真实读信布局。</p><ul><li>加载后正文可见</li><li>纯文本往返三轮</li><li>系统玻璃操作栏</li></ul><p>最后一段可通过滚动查看，不应被底栏遮挡。</p>' }
export default function ReaderLifecycle({ appearance = 'dark', emptyHtml = false, large = false }: { appearance?: 'light' | 'dark'; emptyHtml?: boolean; large?: boolean }) {
  const [mail, setMail] = useState<ReaderMessage | null>(null)
  const [rich, setRich] = useState(true)
  const [phase, setPhase] = useState(0)
  useEffect(() => {
    const timers: ReturnType<typeof setTimeout>[] = []
    timers.push(setTimeout(() => setMail({ ...sample, ...(emptyHtml ? { bodyHtml: '<html><head><style>p{color:red}</style></head><body><!-- empty HTML part --></body></html>' } : {}) }), 250))
    if (!emptyHtml) for (let step = 1; step <= 6; step++) timers.push(setTimeout(() => { setRich(step % 2 === 0); setPhase(step) }, 500 + step * 700))
    return () => timers.forEach(clearTimeout)
  }, [])
  return <NavigationStack preferredColorScheme={appearance} dynamicTypeSize={large ? 'xxxLarge' : 'large'}><SparkReader mail={mail} plainText={mail?.bodyText || ''} loading={!mail} preview showRich={rich} remoteImages={false} setShowRich={setRich} retry={() => {}} onRead={() => {}} onFlag={() => {}} onReply={() => {}} onForward={() => {}} onComplete={() => {}} onDelete={() => {}} completeHint={emptyHtml ? '空 HTML 回退验证 · 原生纯文本必须可见' : `离线自动回归 · 阶段 ${phase}/6 · 真实读信布局`} /></NavigationStack>
}
