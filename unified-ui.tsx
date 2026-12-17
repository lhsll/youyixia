import { AppEvents, Navigation, NavigationStack, List, Section, Text, Button, VStack, HStack, ZStack, Image, Rectangle, ProgressView, useState, useEffect, useMemo, useRef } from 'scripting'
import { Mail, Mailbox, getKey, getMailboxes, listFolders } from './api'
import { getReadingPreferences, saveReadingPreferences } from './preferences'
import { clearSenderImageTrust } from './mail-image-policy'
import { defaultInboxPreferences, getInboxPreferences, saveInboxPreferences, InboxPreferences } from './inbox-preferences'
import { SparkSettings } from './spark-settings'
import { ManagementHome } from './management'
import { MailDetail, Composer, UnreadView, ClassicApp } from './classic-ui'
import { ExternalAccountsView, ExternalInboxView, ExternalComposerView, ExternalMessageView } from './external-ui'
import { ExternalAccount, ExternalMessage, externalMessageSummary } from './external-types'
import { externalMailService } from './external-service'
import { AggregateInboxEngine, buildAggregateSources, InboxMode, listAggregateExternalAccounts, seekUnified, externalUnified, UnifiedMail } from './aggregate-inbox'
import type { AggregateSourceError } from './aggregate-inbox'
import { SourceRetryScheduler } from './mail-source-retry'
import type { SourceRetryOutcome } from './mail-source-retry'
import { recentJunkHeader } from './mail-junk-scan'
import { spark } from './spark-theme'
import { InboxAction, InboxActionGate, InboxActionError, inboxActionCapabilities, applyInboxUpdate } from './inbox-actions'
import { InboxActionActivity } from './inbox-action-activity'
import { groupInboxItems, visibleInboxItems, loadedUnreadBySource } from './inbox-presentation'
import { mailboxDisplayName } from './mailbox-labels'
// Shared native Liquid Glass floats above content; reserved margins keep the last mail reachable.
import { SparkMailRow, SparkNotice, SparkError, SparkHeader, SparkSidebar, SparkActionNotice, InboxAccountOption } from './spark-components'
import { SparkFloatingActions } from './spark-bottom-actions'
import { MailChatAssistant } from './mail-chat-ui'
import { MailChatSource } from './mail-chat-source'
import { MailChatReader } from './mail-chat-reader'
import { MailChatActionExecutor } from './mail-chat-actions'
import { confirmMailChatAction, MailChatSeekFolderChooser } from './mail-chat-action-ui'
import type { MailChatPendingAction, MailChatActionOutcome } from './mail-chat-action-core'
import { readerDraft } from './reader-model'
import { getMailNotificationPreferences, subscribeMailNotifications, observeMailNotificationPage, discardPendingMailNotifications } from './mail-notifications'
import { DEFAULT_MAIL_NOTIFICATIONS, MAIL_NOTIFICATION_LIMITS } from './mail-notification-core'
import { sparkChrome } from './spark-chrome'
import { initializeMailCache,cachedUnifiedHeaders,searchCachedUnifiedHeaders,currentMailCachePreferences,mailCacheStatus,subscribeMailCache,cachedValue,cacheValue,seekCacheScope,cacheGeneration } from './mail-cache-bridge'
function mergeHeaderRows(old:UnifiedMail[],incoming:UnifiedMail[],removed:string[]=[]):UnifiedMail[]{const map=new Map(old.map(item=>[item.key,item]));for(const key of removed)map.delete(key);for(const item of incoming)map.set(item.key,item);return [...map.values()].sort((a,b)=>{const x=Date.parse(a.receivedAt||'')||0,y=Date.parse(b.receivedAt||'')||0;return y-x||a.key.localeCompare(b.key)})}
// The service owns Junk folder resolution, throttling and code extraction. This view
// only asks for code-bearing summaries; no body/code is exposed to the list state.
const JUNK_LABEL_SUFFIX = ' · 垃圾邮件'
type JunkRoundMark = { token: number; runId: number }
/**
 * Junk is an optional side channel. A source that already failed to load
 * (including auth/login) must never get a second provider login from Junk;
 * only healthy accounts in the current filter are candidates.
 */
export function junkCandidateAccounts<T extends { id: string }>(accounts: T[], sourceFilter: string, failedSourceIds: Iterable<string>): T[] {
  const failed = new Set(failedSourceIds)
  return accounts.filter(account => (sourceFilter === 'all' || `external:${account.id}` === sourceFilter) && !failed.has(`external:${account.id}`))
}
function junkUnified(account: ExternalAccount, mail: ExternalMessage): UnifiedMail {
  const item = externalUnified(account, externalMessageSummary(mail))
  return { ...item, accountLabel: `${item.accountLabel}${JUNK_LABEL_SUFFIX}` }
}
/** Cache shows enough to cover all common screen sizes without synchronously decrypting the archive. */
const CACHE_FIRST_SCREEN = 100
const IDLE_PREFETCH_LIMIT = 3

// Synthetic preview fixtures only. Real headers and bodies are never saved here.
const sampleBoxes: Mailbox[] = [
  { id: 1, address: 'hello@example.com', alias: '个人邮箱' },
  { id: 2, address: 'work@example.com', alias: '工作邮箱' },
  { id: 3, address: 'notes@example.com', alias: '阅读订阅' },
  { id: 4, address: 'studio@example.com', alias: '设计工作室' },
  { id: 5, address: 'archive@example.com', alias: '备用邮箱' },
  { id: 6, address: 'community@example.com', alias: '社区消息' },
]
const sampleMails: Mail[] = [
  { id: 1, mailboxId: 2, fromAddress: 'lin@example.com', fromName: '林悦', subject: '网站改版 · 最终设计稿', toAddress: 'work@example.com', bodyHtml: '<h2>网站改版 · 最终设计稿</h2><p>新的设计稿已经准备好了，以下是这次更新的细节。</p><h3>What to Review</h3><ul><li>更清晰的邮件内容排版</li><li>原生左右滑动操作</li><li>完整的收发件人与时间信息</li><li>浅色与深色阅读体验</li></ul><hr><p>这是合成的离线示例，用于验证真实 HTML 正文容器。</p><p>在邮件详情的更多菜单中，可以切换富文本与纯文本。所有发送均需要再次确认。</p>', bodyText: '新的设计稿已经准备好了，附件里是这次更新的细节。\n\n这是离线界面预览中的合成邮件。', isRead: false, isFlagged: true, hasAttachments: true, receivedAt: '2026-11-28T17:52:00+08:00' },
  { id: 2, mailboxId: 1, fromAddress: 'friend@example.com', fromName: '陈一帆', subject: '周末一起去看展？', bodyText: '找到一家很棒的新展馆，看看周六下午你有没有时间。', isRead: false, isFlagged: true, receivedAt: '2026-11-28T16:15:00+08:00' },
  { id: 3, mailboxId: 2, fromAddress: 'design@example.com', fromName: 'Design Team', subject: '下周的项目安排', bodyText: '大家好，下周的任务清单已更新，记得看一下你的部分。', isRead: false, receivedAt: '2026-11-28T15:40:00+08:00' },
  { id: 4, mailboxId: 1, fromAddress: 'notes@example.com', fromName: '工作笔记', subject: '十一月，值得留下的灵感', bodyText: '为你整理了本周收藏的文章、播客，以及一些新的想法。', isRead: false, receivedAt: '2026-11-28T14:30:00+08:00' },
  { id: 5, mailboxId: 2, fromAddress: 'review@example.com', fromName: 'Code Review', subject: '聚合收件箱更新已就绪', bodyText: '本次更新包含邮件列表和账户切换的界面调整。', isRead: true, receivedAt: '2026-11-28T12:06:00+08:00' },
  { id: 6, mailboxId: 1, fromAddress: 'hello@example.net', fromName: '小满', subject: '把照片发给你啦', bodyText: '上次旅行拍的照片整理好了，有几张你一定会喜欢。', isRead: true, hasAttachments: true, receivedAt: '2026-11-28T09:41:00+08:00' },
  { id: 7, mailboxId: 2, fromAddress: 'studio@example.com', fromName: 'Studio', subject: '会议纪要与下一步计划', bodyText: '感谢参加昨天的讨论，以下是我们确认的几个事项。', isRead: true, receivedAt: '2026-11-27T18:20:00+08:00' },
  { id: 8, mailboxId: 1, fromAddress: 'team@example.com', fromName: 'Seek Mail', subject: '让邮件回到简单', bodyText: '这是界面预览中的示例邮件。真实邮件只会在连接账户后加载。', isRead: true, receivedAt: '2026-11-27T10:30:00+08:00' },
]
const sampleItems = sampleMails.map(mail => ({ ...seekUnified(mail, sampleBoxes), seekMail: mail, snippet: mail.bodyText || '' }))
function message(error: unknown): string { return error instanceof Error ? error.message : '操作未完成，请稍后重试。' }

function PreviewAccounts() {
  const dismiss = Navigation.useDismiss()
  return <NavigationStack><List navigationTitle="邮箱账户" navigationBarTitleDisplayMode="inline" tint={spark.blue} toolbar={{ cancellationAction: <Button title="关闭" action={() => dismiss()} /> }}><Section header={<Text>离线预览</Text>}>{sampleBoxes.map(box => <VStack key={box.id} alignment="leading" spacing={5}><Text>{box.alias || box.address}</Text><Text font="subheadline" foregroundStyle={spark.secondary}>{box.address}</Text></VStack>)}</Section><Section><Text font="subheadline" foregroundStyle={spark.secondary}>此页仅展示示例账户，不读取 Keychain，也不连接邮件服务器。请在正常运行 Seek Mail 时添加真实账户。</Text></Section></List></NavigationStack>
}
// Account choice only; opening the chooser never lists folders or reads credentials.
export function FolderAccountChooser({ options, appearance }: { options: InboxAccountOption[]; appearance?: 'light' | 'dark' }) {
  const dismiss = Navigation.useDismiss()
  const lock = useRef(false)
  function choose(id: string) {
    if (lock.current) return
    lock.current = true; dismiss(id)
  }
  return <NavigationStack preferredColorScheme={appearance}><List navigationTitle="文件夹与标签" navigationBarTitleDisplayMode="inline" tint={spark.blue} toolbar={{ cancellationAction: <Button title="关闭" action={() => dismiss()} /> }}>
    <Section header={<Text>选择邮箱</Text>} footer={<Text>Seek Mail 可查看文件夹与标签；其他邮箱按服务商目录显示，可在邮箱页搜索。已发送、草稿等仅在服务商提供时显示。</Text>}>
      {options.map(option => <Button key={option.id} action={() => choose(option.id)} buttonStyle="plain" accessibilityIdentifier={`seek-folder-source:${option.id}`} accessibilityLabel={`${option.name || option.address}${option.name && option.name !== option.address ? `，${option.address}` : ''}，查看文件夹`}><HStack spacing={12} frame={{ maxWidth: 'infinity', minHeight: 48, alignment: 'leading' }} contentShape="rect"><Image systemName="tray" font="title3" foregroundStyle={spark.blue} frame={{ width: 26 }} accessibilityHidden /><VStack alignment="leading" spacing={4} frame={{ maxWidth: 'infinity', alignment: 'leading' }}><Text font="body" foregroundStyle="label" fixedSize={{ horizontal: false, vertical: true }}>{option.name || option.address}</Text>{option.name && option.name !== option.address ? <Text font="caption" foregroundStyle={spark.secondary} lineLimit={1} truncationMode="middle">{option.address}</Text> : null}</VStack><Image systemName="chevron.right" font="caption" foregroundStyle={spark.secondary} accessibilityHidden /></HStack></Button>)}
      {!options.length ? <SparkNotice title="还没有邮箱账户" detail="关闭后，点侧栏底部的 ＋ 添加邮箱，再来查看文件夹。" /> : null}
    </Section>
  </List></NavigationStack>
}
function UnifiedComposeChooser({ boxes, accounts, preview = false }: { boxes: Mailbox[]; accounts: ExternalAccount[]; preview?: boolean }) {
  const dismiss = Navigation.useDismiss()
  const options = [
    ...boxes.filter(box => !box.sendDisabled).map(box => ({ id: `seek:${box.id}`, name: mailboxDisplayName(box), address: box.address, mailboxId: box.id, kind: 'seek' as const })),
    ...accounts.filter(account => !account.readOnly).map(account => ({ id: `external:${account.id}`, name: account.name || account.address, address: account.address, account, kind: 'external' as const })),
  ]
  async function open(id: string) {
    const target = options.find(option => option.id === id)
    if (!target) return
    if (target.kind === 'seek') await Navigation.present({ element: <Composer boxes={boxes} initialMailbox={target.mailboxId} preview={preview} />, isModalInPresentation: !preview })
    else if (!preview) await Navigation.present({ element: <ExternalComposerView account={target.account} />, isModalInPresentation: true })
  }
  return <NavigationStack><List navigationTitle="选择发件账户" navigationBarTitleDisplayMode="inline" tint={spark.blue} listStyle="plain" toolbar={{ cancellationAction: <Button title="取消" action={() => dismiss()} /> }}>
    {options.map(option => <Button key={option.id} action={() => { void open(option.id) }} buttonStyle="plain"><HStack spacing={12} padding={{ vertical: 7 }}><Image systemName="envelope" font="title3" foregroundStyle={spark.blue} frame={{ width: 36 }} /><VStack alignment="leading" spacing={5}><Text font="body" foregroundStyle="label">{option.name}</Text><Text font="subheadline" foregroundStyle={spark.secondary}>{option.address}</Text></VStack></HStack></Button>)}
    {!options.length ? <SparkNotice title="还没有可发信账户" detail="请连接允许发信的邮箱。只读账户不会出现在发件人选择中。" symbol="envelope" /> : <Text font="caption" foregroundStyle={spark.secondary}>发送前仍会显示收件人和主题供你确认。{preview ? '当前为离线预览，不会发送邮件。' : ''}</Text>}
  </List></NavigationStack>
}
function detailView(item: UnifiedMail, boxes: Mailbox[], accounts: ExternalAccount[], preview: boolean, update: (mail: UnifiedMail, previousKey?: string, retainFiltered?: boolean) => void, remove: (key: string) => void, controls: { back: () => void; complete: () => void; remove: () => void; busy: boolean; locked: boolean; unlock: () => void }) {
  const capability = inboxActionCapabilities(item, accounts)
  if (item.sourceKind === 'seek') {
    const synthetic = preview ? sampleMails.find(mail => String(mail.id) === item.messageId && mail.mailboxId === item.mailboxId) : undefined
    const sample = synthetic ? { ...synthetic, isRead: item.isRead, isFlagged: item.isFlagged } : item.seekMail
    return <MailDetail key={item.key} id={Number(item.messageId)} sample={sample} preview={preview} expectedMailboxId={item.mailboxId} mailboxes={boxes} onBack={controls.back} onComplete={capability.canComplete ? controls.complete : undefined} onDeleteAction={controls.remove} inboxBusy={controls.busy} inboxLocked={controls.locked} onInboxUnlock={controls.unlock} completeLabel={capability.completeLabel} completeHint={capability.completeHint} onUpdate={mail => update({ ...seekUnified(mail, boxes), accountLabel: item.accountLabel }, item.key, true)} onDeleted={() => remove(item.key)} />
  }
  const account = accounts.find(value => value.id === item.accountId)
  if (!account || !item.externalMail) return <List navigationTitle="邮件" navigationBarTitleDisplayMode="inline"><SparkNotice title="账户已不可用" detail="此账户可能已移除，请返回收件箱刷新。" /></List>
  return <ExternalMessageView key={item.key} account={account} folderId={item.folderId} message={item.externalMail} preview={preview} onBack={controls.back} onComplete={capability.canComplete ? controls.complete : undefined} onDelete={capability.canDelete ? controls.remove : undefined} inboxBusy={controls.busy} inboxLocked={controls.locked} onInboxUnlock={controls.unlock} completeLabel={capability.completeLabel} completeHint={account.readOnly ? undefined : capability.completeHint} onUpdate={mail => update({ ...externalUnified(account, externalMessageSummary(mail)), accountLabel: item.accountLabel }, item.key, true)} />
}
function ToolPage({ kind, boxes, preview, refresh, setBoxes }: { kind: 'unread' | 'management'; boxes: Mailbox[]; preview: boolean; refresh: () => void; setBoxes: (boxes: Mailbox[]) => void }) {
  const dismiss = Navigation.useDismiss()
  return <NavigationStack><VStack spacing={0} frame={{ maxWidth: 'infinity', maxHeight: 'infinity' }} tint={spark.blue} toolbar={{ cancellationAction: <Button title="关闭" action={() => dismiss()} /> }}>{kind === 'unread' ? <UnreadView preview={preview} mailboxes={boxes} onUpdate={refresh} /> : <ManagementHome boxes={boxes} preview={preview} onMailboxesChanged={setBoxes} onCatalogChanged={() => {}} />}</VStack></NavigationStack>
}

type PreviewScreen = 'inbox' | 'notice' | 'sidebar' | 'sidebar-bottom' | 'search' | 'empty' | 'error' | 'detail' | 'settings' | 'settings-bottom' | 'settings-empty' | 'settings-inbox' | 'settings-appearance' | 'settings-reading'
export default function UnifiedInboxApp({ preview = false, setupPreview = false, appearance, previewScreen = 'inbox', previewMode = 'all', previewEmphasizeStars = false }: { preview?: boolean; setupPreview?: boolean; appearance?: 'light' | 'dark'; previewScreen?: PreviewScreen; previewMode?: InboxMode; previewEmphasizeStars?: boolean }) {
  const dismiss = Navigation.useDismiss()
  const [connected, setConnected] = useState(() => preview ? !setupPreview : !!getKey())
  const [boxes, setBoxes] = useState<Mailbox[]>(preview && !setupPreview ? sampleBoxes : [])
  const [accounts, setAccounts] = useState<ExternalAccount[]>(() => { if (preview) return []; try { return listAggregateExternalAccounts() } catch { return [] } })
  const [accountsError, setAccountsError] = useState('')
  const [sourceFilter, setSourceFilter] = useState('all')
  const [mode, setMode] = useState<InboxMode>(preview ? previewMode : 'all')
  const [items, setItems] = useState<UnifiedMail[]>(preview && !setupPreview && previewScreen !== 'empty' ? sampleItems : [])
  const [junkByAccount, setJunkByAccount] = useState<Record<string, UnifiedMail[]>>({})
  const [junkClock,setJunkClock]=useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loaded, setLoaded] = useState(preview)
  const [cacheVersion,setCacheVersion]=useState(0)
  const [foreground,setForeground]=useState(true)
  const foregroundRef=useRef(foreground);foregroundRef.current=foreground
  const [cachedMatches,setCachedMatches]=useState<UnifiedMail[]>([])
  const backfillPages=useRef(0)
  const prefetchCount=useRef(0)
  const prefetching=useRef(false)
  const prefetchedKeys=useRef(new Set<string>())
  const [prefetchRevision,setPrefetchRevision]=useState(0)
  const [partialErrors, setPartialErrors] = useState<AggregateSourceError[]>([])
  const [partialSyncing, setPartialSyncing] = useState<Array<{ sourceId: string; accountLabel: string }>>([])
  const [error, setError] = useState(preview && previewScreen === 'error' ? '示例账户暂时无法同步。已有邮件仍然可读，请稍后重试。' : '')
  const [reading, setReading] = useState(() => preview ? { rich: true, remoteImages: false } : getReadingPreferences())
  const [inboxPreferences, setInboxPreferences] = useState<InboxPreferences>(() => preview ? { ...defaultInboxPreferences, emphasizeStars: previewEmphasizeStars } : getInboxPreferences())
  const effectiveAppearance = appearance || (inboxPreferences.appearance === 'system' ? undefined : inboxPreferences.appearance)
  const [sidebar, setSidebar] = useState(preview && (previewScreen === 'sidebar' || previewScreen === 'sidebar-bottom'))
  const [sidebarNotice, setSidebarNotice] = useState('')
  const [modalDepth, setModalDepth] = useState(0)
  const [searching, setSearching] = useState(preview && previewScreen === 'search')
  const [query, setQuery] = useState(preview && previewScreen === 'search' ? '设计' : '')
  const [activeMail, setActiveMail] = useState<UnifiedMail | null>(null)
  const [actionRevision, setActionRevision] = useState(0)
  const actionActivity = useRef(new InboxActionActivity())
  const previewArchiveReady = useRef(false)
  const [actionProblems, setActionProblems] = useState<Array<{ item: UnifiedMail; message: string; scope: string }>>([])
  const noticeSequence = useRef(0)
  const [actionNotice, setActionNotice] = useState<{ id: number; message: string } | null>(preview && previewScreen === 'notice' ? { id: 0, message: '邮件已归档' } : null)
  // A replacement credential must not inherit another identity's busy/unknown locks.
  const actionGates = useRef(new Map<string, InboxActionGate>())
  function actionGateFor(scope: string) { let gate = actionGates.current.get(scope); if (!gate) { gate = new InboxActionGate(); actionGates.current.set(scope, gate) }; return gate }
  function inboxActionLocked(key: string) { return actionActivity.current.uncertain(key) || actionGateFor(actionActivity.current.scope(key)).locked(key) }
  const activeView = useRef(true)
  const modalBusyRef = useRef(0)
  function beginModal() { modalBusyRef.current++; if (activeView.current) setModalDepth(modalBusyRef.current) }
  function endModal() { modalBusyRef.current = Math.max(0, modalBusyRef.current - 1); if (activeView.current) setModalDepth(modalBusyRef.current) }
  const engine = useRef<AggregateInboxEngine | null>(null)
  const sequence = useRef(0)
  const currentMode = useRef(mode); currentMode.current = mode
  const pageLock = useRef(false)
  const pendingPage = useRef(false)
  // 0 means no idle retry read is in flight; otherwise it holds the sequence token.
  const retryBusy = useRef(0)
  const retryHandler = useRef<(sourceIds: string[]) => Promise<SourceRetryOutcome | null>>(async () => null)
  const sourceRetry = useMemo(() => preview ? null : new SourceRetryScheduler({ onRetry: sourceIds => retryHandler.current(sourceIds) }), [preview])
  const [notificationPreferences, setNotificationPreferences] = useState(() => preview ? { ...DEFAULT_MAIL_NOTIFICATIONS } : getMailNotificationPreferences())
  const allSources = preview ? [] : buildAggregateSources(boxes, accounts, notificationPreferences.enabled ? event => {
    const sourceCurrent = event.current
    observeMailNotificationPage({ ...event, current: () => activeView.current && foregroundRef.current && currentSources.current.has(event.sourceId) && sourceCurrent() })
  } : undefined)
  const selectedSources = allSources.filter(source => sourceFilter === 'all' || source.id === sourceFilter)
  const scopeKey = selectedSources.map(source => `${source.id}:${source.accountLabel}`).join('|')
  // Resolve only when account configuration changes, not for each swipe/render.
  // Filters do not change credential scope, so a pending operation survives them.
  const actionScopes = useMemo(() => {
    if (preview) return new Map(sampleItems.map(item => [item.sourceId, 'preview:' + item.sourceId]))
    let sharedSeekScope = ''; try { sharedSeekScope = seekCacheScope(getKey()) } catch {}
    return new Map(allSources.map(source => {
      if (source.kind === 'seek') return [source.id, sharedSeekScope || 'unavailable:seek']
      let scope = ''; try { scope = source.cacheScope?.() || '' } catch {}; return [source.id, scope || 'unavailable:' + source.id]
    }))
  }, [boxes, accounts, connected, preview])
  const actionScopeRevision = JSON.stringify([...actionScopes])
  const chatHost = useRef({ actionScopeRevision, sourceFilter }); chatHost.current = { actionScopeRevision, sourceFilter }
  actionActivity.current.setSourceScopes(actionScopes)
  const junkScanned = useRef(new Map<string, JunkRoundMark>())
  const junkInFlight = useRef(new Map<string, JunkRoundMark>())
  const junkScanToken = useRef(0)
  const junkRun = useRef(0)
  const junkHold = useRef(false)
  const junkScope = useRef(actionScopeRevision)
  const currentSources = useRef(new Set<string>()); currentSources.current = new Set(preview ? sampleItems.map(item => item.sourceId) : selectedSources.map(source => source.id))
  const currentQuery = useRef(query); currentQuery.current = query
  const pendingCount = actionActivity.current.pendingCount()
  const preparingCount = actionActivity.current.preparingCount()
  const visibleActionProblems = actionProblems.filter(problem => problem.scope === actionActivity.current.scope(problem.item.key))
  const actionProblem = visibleActionProblems[0] || null
  const unreadCounts = useMemo(() => loadedUnreadBySource(items), [items])
  const accountOptions: InboxAccountOption[] = [...boxes.map(box => ({ id: `seek:${box.id}`, name: mailboxDisplayName(box), address: box.address })), ...accounts.map(account => ({ id: `external:${account.id}`, name: account.name || account.address, address: account.address }))].map(option => ({ ...option, loadedUnread: mode === 'all' && sourceFilter === 'all' ? unreadCounts[option.id] || 0 : undefined }))
  const sourceLabel = sourceFilter === 'all' ? '全部账户' : accountOptions.find(option => option.id === sourceFilter)?.name || '当前账户'
  // Opening a reader/sidebar changes chrome, not the loaded headers. Do not
  // rescan and regroup the entire window during those native transitions.
  // presentation() is intentionally absent from setItems/cache/network merges:
  // pending hides must not erase the canonical headers needed for failure recovery.
  const junkItems = useMemo(() => {
    const merged: UnifiedMail[] = []
    const now = Date.now()
    for (const accountId of Object.keys(junkByAccount)) for (const item of junkByAccount[accountId]) {
      // A short-lived code candidate must disappear even if no refresh or new
      // Junk read happens while the inbox stays open.
      if (item.externalMail && recentJunkHeader(item.externalMail, now)) merged.push(item)
    }
    return merged
  }, [junkByAccount, junkClock, foreground])
  // Re-evaluate the 30-minute window without any provider read. Only runs while
  // there is something to expire, in the foreground, and the view is alive.
  useEffect(() => {
    if (preview || !foreground || !junkItems.length) return
    const timer = setTimeout(() => { if (activeView.current) setJunkClock(value => value + 1) }, 60_000)
    return () => clearTimeout(timer)
  }, [preview, foreground, junkItems.length, junkClock])
  // Junk summaries are merged only for presentation; they never become a new
  // source, cursor, page, unread count or prefetch target.
  const mergedItems = useMemo(() => junkItems.length ? mergeHeaderRows(items, junkItems) : items, [items, junkItems])
  const headerMatches = useMemo(() => visibleInboxItems(actionActivity.current.presentation(actionActivity.current.project(mergedItems), mode), mode, sourceFilter, query), [mergedItems, mode, sourceFilter, query, actionRevision, actionScopeRevision])
  const visible = useMemo(() => query.trim() && !preview ? visibleInboxItems(actionActivity.current.presentation(actionActivity.current.project(mergeHeaderRows(headerMatches, cachedMatches)), mode), mode, sourceFilter, '') : headerMatches, [headerMatches, cachedMatches, mode, sourceFilter, query, preview, actionRevision, actionScopeRevision])
  const groupingDay = new Date().toDateString()
  const groups = useMemo(() => groupInboxItems(visible, mode, new Date(), searching, inboxPreferences.emphasizeStars), [visible, mode, groupingDay, searching, inboxPreferences.emphasizeStars])
  const needsSetup = !connected && !accounts.length

  function reloadAccounts() {
    if (preview) return
    try {
      const next = listAggregateExternalAccounts()
      setAccounts(next); setAccountsError('')
      if (sourceFilter !== 'all' && sourceFilter.startsWith('external:') && !next.some(account => `external:${account.id}` === sourceFilter)) setSourceFilter('all')
    } catch (caught) { setAccountsError(message(caught)) }
  }
  async function refreshBoxes() {
    if (preview || !connected) return
    const credential=getKey(),scope=seekCacheScope(credential),token=cacheGeneration(scope)
    await initializeMailCache()
    if(!activeView.current||getKey()!==credential||token!==cacheGeneration(scope))return
    const stored=await cachedValue<Mailbox[]>(scope,'mailboxes','checkpoint')
    if(stored&&getKey()===credential)setBoxes(stored)
    try { const next=await getMailboxes();if(getKey()!==credential||token!==cacheGeneration(scope))return;setBoxes(next);await cacheValue(scope,'mailboxes','checkpoint',next,{},token) } catch (caught) { setError(message(caught)) }
  }
  async function loadPage(token: number) {
    if (pageLock.current || retryBusy.current !== 0) { if (token === sequence.current) pendingPage.current = true; return }
    const activeEngine = engine.current
    if (!activeEngine || preview) return
    pageLock.current = true; setLoading(true); setError('')
    try {
      const result = await activeEngine.loadPage(progress => {
        if (token !== sequence.current) return
        // Progressive pages may arrive one source at a time. Merge is idempotent,
        // and the slow sources stay visible as syncing until they finish.
        setItems(old => actionActivity.current.project(mergeHeaderRows(old,progress.items,progress.removedKeys||[])))
        setHasMore(progress.hasMore); setPartialErrors(progress.errors); setPartialSyncing(progress.syncing); setLoaded(true)
      })
      if (token !== sequence.current) return
      setItems(old => {
        return actionActivity.current.project(mergeHeaderRows(old,result.items,result.removedKeys||[]))
      })
      setHasMore(result.hasMore); setPartialErrors(result.errors); setPartialSyncing([]); setLoaded(true)
    } catch (caught) { if (token === sequence.current) setError(message(caught)) }
    finally {
      pageLock.current = false
      // The first page of the current generation has settled; later renders can
      // re-enable the optional Junk side channel.
      if (token === sequence.current) { junkHold.current = false; setLoading(false); setPartialSyncing([]) }
      if (pendingPage.current) { pendingPage.current = false; void loadPage(sequence.current) }
    }
  }
  async function refreshAggregate() {
    // Manual pull/header refresh rebuilds the engine. Every old timer, in-flight
    // retry outcome and Junk round is abandoned before the new token exists.
    sourceRetry?.reset()
    retryBusy.current = 0
    pendingPage.current = false
    // Set the synchronous hold before React can run the Junk effect for this
    // commit; junkReady still reflects the previous render until loading flips.
    junkHold.current = true
    junkScanToken.current++
    junkScanned.current.clear()
    engine.current?.dispose()
    const token = ++sequence.current
    actionActivity.current.beginRefresh()
    backfillPages.current=0; prefetchCount.current=0; prefetching.current=false; prefetchedKeys.current.clear(); setPrefetchRevision(0)
    setError(''); setPartialErrors([]); setPartialSyncing([]); setHasMore(false); setLoaded(false)
    if (preview) { junkHold.current = false; setItems(!setupPreview && previewScreen !== 'empty' ? sampleItems : []); setLoaded(true); if (previewScreen === 'error') setError('示例账户暂时无法同步。已有邮件仍然可读，请稍后重试。'); return }
    setLoading(true)
    engine.current = new AggregateInboxEngine(selectedSources, mode, 20)
    // Navigation is already mounted. Keep the first offline snapshot behind the
    // single shared initialization so moving startup work cannot cause a miss.
    await initializeMailCache()
    if(token!==sequence.current||!activeView.current)return
    const allowed=new Set(selectedSources.map(source=>source.id))
    let scopes:string[]=[]
    try{scopes=selectedSources.map(source=>source.cacheScope?.()||'').filter(Boolean)}catch{}
    const cached=(await cachedUnifiedHeaders(scopes,CACHE_FIRST_SCREEN)).filter(item=>allowed.has(item.sourceId))
    if(token!==sequence.current)return
    setItems(old => actionActivity.current.hydrate(old, cached, allowed))
    if (!selectedSources.length) { junkHold.current = false; setLoaded(true); setLoading(false); return }
    void loadPage(token)
  }
  retryHandler.current = async sourceIds => {
    const token = sequence.current
    const activeEngine = engine.current
    if (!sourceRetry?.isReady() || !activeEngine || preview) return null
    // The scheduler already paused on these conditions, but re-check at fire time:
    // a reader/sidebar/pending action may have opened between timer arm and run.
    if (!foregroundRef.current || loading || activeMail || sidebar || searching || modalBusyRef.current !== 0) return null
    if (pageLock.current || retryBusy.current !== 0 || actionActivity.current.confirming() || actionActivity.current.anyPending() || actionActivity.current.anyPreparing()) return null
    retryBusy.current = token
    try {
      const result = await activeEngine.retryFailed(sourceIds, progress => {
        if (token !== sequence.current || engine.current !== activeEngine || !activeView.current) return
        setItems(old => actionActivity.current.project(mergeHeaderRows(old, progress.items, progress.removedKeys || [])))
        setHasMore(progress.hasMore); setPartialErrors(progress.errors); setPartialSyncing(progress.syncing); setLoaded(true)
      })
      if (!result || token !== sequence.current || engine.current !== activeEngine || !activeView.current) return null
      setItems(old => actionActivity.current.project(mergeHeaderRows(old, result.items, result.removedKeys || [])))
      setHasMore(result.hasMore); setPartialErrors(result.errors); setPartialSyncing([]); setLoaded(true)
      return { attempted: result.attempted, errors: result.errors }
    } finally {
      // An older retry must not clear a newer generation's lock.
      if (retryBusy.current === token) retryBusy.current = 0
      if (token === sequence.current && pendingPage.current) { pendingPage.current = false; void loadPage(sequence.current) }
    }
  }
  function updateJunk(previousKey: string, updated: UnifiedMail) {
    setJunkByAccount(old => {
      let changed = false
      const next: Record<string, UnifiedMail[]> = {}
      for (const accountId of Object.keys(old)) {
        const rows = old[accountId]
        next[accountId] = rows.map(row => {
          if (row.key !== previousKey) return row
          changed = true
          return updated
        })
      }
      return changed ? next : old
    })
  }
  function removeJunk(key: string) {
    setJunkByAccount(old => {
      let changed = false
      const next: Record<string, UnifiedMail[]> = {}
      for (const accountId of Object.keys(old)) {
        const rows = old[accountId]
        const filtered = rows.filter(row => row.key !== key)
        if (filtered.length !== rows.length) changed = true
        next[accountId] = filtered
      }
      return changed ? next : old
    })
  }
  function updateUnified(updated: UnifiedMail, previousKey = updated.key, retainFiltered = false) {
    actionActivity.current.readerUpdated(previousKey)
    setItems(old => actionActivity.current.project(applyInboxUpdate(old, updated, currentMode.current, previousKey, retainFiltered)))
    updateJunk(previousKey, updated)
  }
  function removeUnified(key: string, scope = actionActivity.current.scope(key)) {
    actionActivity.current.commitRemoval(key, scope)
    if (scope !== actionActivity.current.scope(key)) return
    setItems(old => scope === actionActivity.current.scope(key) ? old.filter(item => item.key !== key) : old)
    setCachedMatches(old => scope === actionActivity.current.scope(key) ? old.filter(item => item.key !== key) : old)
    removeJunk(key)
  }
  function dismissActionProblem(key: string) { const scope = actionActivity.current.scope(key); setActionProblems(old => old.filter(problem => problem.item.key !== key || problem.scope !== scope)) }
  function reportActionProblem(item: UnifiedMail, text: string, scope = actionActivity.current.scope(item.key)) { setActionProblems(old => [...old.filter(problem => problem.item.key !== item.key || problem.scope !== scope), { item, message: text, scope }]) }
  function showActionNotice(message: string) { setActionNotice({ id: ++noticeSequence.current, message }) }
  async function runInboxAction(item: UnifiedMail, kind: InboxAction, fromDetail = false) {
    if (!activeView.current || actionActivity.current.claimed(item.key) || actionActivity.current.confirming()) return
    const capability = inboxActionCapabilities(item, accounts)
    if (capability.reason) { reportActionProblem(item, capability.reason); if (fromDetail) await Dialog.alert({ title: '邮件操作不可用', message: capability.reason, buttonLabel: '知道了' }); return }
    const scope = actionActivity.current.scope(item.key), gate = actionGateFor(scope), searchAtSubmit = currentQuery.current
    const sameAccount = () => {
      if (scope !== actionActivity.current.scope(item.key)) return false
      if (preview) return true
      try { return scope === (item.sourceKind === 'seek' ? seekCacheScope(getKey()) : externalMailService.cacheScope(item.accountId!)) } catch { return false }
    }
    if (!sameAccount()) { reportActionProblem(item, '账户状态已变化，请刷新后再操作。'); return }
    if (gate.locked(item.key) || actionActivity.current.uncertain(item.key)) { reportActionProblem(item, '上一操作结果待核对，请先检查原连接服务商记录，再显式解锁。'); return }
    const seekArchive = kind === 'complete' && item.sourceKind === 'seek'
    if (!actionActivity.current.claim(item.key, kind === 'delete')) return
    if (seekArchive) actionActivity.current.prepare(item.key)
    dismissActionProblem(item.key); setActionNotice(null); setActionRevision(value => value + 1)
    try {
      if (kind === 'delete') {
        if (!await Dialog.confirm({ title: '删除这封邮件？', message: `${item.subject || '（无主题）'}\n\n${preview ? '仅移除合成的离线示例，不会修改任何服务器邮件。' : capability.deleteMessage}`,  confirmLabel: item.sourceKind === 'seek' ? '继续' : '移入垃圾箱', cancelLabel: '取消' })) return
        if (item.sourceKind === 'seek' && !await Dialog.confirm({ title: '最后确认删除', message: preview ? '仅删除本次界面的合成示例。不会连接真实服务器。' : 'Seek Mail 的删除接口可能不可恢复。请确认不再需要这封邮件。', confirmLabel: '删除邮件', cancelLabel: '取消' })) return
      }
      if (!activeView.current) return
      if (!sameAccount()) throw new InboxActionError('账户已变化，未提交本次操作。')
      // Only this callback may hide the row. Seek preparation/creation confirmation
      // keeps the canonical and visible row until the gate is ready to move.
      const submitPreparedAction = () => {
        if (!activeView.current || !sameAccount()) throw new InboxActionError('账户或页面已变化，未提交本次移动。')
        if (!actionActivity.current.submit(item.key)) throw new InboxActionError('此邮件的操作状态已变化，请刷新。')
        actionActivity.current.stage(item.key, kind === 'delete' || capability.completeRemoves ? 'remove' : 'read')
        setActionRevision(value => value + 1)
        if (fromDetail) setActiveMail(current => current?.key === item.key ? null : current)
      }
      const confirmCreateSeekArchive = async () => {
        if (!activeView.current || !sameAccount() || (!preview && (!foregroundRef.current || modalBusyRef.current !== 0)) || !actionActivity.current.beginConfirmation(item.key)) return false
        setActionRevision(value => value + 1)
        try { return await Dialog.confirm({ title: '创建“归档”文件夹？', message: preview ? '仅在离线示例中模拟创建并归档，不会连接真实服务器。取消后示例邮件保留。' : '当前 Seek 账户没有名为“归档”的自定义文件夹。创建后会将这封邮件移入其中，保留已读和星标状态；这不是服务端 archived 状态。', confirmLabel: '创建并归档', cancelLabel: '取消' }) }
        finally { actionActivity.current.endConfirmation(item.key, scope); if (activeView.current) setActionRevision(value => value + 1) }
      }
      if (!seekArchive) submitPreparedAction()
      if (preview) {
        if (seekArchive) {
          if (!previewArchiveReady.current) { if (!await confirmCreateSeekArchive()) return; previewArchiveReady.current = true }
          submitPreparedAction()
        }
        removeUnified(item.key)
        showActionNotice(kind === 'delete' ? '已移除示例邮件 · 未调用服务器' : '示例邮件已归档 · 未调用服务器')
      } else {
        const result = await gate.run(item, kind, accounts, undefined, { confirmCreateSeekArchive, onPrepared: submitPreparedAction, isCurrent: () => activeView.current && sameAccount() })
        if (result.kind === 'cancelled') return
        // Preserve the ACK in its original scope even if credentials changed.
        if (result.kind === 'removed') actionActivity.current.commitRemoval(item.key, scope)
        else actionActivity.current.commitRead(item.key, scope)
        if (!activeView.current || !sameAccount()) return
        if (result.kind === 'removed') removeUnified(item.key, scope)
        else {
          const updated = { ...seekUnified(result.mail, boxes), accountLabel: item.accountLabel }
          actionActivity.current.commitRead(item.key)
          setItems(old => sameAccount() ? actionActivity.current.project(applyInboxUpdate(old, updated, currentMode.current, item.key)) : old)
          setCachedMatches(old => sameAccount() ? actionActivity.current.project(old) : old)
        }
        showActionNotice(kind === 'delete' ? item.sourceKind === 'seek' ? '邮件已删除' : '已移入垃圾箱' : item.sourceKind === 'seek' ? '已移入“归档”文件夹' : '邮件已归档')
      }
    } catch (caught) {
      if (caught instanceof InboxActionError && caught.uncertain) actionActivity.current.markUncertain(item.key, scope)
      if (activeView.current) {
        if (sameAccount()) {
          const eligible = () => sameAccount() && currentSources.current.has(item.sourceId)
          setItems(old => actionActivity.current.project(actionActivity.current.recover(old, item, eligible())))
          // Body-only cached search hits may have no header-text match. Restore
          // only to the same query, never inject a stale hit into a different search.
          if (searchAtSubmit.trim() && currentQuery.current === searchAtSubmit) setCachedMatches(old => actionActivity.current.project(actionActivity.current.recover(old, item, eligible() && currentQuery.current === searchAtSubmit)))
          reportActionProblem(item, caught instanceof InboxActionError ? caught.message : '操作未完成，请先核对服务器记录。')
        } else {
          reportActionProblem(item, caught instanceof InboxActionError ? caught.message : '操作未完成，请先核对服务器记录。', scope)
          setError('账户状态已变化，请到原服务商核对上一操作；可打开对应邮件详情核对并解锁，不会自动重试。')
        }
      }
    } finally {
      actionActivity.current.release(item.key, scope)
      if (activeView.current) setActionRevision(value => value + 1)
    }
  }
  async function unlockInboxAction(item: UnifiedMail) {
    if (actionActivity.current.claimed(item.key) || actionActivity.current.confirming() || actionActivity.current.anyPreparing()) return
    const scope = actionActivity.current.scope(item.key), verificationScope = actionActivity.current.uncertainScope(item.key) || scope, gate = actionGateFor(verificationScope)
    if (!actionActivity.current.claim(item.key, true)) return
    setActionRevision(value => value + 1)
    try {
      if (await Dialog.confirm({ title: '已核对服务商记录？', message: '请先检查“归档”文件夹是否已创建，以及源文件夹、归档或垃圾箱中的邮件，确认上一操作的结果。解锁不会自动重试。', confirmLabel: '已核对，解锁', cancelLabel: '保持锁定' }) && activeView.current && scope === actionActivity.current.scope(item.key) && gate.acknowledge(item.key)) { actionActivity.current.acknowledge(item.key); setActionProblems(old => old.filter(problem => problem.item.key !== item.key)) }
    } finally { actionActivity.current.release(item.key, scope); if (activeView.current) setActionRevision(value => value + 1) }
  }
  function row(item: UnifiedMail, emphasized = false) {
    const capability = inboxActionCapabilities(item, accounts)
    return <SparkMailRow key={item.key} item={item} preview={preview} bimiActive={!preview && foreground && loaded && !loading && !activeMail && !sidebar && modalDepth === 0 && !actionActivity.current.anyPending() && !actionActivity.current.anyPreparing() && !actionActivity.current.confirming()} emphasized={emphasized} inboxListStyle={inboxPreferences.listStyle} busy={actionActivity.current.pending(item.key)} preparing={actionActivity.current.preparing(item.key)} open={() => { if (!actionActivity.current.confirming() && !actionActivity.current.claimed(item.key) && !actionActivity.current.inflight(item.key)) setActiveMail(item) }} actions={{ complete: () => { void runInboxAction(item, 'complete') }, remove: () => { void runInboxAction(item, 'delete') }, completeLabel: capability.completeLabel, reason: capability.reason, disabled: actionActivity.current.inflight(item.key) || actionActivity.current.claimed(item.key) || actionActivity.current.confirming() || inboxActionLocked(item.key) }} listRowInsets={0} listRowSeparator="hidden" />
  }
  function changeInboxPreferences(next: InboxPreferences) {
    if (!preview) saveInboxPreferences(next)
    setInboxPreferences(next)
  }
  function settingsView(previewPage: 'home' | 'home-bottom' | 'inbox' | 'appearance' | 'reading' = 'home') {
    return <SparkSettings onClearImageTrust={() => { if (preview) return ''; try { clearSenderImageTrust(); return '' } catch (error) { return error instanceof Error ? error.message : '图片许可未能清除。' } }} connected={connected} boxes={boxes} accounts={accounts} onChange={next => { setBoxes(next || []); setConnected(next !== null); setSourceFilter('all'); setItems([]) }} onAccountsChanged={reloadAccounts} preview={preview} appearance={effectiveAppearance} richHtml={reading.rich} remoteImages={reading.remoteImages} onReadingChange={(rich, remoteImages, persist = true) => { if (!preview && persist) saveReadingPreferences({ rich, remoteImages }); setReading({ rich, remoteImages }) }} inboxPreferences={inboxPreferences} onInboxPreferencesChange={changeInboxPreferences} previewPage={previewPage} />
  }
  async function settings() {
    beginModal(); setSidebar(false)
    try { await Navigation.present(settingsView()) }
    finally {
      if(!preview&&activeView.current)void refreshAggregate()
      endModal()
    }
  }
  async function addAccount() {
    beginModal(); setSidebar(false)
    try { await Navigation.present(preview ? <PreviewAccounts /> : <ExternalAccountsView onAccountsChanged={reloadAccounts} />) }
    finally { endModal() }
  }
  async function presentFolderSource(id: string) {
    if (!activeView.current) return
    const box = boxes.find(value => `seek:${value.id}` === id)
    if (box) { await Navigation.present(<ClassicApp preview={preview} appearance={effectiveAppearance} initialMailboxId={box.id} initialMailboxes={boxes} folderOnly />); return }
    const account = accounts.find(value => `external:${value.id}` === id)
    if (account && !preview) { await Navigation.present(<ExternalInboxView account={account} showClose appearance={effectiveAppearance} />); return }
    throw new Error('邮箱账户已不可用。')
  }
  async function openFolders() {
    if (modalBusyRef.current || !activeView.current) return
    beginModal(); setSidebar(false); setSidebarNotice('')
    let visited = false
    try {
      // An exact source opens directly; "all" never silently picks the first account.
      const target = accountOptions.find(option => option.id === sourceFilter) || (sourceFilter === 'all' && accountOptions.length === 1 ? accountOptions[0] : undefined)
      const id = target?.id || await Navigation.present<string | undefined>(<FolderAccountChooser options={accountOptions} appearance={effectiveAppearance} />)
      // Selection dismisses before opening a mailbox: never stack two folder modals.
      if (activeView.current && typeof id === 'string' && accountOptions.some(option => option.id === id)) { await presentFolderSource(id); visited = true }
    } catch { if (activeView.current) { setSidebarNotice('暂时无法打开邮箱文件夹，请重新选择账户后重试。'); setSidebar(true) } }
    finally { endModal(); if (visited && !preview && activeView.current) void refreshAggregate() }
  }
  async function openTool(kind: 'classic' | 'unread' | 'management') {
    beginModal(); setSidebar(false)
    try {
      if (kind === 'classic') await Navigation.present(<ClassicApp preview={preview} setupPreview={setupPreview} appearance={effectiveAppearance} initialMailboxes={boxes} folderOnly />)
      else await Navigation.present(<ToolPage kind={kind} boxes={boxes} preview={preview} refresh={refreshAggregate} setBoxes={setBoxes} />)
    } finally { endModal(); if (kind !== 'management' && !preview && activeView.current) void refreshAggregate() }
  }
  async function openAssistant() {
    if (modalBusyRef.current || !activeView.current) return
    beginModal(); setSidebar(false)
    const revision = actionScopeRevision, filter = sourceFilter
    try {
      // The assistant owns all connected accounts, independently of the inbox's sidebar filter.
      // Merely opening it does not call AI, fetch mail, or grant a model a write port.
      const source = preview ? null : new MailChatSource({ items, boxes, accounts, sourceFilter: 'all' })
      const current = () => activeView.current && chatHost.current.actionScopeRevision === revision && chatHost.current.sourceFilter === filter && (!source || source.current())
      const executor = new MailChatActionExecutor()
      const allSourceIDs = [...boxes.map(box => `seek:${box.id}`), ...accounts.map(account => `external:${account.id}`)]
      const changed = (ids: string[]) => { if (!source || !source.refreshAfterOwnMutation(ids)) throw new Error('邮件操作后账户身份已变化，请到原服务商核对结果。') }
      const runAction = async (action: MailChatPendingAction, alive: () => boolean): Promise<MailChatActionOutcome> => {
        if (!source || !alive()) return { text: '账户或邮件状态已变化，未提交操作。请重新打开助理。', consumed: true }
        if (!await confirmMailChatAction(action)) return { text: '已取消，未通过助理提交任何邮件修改。', consumed: false }
        if (!alive()) return { text: '确认期间账户或邮件状态发生变化，未提交操作。', consumed: true }
        if (action.kind === 'compose') {
          await compose()
          changed(allSourceIDs)
          return { text: '已返回 AI 助理。写信是否发送，以编辑器提示和服务商记录为准；助理没有自动发送。', consumed: true, invalidateReferences: true }
        }
        if (action.kind === 'folders' || action.kind === 'manage') {
          if (action.kind === 'manage') await Navigation.present(<ToolPage kind="management" boxes={boxes} preview={preview} refresh={refreshAggregate} setBoxes={setBoxes} />)
          else {
            const id = accountOptions.length === 1 ? accountOptions[0].id : await Navigation.present<string | undefined>(<FolderAccountChooser options={accountOptions} appearance={effectiveAppearance} />)
            if (typeof id !== 'string') return { text: '已取消选择邮箱，未执行操作。', consumed: false }
            if (!alive() || !accountOptions.some(option => option.id === id)) return { text: '邮箱已变化，未打开目录。', consumed: true }
            await presentFolderSource(id)
          }
          changed(allSourceIDs)
          return { text: '已返回 AI 助理。目录或设置修改以原生页面结果为准；请重新搜索获取最新邮件来源。', consumed: true, invalidateReferences: true }
        }
        if (action.kind === 'reply' || action.kind === 'forward') {
          if (action.references.length !== 1) return { text: '请明确指定一封邮件再回复或转发。', consumed: true }
          const item = action.references[0].item
          const box = boxes.find(value => value.id === item.mailboxId)
          const account = accounts.find(value => value.id === item.accountId)
          if (item.sourceKind === 'seek' ? !box || box.sendDisabled : !account || account.readOnly) return { text: '此来源没有可用的发信权限，未打开编辑器。', consumed: true }
          const content = await source.readFull(item, alive)
          if (!alive()) return { text: '邮件状态已变化，未打开编辑器。', consumed: true }
          const draft = readerDraft(action.kind, content.mail, content.plainText)
          if (item.sourceKind === 'seek') await Navigation.present({ element: <Composer boxes={boxes} initialMailbox={box!.id} initialDraft={draft} />, isModalInPresentation: true })
          else await Navigation.present({ element: <ExternalComposerView account={account!} initialDraft={draft} />, isModalInPresentation: true })
          changed(allSourceIDs)
          return { text: '已从编辑器返回。助理没有自动发送；发送结果以编辑器和服务商记录为准。', consumed: true, invalidateReferences: true }
        }
        const result = await executor.run(action, accounts, {
          current: alive, changed,
          confirmCreateSeekArchive: () => Dialog.confirm({ title: '创建“归档”文件夹？', message: '当前 Seek 账户缺少“归档”文件夹。创建后仅移动本次明确列出的邮件，保留已读与星标；取消则不创建也不归档。', confirmLabel: '创建并归档', cancelLabel: '取消' }),
          chooseSeekFolder: async item => {
            const folders = await listFolders()
            if (!alive()) return undefined
            const selected = await Navigation.present<{ id: number | null } | undefined>(<MailChatSeekFolderChooser folders={folders} />)
            if (!selected || !alive()) return undefined
            const destination = selected.id === null ? '收件箱' : folders.find(folder => folder.id === selected.id)?.name
            if (!destination) return undefined
            const confirmed = await Dialog.confirm({ title: '确认移动目标', message: `仅移动这封邮件：${item.subject.slice(0, 200)}\n账户：${item.accountLabel.slice(0, 160)}\n目标：${destination.slice(0, 160)}\n不会修改正文或发送邮件。`, confirmLabel: '移动到此处', cancelLabel: '取消' })
            return confirmed && alive() ? selected.id : undefined
          },
        })
        return { ...result, invalidateReferences: result.consumed }
      }
      await Navigation.present({ element: <MailChatAssistant preview={preview} appearance={effectiveAppearance} current={current} source={source ? { scope: '全部已连接邮箱', lookup: (plan, alive) => source.lookup(plan, alive), read: (item, alive) => source.read(item, alive) } : undefined} onAction={source ? runAction : undefined} onOpenMail={source ? (reference, alive) => Navigation.present(<MailChatReader reference={reference} current={alive} appearance={effectiveAppearance} read={(reading, force) => source.readFull(reference.item, reading, force)} />) : undefined} />, isModalInPresentation: !preview })
    } finally { endModal(); if (!preview && activeView.current) void refreshAggregate() }
  }
  async function compose() {
    beginModal()
    try {
      const seekSenders = boxes.filter(box => !box.sendDisabled)
      const externalSenders = accounts.filter(account => !account.readOnly)
      if (seekSenders.length === 1 && !externalSenders.length) await Navigation.present({ element: <Composer boxes={boxes} initialMailbox={seekSenders[0].id} preview={preview} />, isModalInPresentation: !preview })
      else if (!seekSenders.length && externalSenders.length === 1 && !preview) await Navigation.present({ element: <ExternalComposerView account={externalSenders[0]} />, isModalInPresentation: true })
      else await Navigation.present(<UnifiedComposeChooser boxes={boxes} accounts={accounts} preview={preview} />)
    } finally { endModal() }
  }
  // Cache the row descriptions too: memoizing only the groups still constructs
  // every row on a reader push. Include actionRevision so claims/locks/spinners
  // never freeze, and boxes/accounts/preview for the callbacks captured by row().
  const groupRows = useMemo(() => groups.map(group => <Section key={group.id} header={<HStack spacing={6} padding={{ top: 8, bottom: 1 }} foregroundStyle={group.emphasized ? spark.priority : spark.secondary}>{group.emphasized ? <Image systemName="star" font="subheadline" /> : null}<Text font="subheadline" fontWeight="regular" textCase="lowercase">{group.title}</Text></HStack>} listSectionMargins={0} listSectionSeparator="hidden">
    {group.items.map(item => row(item, group.emphasized))}
  </Section>), [groups, boxes, accounts, preview, inboxPreferences.listStyle, actionRevision, actionScopeRevision])

  useEffect(() => { activeView.current = true; if (!preview) reloadAccounts(); else if (previewScreen === 'detail') setActiveMail(sampleItems[0]); return () => { activeView.current = false } }, [])
  useEffect(() => {
    if (connected && !preview && !boxes.length) void refreshBoxes()
    return () => { sequence.current++ }
  }, [connected, preview])
  const priorActionScope = useRef(actionScopeRevision)
  useEffect(() => {
    if (priorActionScope.current !== actionScopeRevision) { priorActionScope.current = actionScopeRevision; setItems([]); setCachedMatches([]); setActiveMail(null); setActionNotice(null) }
  }, [actionScopeRevision])
  useEffect(() => { void refreshAggregate(); return () => { sequence.current++;engine.current?.dispose() } }, [scopeKey, mode, connected, preview, setupPreview, actionScopeRevision, notificationPreferences.activation])
  useEffect(() => { if (preview) return; return subscribeMailNotifications(() => setNotificationPreferences(getMailNotificationPreferences())) }, [preview])
  useEffect(() => () => { if (!preview) discardPendingMailNotifications() }, [preview])
  useEffect(() => () => { sourceRetry?.dispose() }, [sourceRetry])
  // A credential/account replacement invalidates Junk rows from the previous scope.
  useEffect(() => {
    if (junkScope.current === actionScopeRevision) return
    junkScope.current = actionScopeRevision
    junkScanned.current.clear()
    junkScanToken.current++
    setJunkByAccount({})
  }, [actionScopeRevision])
  useEffect(() => {
    if (preview) return
    sourceRetry?.note(partialErrors)
  }, [partialErrors, preview, sourceRetry])
  // Strict idle policy: foreground, first page settled, no reader/sidebar/search,
  // no page load and no pending inbox action. setReady(false) clears the timer;
  // due times survive a temporary background/reader transition.
  useEffect(() => {
    if (!sourceRetry) return
    sourceRetry.setReady(!preview && foreground && loaded && !loading && !activeMail && !sidebar && !searching && !error && modalDepth === 0 && !actionActivity.current.confirming() && !actionActivity.current.anyPending() && !actionActivity.current.anyPreparing())
  }, [preview, foreground, loaded, loading, activeMail, sidebar, searching, error, modalDepth, actionRevision, pendingCount, sourceRetry])
  // Junk is an optional side channel. It is read sequentially, one account per
  // round, after the first page settles; failures are swallowed and never become
  // inbox errors, source cursors, unread counts or prefetch work.
  // A failed inbox source (including auth/login) must not trigger another Junk
  // LOGIN. Exclude only that account; healthy accounts still scan.
  const failedExternalSources = useMemo(() => new Set(partialErrors.map(error => error.sourceId)), [partialErrors])
  // Updated during render, before passive effects: a result resolving between
  // a login failure and the next effect cleanup still cannot be published.
  const failedSourceRef = useRef(failedExternalSources); failedSourceRef.current = failedExternalSources
  const junkAccounts = useMemo(() => junkCandidateAccounts(accounts, sourceFilter, failedExternalSources), [accounts, sourceFilter, failedExternalSources])
  const junkReady = !preview && foreground && loaded && !loading && !activeMail && !sidebar && !searching && !error && modalDepth === 0 && !actionActivity.current.confirming() && !actionActivity.current.anyPending() && !actionActivity.current.anyPreparing()
  useEffect(() => {
    // refreshAggregate/loadPage set this synchronously. junkReady still carries
    // the previous render's loading/loaded values in this commit.
    if (!junkReady || !junkAccounts.length || junkHold.current) return
    let cancelled = false
    const token = junkScanToken.current
    const runId = ++junkRun.current
    const sequenceAtStart = sequence.current
    const stale = () => cancelled || token !== junkScanToken.current || sequenceAtStart !== sequence.current || !activeView.current || !foregroundRef.current || modalBusyRef.current !== 0 || actionActivity.current.confirming() || actionActivity.current.anyPending() || actionActivity.current.anyPreparing() || junkHold.current || pageLock.current || retryBusy.current !== 0
    const run = async () => {
      for (const account of junkAccounts) {
        if (stale()) return
        const scanned = junkScanned.current.get(account.id)
        const flight = junkInFlight.current.get(account.id)
        // A completed account stays skipped for this token round. An in-flight
        // account from another run may be joined: the service serializes by
        // scope, so a cancelled old read cannot hide the new round's result.
        if (flight?.runId === runId) continue
        if (scanned?.token === token && !(flight?.token === token && flight.runId !== runId)) continue
        const own: JunkRoundMark = { token, runId }
        junkScanned.current.set(account.id, own)
        junkInFlight.current.set(account.id, own)
        const discard = () => { if (junkScanned.current.get(account.id)?.runId === runId) junkScanned.current.delete(account.id) }
        try {
          const found = await externalMailService.scanJunkCodes(account.id, { isCancelled: stale })
          if (stale()) { discard(); return }
          // A source that just failed login must neither receive nor keep a
          // result from this round; healthy accounts continue scanning.
          if (failedSourceRef.current.has(`external:${account.id}`)) { discard(); continue }
          setJunkByAccount(old => ({ ...old, [account.id]: found.map(mail => junkUnified(account, mail)) }))
        } catch {
          // A missing/unsupported/throttled Junk scan must not affect the inbox.
          // A cancellation or newly failed source did not complete this account,
          // so a later idle round may try again (the service still owns its
          // 2-minute throttle). Other failures stay marked for this round.
          if (stale() || failedSourceRef.current.has(`external:${account.id}`)) discard()
        } finally {
          // Only this run may release its own flight; an old generation must not
          // delete a newer round's marker.
          if (junkInFlight.current.get(account.id)?.runId === runId) junkInFlight.current.delete(account.id)
        }
        await new Promise<void>(resolve => setTimeout(resolve, 0))
      }
    }
    void run()
    return () => { cancelled = true }
  }, [junkReady, junkAccounts, scopeKey, actionScopeRevision, preview, modalDepth, loading, loaded])
  useEffect(()=>{if(preview)return;return subscribeMailCache(()=>setCacheVersion(value=>value+1))},[preview])
  useEffect(()=>{if(preview)return;const listener=(phase:'active'|'inactive'|'background')=>{foregroundRef.current=phase==='active';setForeground(phase==='active');if(phase!=='active')discardPendingMailNotifications()};AppEvents.scenePhase.addListener(listener);return()=>AppEvents.scenePhase.removeListener(listener)},[preview])
  useEffect(()=>{
    if(preview||!query.trim()){setCachedMatches([]);return}
    let cancelled=false
    const timer=setTimeout(()=>{let scopes:string[]=[];try{scopes=selectedSources.map(source=>source.cacheScope?.()||'').filter(Boolean)}catch{};void searchCachedUnifiedHeaders(scopes,query).then(found=>{if(!cancelled)setCachedMatches(found)})},250)
    return()=>{cancelled=true;clearTimeout(timer)}
  },[query,sourceFilter,scopeKey,items.length,activeMail!==null,preview,cacheVersion,actionScopeRevision])
  useEffect(()=>{
    if(preview||!foreground||loading||!loaded||!hasMore||activeMail||sidebar||searching||actionActivity.current.anyPending()||actionActivity.current.anyPreparing()||actionActivity.current.confirming()||partialErrors.length||error||backfillPages.current>=10)return
    const policy=currentMailCachePreferences();if(!policy.enabled||!policy.backfill||!mailCacheStatus().ready)return
    const token=sequence.current
    const timer=setTimeout(()=>{if(token===sequence.current&&activeView.current&&!actionActivity.current.anyPending() && !actionActivity.current.anyPreparing()&&!actionActivity.current.confirming()){backfillPages.current++;void loadPage(token)}},2000)
    return()=>clearTimeout(timer)
  },[foreground,loading,loaded,hasMore,items.length,activeMail!==null,sidebar,searching,partialErrors.length,error,preview,cacheVersion,actionRevision])
  // Local reminder polling is foreground-only, opt-in and paused around every
  // reader/modal/action/error. It does not keep iOS or the script alive in background.
  useEffect(() => {
    if (preview || !notificationPreferences.enabled || !foreground || !loaded || loading || activeMail || sidebar || searching || modalDepth !== 0 || partialErrors.length || error || !selectedSources.length || actionActivity.current.anyPending() || actionActivity.current.anyPreparing() || actionActivity.current.confirming()) return
    const token = sequence.current
    const timer = setTimeout(() => {
      if (activeView.current && foregroundRef.current && token === sequence.current && modalBusyRef.current === 0 && !pageLock.current && retryBusy.current === 0 && !actionActivity.current.anyPending() && !actionActivity.current.anyPreparing() && !actionActivity.current.confirming()) void refreshAggregate()
    }, MAIL_NOTIFICATION_LIMITS.foregroundMs)
    return () => clearTimeout(timer)
  }, [preview, notificationPreferences.enabled, notificationPreferences.activation, foreground, loaded, loading, activeMail, sidebar, searching, modalDepth, partialErrors.length, error, scopeKey, actionRevision, pendingCount])
  // Reader prefetch is strictly idle work: one message per round, three per
  // refresh, only when the user opted into background cache and nothing is busy.
  useEffect(()=>{
    if(preview||!foreground||loading||!loaded||activeMail||sidebar||searching||error||partialErrors.length)return
    if(prefetching.current||prefetchCount.current>=IDLE_PREFETCH_LIMIT||actionActivity.current.anyPending()||actionActivity.current.anyPreparing()||actionActivity.current.confirming())return
    const policy=currentMailCachePreferences();if(!policy.enabled||!policy.backfill||!mailCacheStatus().ready)return
    const target=items.find(item=>item.sourceKind==='external'&&!item.isRead&&!!item.accountId&&!prefetchedKeys.current.has(item.key))
    if(!target?.accountId)return
    const token=sequence.current
    let cancelled=false
    const timer=setTimeout(()=>{
      if(cancelled||token!==sequence.current||!activeView.current||prefetching.current||actionActivity.current.anyPending()||actionActivity.current.anyPreparing()||actionActivity.current.confirming()||prefetchedKeys.current.has(target.key))return
      prefetchedKeys.current.add(target.key); prefetching.current=true; prefetchCount.current++
      const done=()=>{
        prefetching.current=false
        // A cancelled idle read may have aborted before storing anything; release
        // its slot so a later idle round can retry it. A user-opened reader uses
        // an independent flight and is never cancelled by this cleanup.
        if(cancelled){prefetchedKeys.current.delete(target.key);prefetchCount.current=Math.max(0,prefetchCount.current-1)}
        if(token===sequence.current&&activeView.current)setPrefetchRevision(value=>value+1)
      }
      void externalMailService.prefetchForReader(target.accountId!,target.folderId,target.messageId,()=>cancelled||token!==sequence.current||!activeView.current).then(done,done)
    },4000)
    return()=>{cancelled=true;clearTimeout(timer)}
  },[preview,foreground,loading,loaded,activeMail!==null,sidebar,searching,error,partialErrors.length,items,actionRevision,prefetchRevision])

  // Only success fades. Pause under other inbox chrome; the explicit offline notice fixture stays visible.
  useEffect(() => {
    if (!actionNotice || sidebar || activeMail || (preview && previewScreen === 'notice')) return
    const noticeId = actionNotice.id
    const timer = setTimeout(() => { if (activeView.current) setActionNotice(current => current?.id === noticeId ? null : current) }, 5000)
    return () => clearTimeout(timer)
  }, [actionNotice, sidebar, activeMail !== null])

  if (preview && previewScreen.startsWith('settings')) return settingsView(previewScreen === 'settings-bottom' ? 'home-bottom' : previewScreen === 'settings-inbox' ? 'inbox' : previewScreen === 'settings-appearance' ? 'appearance' : previewScreen === 'settings-reading' ? 'reading' : 'home')

  return <NavigationStack preferredColorScheme={effectiveAppearance} tint={spark.blue}>
    <VStack spacing={0} background={spark.background} navigationBarVisibility="hidden" navigationDestination={{ isPresented: activeMail !== null, onChanged: presented => { if (!presented) setActiveMail(null) }, content: activeMail ? <VStack spacing={0} navigationBarVisibility="hidden" frame={{ maxWidth: 'infinity', maxHeight: 'infinity' }}>{detailView(activeMail, boxes, accounts, preview, updateUnified, removeUnified, { back: () => setActiveMail(null), complete: () => { void runInboxAction(activeMail, 'complete', true) }, remove: () => { void runInboxAction(activeMail, 'delete', true) }, busy: actionActivity.current.pending(activeMail.key) || actionActivity.current.preparing(activeMail.key), locked: inboxActionLocked(activeMail.key), unlock: () => { void unlockInboxAction(activeMail) } })}</VStack> : <VStack /> }} overlay={{ alignment: 'top', content: <ZStack alignment="top">{actionNotice && !actionProblem && !sidebar && !activeMail ? <SparkActionNotice message={actionNotice.message} close={() => setActionNotice(null)} /> : null}{sidebar ? <SparkSidebar options={accountOptions} notice={sidebarNotice} previewBottom={preview && previewScreen === 'sidebar-bottom'} sourceId={sourceFilter} mode={mode} chooseSource={id => { setSourceFilter(id); setMode('all'); setQuery(''); setSearching(false); setSidebar(false) }} chooseMode={next => { setMode(next); setQuery(''); setSearching(false); setSidebar(false) }} close={() => setSidebar(false)} settings={() => { void settings() }} addAccount={() => { void addAccount() }} classic={() => { void openTool('classic') }} folders={() => { void openFolders() }} unread={() => { void openTool('unread') }} management={() => { void openTool('management') }} exit={() => dismiss()} /> : null}</ZStack> }}>
      <SparkHeader mode={mode} setMode={setMode} accountLabel={sourceLabel} inboxListStyle={inboxPreferences.listStyle} searching={searching} setSearching={setSearching} query={query} setQuery={setQuery} openSidebar={() => { setSidebarNotice(''); setSidebar(true) }} refresh={refreshAggregate} settings={() => { void settings() }} close={() => dismiss()} loading={loading} />
      {preparingCount > 0 ? <HStack spacing={8} padding={{ horizontal: 18, vertical: 6 }} accessibilityIdentifier="seek-inbox-archive-preparing"><ProgressView /><Text font="caption" foregroundStyle={spark.secondary}>正在准备归档 · 核对“归档”文件夹，尚未移动邮件</Text></HStack> : null}
      {pendingCount > 0 ? <HStack spacing={8} padding={{ horizontal: 18, vertical: 6 }} accessibilityIdentifier="seek-inbox-action-pending"><ProgressView /><Text font="caption" foregroundStyle={spark.secondary}>{`正在处理 ${pendingCount} 封 · 等待服务器确认`}</Text></HStack> : null}
      <List listStyle="plain" scrollContentBackground="hidden" background={spark.background} listRowBackground={<Rectangle foregroundStyle={spark.background} />} contentMargins={{ insets: { top: 0, leading: 0, bottom: sparkChrome.reservedBottom, trailing: 0 }, placement: 'scrollContent' }} listRowSpacing={0} listSectionSpacing={0} scrollIndicator="hidden" refreshable={async () => refreshAggregate()} overlay={{ alignment: 'bottom', content: <SparkFloatingActions mode={mode} setMode={setMode} compose={() => { void compose() }} assistant={() => { void openAssistant() }} /> }}>
        {searching ? <VStack alignment="leading" spacing={2} padding={{ horizontal: 18, top: 8, bottom: 10 }} listRowInsets={0} listRowSeparator="hidden"><Text font="caption" foregroundStyle={spark.secondary}>搜索缓存邮件头及保留的正文 · 不包含尚未回填或未读取的正文</Text><HStack spacing={16}><Button title="Seek 邮箱完整搜索" action={() => { void openTool('classic') }} font="subheadline" foregroundStyle={spark.blue} frame={{ minHeight: 44 }} /><Button title="其他邮箱" action={() => { void addAccount() }} font="subheadline" foregroundStyle={spark.blue} frame={{ minHeight: 44 }} /></HStack></VStack> : null}
        {needsSetup ? <VStack spacing={0} listRowInsets={0} listRowSeparator="hidden"><SparkNotice title="所有邮箱，一个收件箱" detail="连接你的邮箱，在这里查看来自不同账户的邮件。" symbol="tray.2" action={() => { void addAccount() }} actionTitle="添加邮箱账户" /><Button title="连接 Seek Mail API" action={() => { void settings() }} foregroundStyle={spark.blue} frame={{ minHeight: 44 }} /></VStack> : null}
        {accountsError ? <SparkError title="无法读取邮箱账户" detail={accountsError} retry={reloadAccounts} listRowInsets={0} listRowSeparator="hidden" /> : null}
        {partialSyncing.length&&items.length ? <HStack spacing={8} padding={{ horizontal: 18, vertical: 6 }} listRowInsets={0} listRowSeparator="hidden"><ProgressView /><Text font="caption" foregroundStyle={spark.secondary}>正在同步 {[...new Set(partialSyncing.map(item=>item.accountLabel))].join('、')}</Text></HStack> : null}
        {partialErrors.length ? <SparkError title="部分账户同步失败" detail={partialErrors.map(item => `${item.accountLabel}：${item.message}`).join('\n')} retry={refreshAggregate} listRowInsets={0} listRowSeparator="hidden" /> : null}
        {!preview&&mailCacheStatus().error?<SparkError title="本地缓存提示" detail={mailCacheStatus().error} retry={()=>{void refreshAggregate()}} listRowInsets={0} listRowSeparator="hidden"/>:null}
         {error ? <SparkError title="暂时无法同步" detail={error} retry={refreshAggregate} listRowInsets={0} listRowSeparator="hidden" /> : null}
        {loading && !items.length ? <SparkNotice title="正在同步收件箱" detail="邮件将按时间汇集在这里。" busy listRowInsets={0} listRowSeparator="hidden" /> : null}
        {groupRows}
        {loaded && !loading && !visible.length && !pendingCount && !preparingCount && !needsSetup && !partialErrors.length && !error ? <SparkNotice title={query.trim() ? '没有匹配的邮件' : mode === 'unread' ? '未读已清空' : mode === 'starred' ? '还没有星标邮件' : '收件箱已清空'} detail={query.trim() ? '试试其他关键词，或继续加载历史邮件。' : mode === 'starred' ? '在邮件详情中标记星标，重要邮件就会留在这里。' : '下拉刷新，或在侧栏切换邮箱账户。'} symbol={query.trim() ? 'magnifyingglass' : 'tray'} listRowInsets={0} listRowSeparator="hidden" /> : null}
        {hasMore ? <Button action={() => { void loadPage(sequence.current) }} disabled={loading} listRowSeparator="hidden" foregroundStyle={spark.blue} frame={{ minHeight: 48, maxWidth: 'infinity' }}>{loading ? <ProgressView /> : <Text font="subheadline">加载更多邮件</Text>}</Button> : null}
        <Text font="caption2" foregroundStyle={spark.secondary} multilineTextAlignment="center" frame={{ maxWidth: 'infinity' }} padding={{ horizontal: 16, vertical: 15 }} listRowInsets={0} listRowSeparator="hidden">{preview ? '离线界面预览 · 所有邮件均为示例数据' : loading ? '正在同步…' : loaded && !needsSetup ? `已加载 ${items.length} 封${hasMore ? ' · 还有更多' : ''} · ${backfillPages.current>=10?'本轮自动回填已暂停 · 可手动加载更多':'下拉刷新'}` : ''}</Text>
      </List>
      {actionProblem ? <VStack alignment="leading" spacing={5} padding={{ horizontal: 18, vertical: 10 }} background={spark.field}><Text font="subheadline" fontWeight="semibold">{inboxActionLocked(actionProblem.item.key) ? '操作结果待核对' : '操作未完成'}</Text><Text font="caption" foregroundStyle={spark.secondary}>{actionProblem.message}</Text><HStack spacing={16}>{inboxActionLocked(actionProblem.item.key) ? <Button title="已核对，解锁" action={() => { void unlockInboxAction(actionProblem.item) }} frame={{ minHeight: 44 }} /> : null}<Button title={visibleActionProblems.length > 1 ? `关闭提示（还有 ${visibleActionProblems.length - 1} 条）` : '关闭提示'} action={() => dismissActionProblem(actionProblem.item.key)} frame={{ minHeight: 44 }} /></HStack></VStack> : null}
    </VStack>
  </NavigationStack>
}
