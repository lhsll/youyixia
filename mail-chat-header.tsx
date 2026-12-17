import { VStack, HStack, Text, Image, Button, Menu, GlassEffectContainer } from 'scripting'
import type { MailChatSelection } from './mail-chat-core'
import { MAIL_CHAT_FOLDER_LABELS } from './mail-chat-core'
import { spark } from './spark-theme'

type Props = {
  scope: string
  folder: MailChatSelection['folder']
  depth: MailChatSelection['depth']
  busy: boolean
  settings: () => void
  selectFolder: (value: MailChatSelection['folder']) => void
  selectDepth: (value: MailChatSelection['depth']) => void
}
// Stable native material: typing and task progress must not recreate the glass.
const supportsGlass = Number.parseInt(Device.systemVersion, 10) >= 26
let controlGlass: { glass: UIGlass; shape: 'capsule' } | undefined
function headerGlass() {
  if (!supportsGlass) return undefined
  if (!controlGlass) controlGlass = { glass: UIGlass.regular().interactive(), shape: 'capsule' }
  return controlGlass
}
export function MailChatHeader({ scope, folder, depth, busy, settings, selectFolder, selectDepth }: Props) {
  const glass = headerGlass()
  const fallback = supportsGlass ? undefined : { style: spark.field, shape: 'capsule' as const }
  const depthLabel = depth === 'auto' ? '自动 · 默认查更早' : depth === 'history' ? '查更早 · 最多3页' : '最近 · 1页'
  const filters = <HStack spacing={10}>
    <Menu menuIndicator="hidden" buttonStyle="plain" disabled={busy} frame={{ maxWidth: 'infinity', minHeight: 44 }} glassEffect={glass} background={fallback} accessibilityIdentifier="seek-chat-folder" accessibilityLabel="邮件范围" accessibilityValue={MAIL_CHAT_FOLDER_LABELS[folder]} accessibilityHint="手选范围优先于 AI 判断" label={<HStack spacing={6} padding={{ horizontal: 12, vertical: 10 }} frame={{ maxWidth: 'infinity', minHeight: 44 }} contentShape="capsule" foregroundStyle={folder === 'auto' ? 'label' : spark.blue}>
      <Image systemName="folder" accessibilityHidden /><Text fixedSize={{ horizontal: false, vertical: true }} lineLimit={2}>{`范围：${MAIL_CHAT_FOLDER_LABELS[folder]}`}</Text><Image systemName="chevron.down" font="caption2" accessibilityHidden />
    </HStack>}>
      {(['auto', 'inbox', 'archive', 'trash', 'all'] as const).map(value => <Button key={value} title={`${value === folder ? '✓ ' : ''}${MAIL_CHAT_FOLDER_LABELS[value]}`} action={() => selectFolder(value)} />)}
    </Menu>
    <Menu menuIndicator="hidden" buttonStyle="plain" disabled={busy} frame={{ maxWidth: 'infinity', minHeight: 44 }} glassEffect={glass} background={fallback} accessibilityIdentifier="seek-chat-depth" accessibilityLabel="历史邮件检索深度" accessibilityValue={depthLabel} accessibilityHint="历史模式每个位置最多检索三页，仍受总预算限制" label={<HStack spacing={6} padding={{ horizontal: 12, vertical: 10 }} frame={{ maxWidth: 'infinity', minHeight: 44 }} contentShape="capsule" foregroundStyle={depth === 'auto' ? 'label' : spark.blue}>
      <Image systemName="clock" accessibilityHidden /><Text fixedSize={{ horizontal: false, vertical: true }} lineLimit={2}>{depthLabel}</Text><Image systemName="chevron.down" font="caption2" accessibilityHidden />
    </HStack>}>
      {([{ value: 'auto', title: '自动识别' }, { value: 'recent', title: '最近 · 每位置1页' }, { value: 'history', title: '查更早 · 最多3页（受总预算限制）' }] as const).map(option => <Button key={option.value} title={`${option.value === depth ? '✓ ' : ''}${option.title}`} action={() => selectDepth(option.value)} />)}
    </Menu>
  </HStack>
  return <VStack alignment="leading" spacing={6} padding={{ horizontal: 20, top: 12, bottom: 12 }} frame={{ maxWidth: 'infinity', alignment: 'leading' }} background={spark.background} accessibilityIdentifier="seek-chat-header">
    <HStack spacing={12}>
      <Text font="caption" foregroundStyle="secondaryLabel" lineLimit={2} fixedSize={{ horizontal: false, vertical: true }} frame={{ maxWidth: 'infinity', alignment: 'leading' }} accessibilityIdentifier="seek-chat-scope">{`${scope} · 操作需确认`}</Text>
      <Button action={settings} disabled={busy} buttonStyle="plain" accessibilityLabel="AI 模型设置" accessibilityIdentifier="seek-chat-model"><HStack spacing={6} font="caption" fontWeight="medium" foregroundStyle={spark.blue} frame={{ minHeight: 44 }} contentShape="rect" fixedSize={{ horizontal: true, vertical: false }}><Image systemName="slider.horizontal.3" accessibilityHidden /><Text>AI 模型</Text></HStack></Button>
    </HStack>
    <VStack font="caption" fontWeight="medium" frame={{ maxWidth: 'infinity' }}>{supportsGlass ? <GlassEffectContainer spacing={8}>{filters}</GlassEffectContainer> : filters}</VStack>
  </VStack>
}
