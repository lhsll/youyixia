import { SVG, Text, VStack, Section, Toggle, Button, useState, useEffect, useRef } from 'scripting'
import { bimiSenderDomain } from './mail-bimi-core'
import type { BimiResult } from './mail-bimi-core'
import { observeBimi, bimiResolver, bimiNetworkAllowed, saveBimiEnabled, clearBimiCache, BIMI_PRIVACY } from './mail-bimi-runtime'
import type { BimiSnapshot } from './mail-bimi-runtime'
import { senderInitials } from './inbox-presentation'
import { spark } from './spark-theme'
export function useBimiLogo(address: string, preview = false, active = true) {
  const domain = bimiSenderDomain(address)
  const [settings,setSettings] = useState<BimiSnapshot>({enabled:false,foreground:true,revision:0})
  const [found,setFound] = useState<BimiResult | null>(null)
  const [checking,setChecking] = useState('')
  useEffect(() => { if (preview) return; return observeBimi(setSettings) },[preview])
  useEffect(() => {
    setFound(null)
    if (preview || !active || !domain || !settings.enabled || !settings.foreground) { setChecking(''); return }
    let alive = true, release: (() => void) | undefined
    setChecking(domain)
    void bimiNetworkAllowed().then(async allowed => {
      if (!allowed || !alive) return
      const lease = bimiResolver.acquire(domain); release = lease.cancel
      try { const result = await lease.promise; if (alive) setFound(result) }
      finally { lease.cancel() }
    }).catch(() => {}).finally(() => { if (alive) setChecking('') })
    return () => { alive = false; release?.() }
  },[domain,preview,active,settings.enabled,settings.foreground,settings.revision])
  const result = !preview && active && settings.enabled && found?.domain === domain ? found : null
  return { result, checking:checking === domain && !!domain, enabled:settings.enabled, domain }
}
/** Only accepts the inert SVG returned by BimiResolver (or a sanitized offline fixture). */
export function BimiLogoImage({ result, size = 36 }: { result: BimiResult; size?: number }) {
  if (result.status !== 'logo' || !result.svg) return null
  return <SVG code={result.svg} resizable renderingMode="original" frame={{width:size-8,height:size-8}} padding={4} background={{style:'white',shape:{type:'rect',cornerRadius:8}}} accessibilityLabel="BIMI 域名 Logo，邮件身份未验证" />
}
export function BimiSenderAvatar({ name, result, size = 36 }: { name: string; result: BimiResult | null; size?: number }) {
  return result?.status === 'logo' && result.svg ? <BimiLogoImage result={result} size={size} /> : <Text font="caption" fontWeight="medium" foregroundStyle={spark.secondary} lineLimit={1} frame={{width:size,height:size}} background={{style:spark.field,shape:'circle'}} accessibilityHidden>{senderInitials(name)}</Text>
}
export function BimiReaderDetails({ result, enabled, checking }: { result: BimiResult | null; enabled: boolean; checking: boolean }) {
  const label = !enabled ? '自动识别已关闭' : checking && !result ? '正在查询域名记录…' : result?.status === 'logo' ? '已发现域名发布的 Logo · 未验证' : result?.status === 'no-logo' ? '域名未提供可下载的 Logo' : result?.status === 'not-found' ? '未发现默认 BIMI 记录' : result?.status === 'invalid-record' ? '域名记录无效或不唯一' : result?.status === 'unsupported-logo' ? 'Logo 不符合安全显示子集，已使用首字母' : result?.status === 'unsafe-host' ? 'Logo 目标未通过公网地址检查' : result?.status === 'unavailable' ? '查询暂不可用，已使用首字母' : '尚未查询；受限网络下暂缓'
  return <VStack alignment="leading" spacing={4}>
    <Text font="caption" foregroundStyle={spark.secondary}>{`BIMI：${label}`}</Text>
    {result?.status === 'logo' ? <Text font="caption" foregroundStyle={spark.secondary} fixedSize={{horizontal:false,vertical:true}}>{`来源：${result.domain} 的 default BIMI 记录。${result.certificatePublished ? '记录声明了证书地址，但未校验证书。' : ''}未验证这封邮件的 DMARC、VMC/CMC 证书链及 Logo 绑定；发件地址仍可能被伪造，请勿仅凭 Logo 信任邮件或链接。`}</Text> : null}
  </VStack>
}
export function BimiSettingsSection({ preview = false }: { preview?: boolean }) {
  const [enabled,setEnabled] = useState(preview)
  const [error,setError] = useState('')
  const lock = useRef(false)
  useEffect(() => { if (preview) return; return observeBimi(value => setEnabled(value.enabled)) },[preview])
  async function change(value: boolean) {
    if (lock.current) return
    lock.current = true
    try {
      if (value && !preview && !await Dialog.confirm({title:'自动识别 BIMI Logo？',message:BIMI_PRIVACY,confirmLabel:'开启识别',cancelLabel:'取消'})) return
      if (!preview) saveBimiEnabled(value)
      setEnabled(value); setError('')
    } catch { setError('BIMI 设置未能保存，请稍后重试。') }
    finally { lock.current = false }
  }
  return <Section header={<Text>BIMI 品牌 Logo</Text>} footer={<Text font="caption" foregroundStyle={spark.secondary}>{BIMI_PRIVACY + ' 蜂窝、计费、低数据或未知网络暂缓查询；缓存仅在本次运行中保留。'}</Text>}>
    <Toggle title="自动识别 BIMI Logo" systemImage="building.2.crop.circle" value={enabled} onChanged={(value:boolean) => { void change(value) }} />
    <Text font="caption" foregroundStyle={spark.secondary}>头像列表和阅读页会使用找到的 Logo；无记录或失败时保留首字母，不影响阅读。仅查精确发件域名的 default selector，不猜测父域或使用邮件头中的图片地址。</Text>
    <Button title="清除本次 Logo 缓存" action={() => { if (!preview) clearBimiCache(); setError('本次缓存已清除；可见邮件会重新查询。') }} frame={{minHeight:44}} />
    {error ? <Text font="caption" foregroundStyle={spark.secondary}>{error}</Text> : null}
  </Section>
}
