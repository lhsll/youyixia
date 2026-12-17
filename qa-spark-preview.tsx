// Offline visual runner: only synthetic content; no real account access.
import { Navigation, NavigationStack, Script, VStack, useRef, useEffect, ScreenshotMaker } from 'scripting'
import App from './unified-ui'
import { Composer } from './classic-ui'
import { ExternalMessageView } from './external-ui'
import { validateAccount } from './external-validation'
import type { InboxMode } from './aggregate-inbox'
type Screen = 'inbox' | 'notice' | 'sidebar' | 'sidebar-bottom' | 'search' | 'empty' | 'error' | 'detail' | 'composer' | 'external-detail' | 'setup' | 'settings' | 'settings-bottom' | 'settings-empty' | 'settings-inbox' | 'settings-appearance' | 'settings-reading'
type Case = { screen: Screen; appearance: 'light' | 'dark'; mode?: InboxMode; large?: boolean }
const root = '/path/to/workspace/example-workspace/spark-review'
const q = Script.queryParameters
const results: object[] = []
const single: Case = { appearance: q.appearance === 'dark' ? 'dark' : 'light', screen: ['notice', 'sidebar', 'sidebar-bottom', 'search', 'empty', 'error', 'detail', 'composer', 'external-detail', 'setup', 'settings', 'settings-bottom', 'settings-empty', 'settings-inbox', 'settings-appearance', 'settings-reading'].includes(String(q.screen)) ? q.screen as Screen : 'inbox', mode: q.mode === 'unread' || q.mode === 'starred' ? q.mode : 'all', large: q.large === true }
const cases: Case[] = q.readerMatrix === true ? [
  { screen: 'detail', appearance: 'light' }, { screen: 'detail', appearance: 'dark' },
  { screen: 'detail', appearance: 'light', large: true },
  { screen: 'external-detail', appearance: 'light' }, { screen: 'external-detail', appearance: 'dark' },
  { screen: 'inbox', appearance: 'light' }, { screen: 'inbox', appearance: 'dark' },
] : q.settingsMatrix === true ? [
  { screen: 'settings', appearance: 'light' }, { screen: 'settings', appearance: 'dark' },
  { screen: 'settings-bottom', appearance: 'dark' }, { screen: 'settings-empty', appearance: 'light' },
  { screen: 'settings', appearance: 'light', large: true },
  { screen: 'settings-inbox', appearance: 'dark' }, { screen: 'settings-appearance', appearance: 'light' },
  { screen: 'settings-reading', appearance: 'dark' },
] : q.matrix === true ? [
  { screen: 'inbox', appearance: 'light' }, { screen: 'inbox', appearance: 'dark' },
  { screen: 'sidebar', appearance: 'light' }, { screen: 'sidebar', appearance: 'dark' },
  { screen: 'sidebar-bottom', appearance: 'dark' },
  { screen: 'settings', appearance: 'light' }, { screen: 'settings', appearance: 'dark' },
  { screen: 'settings-inbox', appearance: 'dark' }, { screen: 'settings-appearance', appearance: 'light' },
  { screen: 'settings-reading', appearance: 'dark' },
  { screen: 'search', appearance: 'light' }, { screen: 'empty', appearance: 'light' },
  { screen: 'error', appearance: 'light' }, { screen: 'inbox', appearance: 'light', mode: 'unread' },
  { screen: 'inbox', appearance: 'light', mode: 'starred' }, { screen: 'inbox', appearance: 'light', large: true },
  { screen: 'detail', appearance: 'light' }, { screen: 'composer', appearance: 'light' },
  { screen: 'external-detail', appearance: 'dark' }, { screen: 'setup', appearance: 'light' },
] : [single]
const external = validateAccount({ id: 'a'.repeat(32), provider: 'imap', address: 'preview@example.com', name: '离线预览', imap: { host: 'imap.example.com', port: 993 }, smtp: { host: 'smtp.example.com', port: 465 }, readOnly: true, createdAt: 1 })
function Capture({ test }: { test: Case }) {
  const maker = useRef<ScreenshotMaker | null>(null)
  const dismiss = Navigation.useDismiss()
  useEffect(() => {
    const timer = setTimeout(() => { void (async () => {
      try {
        const image = maker.current?.screenshot()
        const png = image?.toPNGData()
        if (!image || !png) throw new Error('No preview image')
        const path = `${root}/${test.screen}-${test.appearance}-${test.mode || 'all'}${test.large ? '-large' : ''}.png`
        await FileManager.writeAsData(path, png)
        results.push({ captured: true, path, width: image.width, height: image.height })
      } catch { results.push({ captured: false, screen: test.screen, reason: 'offline_preview_capture_failed' }) }
      dismiss()
    })() }, test.screen === 'detail' ? 2600 : 1800)
    return () => clearTimeout(timer)
  }, [])
  const content = test.screen === 'composer' ? <Composer boxes={[{ id: 1, address: 'preview@example.com', alias: '个人邮箱' }]} preview appearance={test.appearance} /> : test.screen === 'external-detail' ? <NavigationStack><ExternalMessageView account={external} folderId="imap:SU5CT1g" message={{ id: 'offline-1', folderId: 'imap:SU5CT1g', fromAddress: 'design@example.com', fromName: 'Design Team', subject: '下周的项目安排', bodyText: '这是合成的离线预览邮件。\n\n大家好，下周的任务清单已更新，记得看一下你的部分。\n\n此预览不会读取真实账户，也不会修改邮件状态。', isRead: false, isFlagged: false, hasAttachments: false, receivedAt: '2026-11-28T15:40:00+08:00' }} preview onUpdate={() => {}} /></NavigationStack> : <App preview setupPreview={test.screen === 'setup' || test.screen === 'settings-empty'} appearance={test.appearance} previewScreen={test.screen === 'setup' ? 'inbox' : test.screen} previewMode={test.mode || 'all'} />
  return <VStack spacing={0} screenshotRef={maker} frame={{ maxWidth: 'infinity', maxHeight: 'infinity' }} preferredColorScheme={test.appearance} dynamicTypeSize={test.large ? 'xxxLarge' : 'large'}>{content}</VStack>
}
async function main() {
  for (const test of cases) await Navigation.present({ element: <Capture test={test} />, modalPresentationStyle: 'fullScreen' })
  Script.exit({ screenshots: results, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0 })
}
main()
