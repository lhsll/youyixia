// Offline-only native components; no resolver, network or persistent store calls.
import { NavigationStack, List, Section, HStack, VStack, Text } from 'scripting'
import { BimiSenderAvatar, BimiReaderDetails, BimiSettingsSection } from './mail-bimi-ui'
import { sanitizeBimiSvg } from './mail-bimi-svg'
import type { BimiResult } from './mail-bimi-core'
const svg = sanitizeBimiSvg('<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 100 100"><rect width="100" height="100" rx="20" fill="#006DDA"/><path d="M24 22L76 50L24 78Z" fill="white"/></svg>')!
const logo:BimiResult={domain:'brand.example.com',status:'logo',svg,logoUrl:'https://cdn.example.com/logo.svg',certificatePublished:true}
export default function BimiPreview({appearance='light',large=false,settings=false}:{appearance?:'light'|'dark';large?:boolean;settings?:boolean}) {
  return <NavigationStack preferredColorScheme={appearance} dynamicTypeSize={large?'xxxLarge':'large'}><List navigationTitle={settings?'邮件查看器':'BIMI 离线示例'} navigationBarTitleDisplayMode="inline">
    {settings ? <BimiSettingsSection preview /> : <Section header={<Text>头像与降级</Text>}>
      <HStack spacing={12}><BimiSenderAvatar name="离线品牌" result={logo} /><VStack alignment="leading" spacing={3}><Text font="body" fontWeight="semibold">离线品牌示例</Text><Text font="caption" foregroundStyle="secondaryLabel">BIMI 域名 Logo · 未验证</Text><Text font="caption" foregroundStyle="secondaryLabel">notice@brand.example.com</Text></VStack></HStack>
      <HStack spacing={12}><BimiSenderAvatar name="普通发件人" result={{domain:'ordinary.example.com',status:'not-found'}} /><VStack alignment="leading" spacing={3}><Text font="body">普通发件人</Text><Text font="caption" foregroundStyle="secondaryLabel">无 BIMI 记录 · 保留首字母</Text></VStack></HStack>
      <HStack spacing={12}><BimiSenderAvatar name="查询失败" result={{domain:'offline.example.com',status:'unavailable'}} /><Text font="body">网络失败不影响阅读</Text></HStack>
    </Section>}
    {!settings ? <Section header={<Text>阅读详情</Text>}><BimiReaderDetails result={logo} enabled checking={false} /><BimiReaderDetails result={{domain:'ordinary.example.com',status:'not-found'}} enabled checking={false} /></Section> : null}
    <Section><Text font="caption" foregroundStyle="secondaryLabel">仅合成 Logo，不代表任何真实品牌或邮件认证；本预览不连接邮箱、不查询 DNS、不保存设置。</Text></Section>
  </List></NavigationStack>
}
