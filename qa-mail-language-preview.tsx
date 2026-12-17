import { NavigationStack, ScrollViewReader, ScrollViewProxy, useRef, useEffect } from 'scripting'
import { MailLanguageWorkbench } from './mail-language-ui'
import { MailLanguageSettings } from './mail-language-settings'
import { Composer } from './classic-ui'
import { SparkReader } from './spark-reader'
const body = 'Hello team.\n\nPlease confirm the meeting time by Friday. Thank you.'
/** All fixtures are synthetic. No production settings, model, TTS, clipboard or cache IO. */
export default function MailLanguagePreview({ screen = 'reading', appearance = 'light', large = false }: { screen?: 'reading' | 'writing' | 'settings' | 'reader' | 'compose' | 'result'; appearance?: 'light' | 'dark'; large?: boolean }) {
  const proxy = useRef<ScrollViewProxy>()
  useEffect(() => { if (screen !== 'result') return; const timer = setTimeout(() => proxy.current?.scrollTo('language-result', 'top'), 900); return () => clearTimeout(timer) }, [screen])
  if (screen === 'settings') return <NavigationStack preferredColorScheme={appearance} dynamicTypeSize={large ? 'xxxLarge' : 'large'}><MailLanguageSettings preview /></NavigationStack>
  if (screen === 'compose') return <Composer boxes={[{ id: 1, address: 'writer@example.test' }]} initialDraft={{ to: 'team@example.test', subject: 'Meeting confirmation', body }} preview appearance={appearance} />
  if (screen === 'reader') return <NavigationStack preferredColorScheme={appearance} dynamicTypeSize={large ? 'xxxLarge' : 'large'}><SparkReader mail={{ subject: 'Meeting confirmation', fromAddress: 'team@example.test', toAddress: 'reader@example.test', bodyText: body, isRead: false }} plainText={body} showRich={false} remoteImages={false} setShowRich={() => {}} retry={() => {}} onRead={() => {}} onFlag={() => {}} preview /></NavigationStack>
  return <NavigationStack preferredColorScheme={appearance} dynamicTypeSize={large ? 'xxxLarge' : 'large'}><ScrollViewReader>{value => { proxy.current = value; return <MailLanguageWorkbench text={body} mode={screen === 'writing' ? 'writing' : 'reading'} preview previewResult /> }}</ScrollViewReader></NavigationStack>
}
