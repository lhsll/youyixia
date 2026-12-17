import { HStack, Text, Image, Button, Menu, GlassEffectContainer } from 'scripting'
import type { InboxMode } from './aggregate-inbox'
import { spark } from './spark-theme'
import { sparkChrome, sparkControlGlass } from './spark-chrome'

export function SparkFloatingActions({ mode, setMode, compose, assistant }: { mode: InboxMode; setMode: (value: InboxMode) => void; compose: () => void; assistant: () => void }) {
  // Shared native glass chrome; no simulated fill/shadow or nested glass layer.
  const glass = sparkControlGlass()
  return <GlassEffectContainer spacing={8}>
    <HStack alignment="center" spacing={sparkChrome.gap} frame={{ maxWidth: 'infinity' }} padding={{ horizontal: sparkChrome.horizontal, top: 7, bottom: 10 }}>
      <Menu menuIndicator="hidden" buttonStyle="plain" label={<Image systemName={mode === 'all' ? 'line.3.horizontal.decrease' : mode === 'unread' ? 'envelope.badge' : 'star.fill'} font="title3" foregroundStyle={mode === 'all' ? 'label' : spark.blue} frame={{ width: sparkChrome.size, height: sparkChrome.size }} contentShape="circle" glassEffect={{ glass, shape: 'circle' }} />} accessibilityLabel="筛选邮件" accessibilityValue={mode === 'all' ? '全部邮件' : mode === 'unread' ? '仅看未读' : '仅看星标'}>
        <Button title="全部邮件" systemImage={mode === 'all' ? 'checkmark' : 'tray'} action={() => setMode('all')} />
        <Button title="仅看未读" systemImage={mode === 'unread' ? 'checkmark' : 'envelope.badge'} action={() => setMode('unread')} />
        <Button title="仅看星标" systemImage={mode === 'starred' ? 'checkmark' : 'star'} action={() => setMode('starred')} />
      </Menu>
      <Button action={assistant} buttonStyle="plain" accessibilityLabel="打开 AI 助理" accessibilityIdentifier="seek-inbox-ai-assistant" accessibilityHint="用自然语言查找邮件和整理信息，发送问题后才会使用 AI">
        <HStack spacing={8} foregroundStyle="label" frame={{ maxWidth: 'infinity', minHeight: sparkChrome.size }} contentShape="capsule" glassEffect={{ glass, shape: 'capsule' }}><Image systemName="sparkles" font="body" foregroundStyle={spark.blue} /><Text font="subheadline" lineLimit={1}>AI 助理</Text></HStack>
      </Button>
      <Button action={compose} buttonStyle="plain" accessibilityLabel="写邮件" accessibilityIdentifier="seek-clear-compose">
        <Image systemName="pencil" font="title2" foregroundStyle={spark.blue} frame={{ width: sparkChrome.size, height: sparkChrome.size }} contentShape="circle" glassEffect={{ glass, shape: 'circle' }} />
      </Button>
    </HStack>
  </GlassEffectContainer>
}
