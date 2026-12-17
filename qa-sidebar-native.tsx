// Synthetic native mounting only. No screenshots, real accounts, credentials or mail requests.
import { Navigation, Script, VStack, useEffect, useRef } from 'scripting'
import { SparkSidebar, InboxAccountOption } from './spark-components'
import UnifiedInboxApp, { FolderAccountChooser } from './unified-ui'
import { ClassicApp } from './classic-ui'
import type { InboxMode } from './aggregate-inbox'
const noop = () => {}
const options: InboxAccountOption[] = [
  { id: 'seek:1', name: '个人邮箱', address: 'personal@example.test', loadedUnread: 3 },
  { id: 'external:fixture', name: '工作邮箱', address: 'work@example.test', loadedUnread: 1 },
]
const many = Array.from({ length: 16 }, (_, index) => ({ id: `seek:${index + 1}`, name: index % 2 ? '这是用于检查大字体长名称的工作与阅读订阅账户' : `long-mailbox-address-${index + 1}@example.test`, address: `long-mailbox-address-${index + 1}@example.test`, loadedUnread: index === 2 ? 1200 : 0 }))
type Case = { name: string; kind: 'sidebar' | 'chooser' | 'folder' | 'app'; appearance: 'light' | 'dark'; width?: number; large?: boolean; empty?: boolean; many?: boolean; bottom?: boolean; mode?: InboxMode; source?: string }
const cases: Case[] = [
  { name: 'sidebar-light', kind: 'sidebar', appearance: 'light' },
  { name: 'sidebar-dark-unread-source', kind: 'sidebar', appearance: 'dark', mode: 'unread', source: 'external:fixture' },
  { name: 'sidebar-empty-small', kind: 'sidebar', appearance: 'light', width: 320, empty: true },
  { name: 'sidebar-many-large-tools', kind: 'sidebar', appearance: 'dark', width: 320, large: true, many: true, bottom: true, mode: 'starred', source: 'seek:3' },
  { name: 'chooser-long-names', kind: 'chooser', appearance: 'light', large: true, many: true },
  { name: 'chooser-empty', kind: 'chooser', appearance: 'dark', empty: true },
  { name: 'seek-folder-only', kind: 'folder', appearance: 'light' },
  { name: 'public-app-sidebar-light', kind: 'app', appearance: 'light' },
  { name: 'public-app-sidebar-dark-tools', kind: 'app', appearance: 'dark', bottom: true },
]
const results: { name: string; appeared: boolean }[] = []
function Mount({ test }: { test: Case }) {
  const dismiss = Navigation.useDismiss()
  const appeared = useRef(false)
  useEffect(() => {
    const timer = setTimeout(() => { results.push({ name: test.name, appeared: appeared.current }); dismiss() }, 900)
    return () => clearTimeout(timer)
  }, [])
  const rows = test.empty ? [] : test.many ? many : options
  return <VStack spacing={0} frame={{ width: test.width, maxWidth: 'infinity', maxHeight: 'infinity' }} preferredColorScheme={test.appearance} dynamicTypeSize={test.large ? 'xxxLarge' : 'large'} onAppear={() => { appeared.current = true }}>
    {test.kind === 'app' ? <UnifiedInboxApp preview appearance={test.appearance} previewScreen={test.bottom ? 'sidebar-bottom' : 'sidebar'} /> : test.kind === 'sidebar' ? <SparkSidebar options={rows} sourceId={test.source || 'all'} mode={test.mode || 'all'} chooseSource={noop} chooseMode={noop} close={noop} settings={noop} addAccount={noop} classic={noop} folders={noop} unread={noop} management={noop} exit={noop} previewBottom={test.bottom} /> : test.kind === 'chooser' ? <FolderAccountChooser options={rows} appearance={test.appearance} /> : <ClassicApp preview appearance={test.appearance} initialMailboxId={1} initialMailboxes={[{ id: 1, address: 'hello@example.com', alias: '个人邮箱' }]} folderOnly />}
  </VStack>
}
async function main() {
  if (!String(SparkSidebar).includes('seek-sidebar-footer')) throw new Error('Stale sidebar module: updated footer marker missing')
  for (const test of cases) await Navigation.present({ element: <Mount test={test} />, modalPresentationStyle: 'fullScreen' })
  if (results.length !== cases.length || results.some(result => !result.appeared)) throw new Error('A synthetic native case did not appear')
  Script.exit({ suite: 'sidebar-native-mount', mounted: results.length, results, screenshots: 0, visualReview: false, realTouchTests: 0, liveMailRequests: 0, credentialAccesses: 0 })
}
void main()
