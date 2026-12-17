// Spark-style settings surface for Seek Mail.
// This host never reads Keychain, account stores or network. The isolated BIMI
// settings child owns its boolean preference only; preview mode never accesses it.
// Every account and preference value arrives through props, so preview mode stays offline.
// Persistence lives in the host layer (inbox-preferences.ts / reading preferences); this
// file keeps a local mirror so a change made here shows up as soon as the sheet is dismissed.
import { Navigation, NavigationStack, NavigationLink, List, Section, Text, Button, Picker, Toggle, VStack, HStack, Spacer, Image, Rectangle, ScrollViewReader, ScrollViewProxy, useRef, useState, useEffect } from 'scripting'
import type { Mailbox } from './api'
import type { ExternalAccount } from './external-types'
import type { InboxPreferences } from './inbox-preferences'
import { Settings, ClassicApp } from './classic-ui'
import { ManagementHome } from './management'
import { ExternalAccountsView } from './external-ui'
import { spark } from './spark-theme'
import { mailboxDisplayName, getMailboxName } from './mailbox-labels'
import { LocalCacheSettings } from './local-cache-settings'
import { MailLanguageSettings } from './mail-language-settings'
import { MailNotificationSettings } from './mail-notification-settings'
import { IMAGE_PRIVACY_WARNING } from './mail-image-policy'
import { BimiSettingsSection } from './mail-bimi-ui'

export type { InboxPreferences }

export type SparkSettingsProps = {
  connected: boolean
  boxes: Mailbox[]
  accounts: ExternalAccount[]
  preview?: boolean
  appearance?: 'light' | 'dark'
  richHtml: boolean
  remoteImages: boolean
  onClearImageTrust?: () => string
  onChange: (boxes: Mailbox[] | null) => void
  onAccountsChanged: () => void
  // persist=false is a notification from the legacy Settings, which already saved.
  onReadingChange: (rich: boolean, remoteImages: boolean, persist?: boolean) => void
  inboxPreferences: InboxPreferences
  onInboxPreferencesChange: (next: InboxPreferences) => void
  previewPage?: 'home' | 'home-bottom' | 'inbox' | 'appearance' | 'reading' | 'about'
}

// Apply handlers return '' on success or a user-facing message when the host could not save.
type ApplyInbox = (next: InboxPreferences) => string
type ApplyReading = (rich: boolean, remoteImages: boolean) => string

function failureText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : '设置未能保存，请稍后重试。'
}

function header(text: string) {
  return <Text font="footnote" fontWeight="semibold" foregroundStyle={spark.secondary}>{text}</Text>
}
function card() {
  return <Rectangle foregroundStyle={spark.settingsCard} />
}
function ErrorRow({ message }: { message: string }) {
  if (!message) return null
  return <Section><Text font="caption" foregroundStyle={spark.priority} fixedSize={{ horizontal: false, vertical: true }}>{message}</Text></Section>
}
function Row({ symbol, title, detail, tail, chevron = false }: { symbol: string; title: string; detail?: string; tail?: string; chevron?: boolean }) {
  return <HStack alignment="center" spacing={12} padding={{ vertical: 0 }} frame={{ minHeight: 48, maxWidth: 'infinity', alignment: 'leading' }}>
    <Image systemName={symbol} font="body" foregroundStyle={spark.blue} frame={{ width: 26, alignment: 'center' }} accessibilityHidden />
    <VStack alignment="leading" spacing={3} frame={{ maxWidth: 'infinity', alignment: 'leading' }}>
      <Text font="body" foregroundStyle="label" lineLimit={2}>{title}</Text>
      {detail ? <Text font="caption" foregroundStyle={spark.secondary} lineLimit={2} fixedSize={{ horizontal: false, vertical: true }}>{detail}</Text> : null}
    </VStack>
    {tail ? <Text font="subheadline" foregroundStyle={spark.secondary} lineLimit={1}>{tail}</Text> : null}
    {chevron ? <Image systemName="chevron.right" font="caption" foregroundStyle={spark.secondary} accessibilityHidden /> : null}
  </HStack>
}
function RowButton({ symbol, title, detail, tail, chevron, action, disabled = false }: { symbol: string; title: string; detail?: string; tail?: string; chevron?: boolean; action: () => void; disabled?: boolean }) {
  return <Button action={action} buttonStyle="plain" disabled={disabled} accessibilityLabel={title} listRowInsets={{ top: 0, leading: 14, bottom: 0, trailing: 16 }} listRowBackground={card()}><Row symbol={symbol} title={title} detail={detail} tail={tail} chevron={chevron} /></Button>
}
function RowLink({ symbol, title, detail, tail, destination, disabled = false }: { symbol: string; title: string; detail?: string; tail?: string; destination: any; disabled?: boolean }) {
  return <NavigationLink destination={destination} disabled={disabled} listRowInsets={{ top: 0, leading: 14, bottom: 0, trailing: 16 }} listRowBackground={card()}><Row symbol={symbol} title={title} detail={detail} tail={tail} /></NavigationLink>
}

function ReadingPage({ richHtml: initialRich, remoteImages: initialRemote, onReadingChange, onClearImageTrust, preview = false }: { richHtml: boolean; remoteImages: boolean; onReadingChange: ApplyReading; onClearImageTrust?: () => string; preview?: boolean }) {
  const [error, setError] = useState('')
  const [richHtml, setRich] = useState(initialRich)
  const [remoteImages, setRemote] = useState(initialRemote)
  useEffect(() => { setRich(initialRich); setRemote(initialRemote) }, [initialRich, initialRemote])
  // A pushed native destination owns its immediate UI state; only accept a saved pair.
  const readingLock = useRef(false)
  async function update(nextRich: boolean, nextRemote: boolean) {
    if (readingLock.current) return
    readingLock.current = true
    try {
      if (nextRemote && !remoteImages && !await Dialog.confirm({ title: '为所有邮件自动加载图片？', message: IMAGE_PRIVACY_WARNING + '\n建议保持关闭，在阅读器中按次或按发件人许可。', confirmLabel: '开启自动加载', cancelLabel: '保持关闭' })) return
      const failure = onReadingChange(nextRich, nextRemote)
      setError(failure)
      if (!failure) { setRich(nextRich); setRemote(nextRemote) }
    } finally { readingLock.current = false }
  }
  async function clearPermissions() {
    if (!await Dialog.confirm({ title: '清除所有发件人图片许可？', message: '不会删除邮件；全局自动加载开关保持不变。', confirmLabel: '清除许可', cancelLabel: '取消' })) return
    const failure = preview ? '' : onClearImageTrust?.() || ''
    setError(failure)
    if (!failure) await Dialog.alert({ title: '图片许可已清除', message: preview ? '仅离线示例，未访问本地存储。' : '重新打开邮件后生效。' })
  }
  return <List navigationTitle="邮件查看器" navigationBarTitleDisplayMode="inline" tint={spark.blue} listStyle="insetGroup">
    <ErrorRow message={error} />
    <Section footer={<Text font="caption" foregroundStyle={spark.secondary}>富文本在隔离的 WebView 中显示，邮件脚本、表单与嵌入对象禁用；受支持的链接需确认后交给系统。</Text>}>
      <Toggle title="显示邮件富文本" systemImage="doc.richtext" value={richHtml} onChanged={(value: boolean) => update(value, value ? remoteImages : false)} />
      <Toggle title="自动加载远程图片" systemImage="photo" value={remoteImages} onChanged={(value: boolean) => update(richHtml, value)} disabled={!richHtml} />
    </Section>
    <Section header={header('当前偏好')}>
      <Text font="subheadline">{richHtml ? remoteImages ? '富文本 + 自动远程图片' : '富文本 + 不加载远程图片' : '纯文本'}</Text>
      <Text font="caption" foregroundStyle={spark.secondary}>远程图片默认关闭；旧版的隐式开启不会沿用。可在阅读器按次或按发件人许可，发件人许可不代表身份认证。蜂窝、计费与低数据网络暂缓自动加载。开启图片可能暴露网络地址和阅读时间。</Text>
      <Button title="清除发件人图片许可" action={() => { void clearPermissions() }} disabled={!preview && !onClearImageTrust} frame={{ minHeight: 44 }} />
    </Section>
    <BimiSettingsSection preview={preview} />
  </List>
}

function InboxPreferencesPage({ inboxPreferences: initialPreferences, onInboxPreferencesChange }: { inboxPreferences: InboxPreferences; onInboxPreferencesChange: ApplyInbox }) {
  const [error, setError] = useState('')
  const [inboxPreferences, setPreferences] = useState(initialPreferences)
  useEffect(() => { setPreferences(initialPreferences) }, [initialPreferences])
  function change(next: Partial<InboxPreferences>) {
    const merged = { ...inboxPreferences, ...next }
    const failure = onInboxPreferencesChange(merged)
    setError(failure)
    if (!failure) setPreferences(merged)
  }
  return <List navigationTitle="收件箱" navigationBarTitleDisplayMode="inline" tint={spark.blue} listStyle="insetGroup">
    <ErrorRow message={error} />
    <Section footer={<Text font="caption" foregroundStyle={spark.secondary}>只改变本机列表的显示方式，不会修改服务器上的邮件、已读状态或星标。</Text>}>
      <Toggle title="显示发件人头像" systemImage="person.crop.circle" value={inboxPreferences.listStyle === 'avatars'} onChanged={(value: boolean) => change({ listStyle: value ? 'avatars' : 'simple' })} />
      <Toggle title="星标邮件优先显示" systemImage="star" value={inboxPreferences.emphasizeStars} onChanged={(value: boolean) => change({ emphasizeStars: value })} />
    </Section>
    <Section header={header('说明')}>
      <Text font="subheadline">{inboxPreferences.listStyle === 'avatars' ? '列表优先显示发现的 BIMI 域名 Logo，无记录或查询失败时显示首字母；Logo 不代表邮件身份已验证。' : '列表只保留文字与时间，一屏能读到更多邮件。'}</Text>
      <Text font="caption" foregroundStyle={spark.secondary}>开启星标优先后，星标邮件会排在全部邮件列表的前部，其余邮件仍按时间排列；不会筛选或隐藏任何邮件。</Text>
    </Section>
  </List>
}

function AppearancePage({ inboxPreferences: initialPreferences, onInboxPreferencesChange }: { inboxPreferences: InboxPreferences; onInboxPreferencesChange: ApplyInbox }) {
  const [error, setError] = useState('')
  const [inboxPreferences, setPreferences] = useState(initialPreferences)
  useEffect(() => { setPreferences(initialPreferences) }, [initialPreferences])
  function changeAppearance(value: string) {
    if (value !== 'system' && value !== 'light' && value !== 'dark') return
    const next: InboxPreferences = { ...inboxPreferences, appearance: value }
    const failure = onInboxPreferencesChange(next)
    setError(failure)
    if (!failure) setPreferences(next)
  }
  return <List navigationTitle="外观" navigationBarTitleDisplayMode="inline" tint={spark.blue} listStyle="insetGroup">
    <ErrorRow message={error} />
    <Section header={header('主题')} footer={<Text font="caption" foregroundStyle={spark.secondary}>跟随系统时使用 iOS 的浅色与深色外观；单独选择只在 Seek Mail 内生效。</Text>}>
      <Picker title="外观" labelsHidden value={inboxPreferences.appearance} pickerStyle="inline" onChanged={changeAppearance}>
        <Text tag="system">跟随系统</Text>
        <Text tag="light">浅色</Text>
        <Text tag="dark">深色</Text>
      </Picker>
    </Section>
  </List>
}

function FeatureNotesPage() {
  return <List navigationTitle="功能说明" navigationBarTitleDisplayMode="inline" tint={spark.blue} listStyle="insetGroup">
    <Section header={header('已支持')}>
      <Text font="subheadline">聚合收件箱：Seek Mail 邮箱与其他 IMAP / 微软 OAuth 邮箱可以放在同一个列表里查看。</Text>
      <Text font="subheadline">按需读取：打开邮件时才取正文与附件列表，列表只用邮件头信息。</Text>
      <Text font="subheadline">隔离阅读：富文本在隔离 WebView 中显示，脚本、表单与链接跳转被禁用。</Text>
      <Text font="subheadline">写操作需要权限：标记已读、星标与发送取决于账户授权，只读账户不会出现在发件人选择里。</Text>
      <Text font="subheadline">翻译与写作：系统双语翻译、选段释义、纠错与润色；端侧写作需设备模型可用。自配 AI 每次确认后才发送选定文字，结果不自动应用或发信。</Text>
      <Text font="subheadline">长邮件可按需生成端侧摘要，不可用时没有云端回退。</Text>
      <Text font="subheadline">BIMI：自动发现精确发件域名发布的默认 Logo，用于头像列表及阅读页；不显示认证勾，不替代邮件身份与证书验证。</Text>
      <Text font="subheadline">本机通知：开启后，前台同步发现新未读邮件时在本机提示；首次观察只以现有邮件头建立基线，不补发旧邮件。通知不改邮箱状态，也不含邮件内容。</Text>
    </Section>
    <Section header={header('暂不支持')} footer={<Text font="caption" foregroundStyle={spark.secondary}>没有把未实现的能力做成看起来可用的开关，避免让你误以为功能已经存在。</Text>}>
      <Text font="subheadline">后台与远程推送：只在前台运行、脚本同步时检查新邮件；退出脚本后不会继续收取。需要退出后仍收到通知时，要另行部署服务器并完成绑定，未配置前不宣称已启用。</Text>
      <Text font="subheadline">草稿：关闭撰写页后不会保存草稿，也不跨设备同步。</Text>
      <Text font="subheadline">没有自动分类、自动回复或云端批量扫描；翻译和写作只在你主动打开工作台后处理。</Text>
      <Text font="subheadline">本地缓存：开启后，邮件头与按策略保留的正文使用加密 SQLite 存储，FTS5 搜索索引只存在内存。可在“同步与本地缓存”调整容量与保留天数。IMAP 当前打开正文仍读取整封 MIME，尚未做到附件分部懒下载。</Text>
      <Text font="subheadline">订阅与会员：没有 Spark 式订阅、PLUS / PRO 付费墙或试用倒计时。</Text>
    </Section>
  </List>
}

function AboutPage() {
  return <List navigationTitle="关于" navigationBarTitleDisplayMode="inline" tint={spark.blue} listStyle="insetGroup">
    <Section>
      <VStack alignment="leading" spacing={5} padding={{ vertical: 10 }}>
        <Text font="title2" fontWeight="bold">Seek Mail</Text>
        <Text font="subheadline" foregroundStyle={spark.secondary}>独立的邮件客户端，运行在 Scripting 中。</Text>
      </VStack>
    </Section>
    <Section header={header('数据')}>
      <Text font="subheadline">凭据与缓存加密密钥保存在本机 Keychain，设置页不回显已有凭据。可用本地加密缓存离线副本，容量与保留策略可调；缓存失败不会改用明文存储。</Text>
    </Section>
    <Section header={header('与 Spark 的关系')} footer={<Text font="caption" foregroundStyle={spark.secondary}>界面布局参考了 Spark 的设置页，但代码、账户与数据完全独立，与 Readdle 或 Spark 没有任何关联。</Text>}>
      <Text font="subheadline">这里没有 Spark 的订阅、PLUS / PRO 权益，也没有试用期；所有入口都按本客户端真实能力显示。</Text>
    </Section>
  </List>
}

// Account overview uses only supplied metadata. Provider credentials are read only
// after the user explicitly opens the existing external-account manager.
function AccountsPanel({ boxes, accounts: initialAccounts, preview, onExternalChanged }: { boxes: Mailbox[]; accounts: ExternalAccount[]; preview: boolean; onExternalChanged: (next: ExternalAccount[]) => void }) {
  const dismiss = Navigation.useDismiss()
  const [accounts, setAccounts] = useState(initialAccounts)
  async function manageExternal() {
    if (preview) return
    await Navigation.present(<ExternalAccountsView onAccountsChanged={next => { setAccounts(next); onExternalChanged(next) }} />)
  }
  return <NavigationStack><List navigationTitle="邮箱账户" navigationBarTitleDisplayMode="inline" tint={spark.blue} listStyle="insetGroup" toolbar={{ cancellationAction: <Button title="关闭" action={() => dismiss()} foregroundStyle={spark.blue} /> }}>
    <Section header={header('Seek Mail')}>
      {boxes.length ? boxes.map(box => { const name = mailboxDisplayName(box); return <VStack key={String(box.id)} alignment="leading" spacing={3} padding={{ vertical: 6 }}><Text font="body" foregroundStyle="label">{name}</Text>{name !== box.address ? <Text font="caption" foregroundStyle={spark.secondary}>{box.address}</Text> : null}</VStack> }) : <Text font="subheadline" foregroundStyle={spark.secondary}>尚未连接 Seek Mail 邮箱。</Text>}
    </Section>
    <Section header={header('其他邮箱')}>
      {accounts.length ? accounts.map(account => <VStack key={account.id} alignment="leading" spacing={3} padding={{ vertical: 6 }}><Text font="body" foregroundStyle="label">{account.name || account.address}</Text><Text font="caption" foregroundStyle={spark.secondary}>{account.address}</Text></VStack>) : <Text font="subheadline" foregroundStyle={spark.secondary}>尚未连接其他邮箱。</Text>}
    </Section>
    <Section><Button title="添加与管理其他邮箱" action={() => { void manageExternal() }} disabled={preview} frame={{ minHeight: 44 }} /><Text font="caption" foregroundStyle={spark.secondary}>Seek 邮箱的连接与权限请返回设置首页管理。</Text></Section>
    {preview ? <Section><Text font="caption" foregroundStyle={spark.secondary}>界面预览：以上为合成账户，不会读取 Keychain，也不会连接邮件服务器。</Text></Section> : null}
  </List></NavigationStack>
}

export function SparkSettings({ connected, boxes, accounts, preview = false, appearance, richHtml, remoteImages, onClearImageTrust, onChange, onAccountsChanged, onReadingChange, inboxPreferences, onInboxPreferencesChange, previewPage = 'home' }: SparkSettingsProps) {
  const close = Navigation.useDismiss()
  const [error, setError] = useState('')
  // Local mirrors keep this sheet in sync right after a change, before the host re-renders.
  const [preferences, setPreferences] = useState(inboxPreferences)
  const [reading, setReading] = useState({ rich: richHtml, remote: remoteImages })
  const [isConnected, setConnected] = useState(connected)
  const [currentBoxes, setBoxes] = useState(boxes)
  const [currentAccounts, setAccounts] = useState(accounts)
  const scrollProxy = useRef<ScrollViewProxy>()
  useEffect(() => {
    if (!preview || previewPage !== 'home-bottom') return
    const timer = setTimeout(() => scrollProxy.current?.scrollTo('settings-security', 'bottom'), 500)
    return () => clearTimeout(timer)
  }, [preview, previewPage])
  useEffect(() => { setConnected(connected); setBoxes(boxes) }, [connected, boxes])
  useEffect(() => { setAccounts(accounts) }, [accounts])
  function changedBoxes(next: Mailbox[] | null) { onChange(next); setBoxes(next || []); setConnected(next !== null) }
  useEffect(() => { setPreferences(inboxPreferences) }, [inboxPreferences])
  useEffect(() => { setReading({ rich: richHtml, remote: remoteImages }) }, [richHtml, remoteImages])
  // Save first; only mirror locally once the host reported success.
  const applyInbox: ApplyInbox = next => {
    try { onInboxPreferencesChange(next); setPreferences(next); setError(''); return '' }
    catch (e) { const text = failureText(e); setError(text); return text }
  }
  const applyReading: ApplyReading = (rich, remote) => {
    try { onReadingChange(rich, remote); setReading({ rich, remote }); setError(''); return '' }
    catch (e) { const text = failureText(e); setError(text); return text }
  }

  const shownBoxes = currentBoxes
  const shownAccounts = currentAccounts
  const firstBox = shownBoxes[0]
  const firstAccount = shownAccounts[0]
  const firstLine = [firstBox ? getMailboxName(firstBox) : undefined, firstBox?.address || firstAccount?.address].filter(Boolean).join(' · ')
  const sourceLine = [shownBoxes.length ? `Seek Mail ${shownBoxes.length}` : '', shownAccounts.length ? `其他邮箱 ${shownAccounts.length}` : ''].filter(Boolean).join(' · ') || '尚未连接邮箱账户'
  const themeLabel = preferences.appearance === 'system' ? '跟随系统' : preferences.appearance === 'light' ? '浅色' : '深色'
  const colorScheme = preferences.appearance === 'system' ? (preview ? appearance : undefined) : preferences.appearance

  async function openAccounts() {
    await Navigation.present(<AccountsPanel boxes={shownBoxes} accounts={shownAccounts} preview={preview} onExternalChanged={next => { setAccounts(next); onAccountsChanged() }} />)
  }
  async function openSettings() {
    await Navigation.present(<Settings connected={isConnected} onChange={changedBoxes} preview={preview} richHtml={reading.rich} remoteImages={reading.remote} onReadingChange={(rich, remote) => { onReadingChange(rich, remote, false); setReading({ rich, remote }) }} />)
  }
  async function openClassic() {
    await Navigation.present(<ClassicApp preview={preview} appearance={colorScheme} />)
  }

  // Preview entry points so a single page can be rendered without the home screen.
  if (preview && previewPage === 'reading') return <NavigationStack preferredColorScheme={colorScheme} tint={spark.blue}><ReadingPage richHtml={reading.rich} remoteImages={reading.remote} onReadingChange={applyReading} onClearImageTrust={onClearImageTrust} preview={preview} /></NavigationStack>
  if (preview && previewPage === 'inbox') return <NavigationStack preferredColorScheme={colorScheme} tint={spark.blue}><InboxPreferencesPage inboxPreferences={preferences} onInboxPreferencesChange={applyInbox} /></NavigationStack>
  if (preview && previewPage === 'appearance') return <NavigationStack preferredColorScheme={colorScheme} tint={spark.blue}><AppearancePage inboxPreferences={preferences} onInboxPreferencesChange={applyInbox} /></NavigationStack>
  if (preview && previewPage === 'about') return <NavigationStack preferredColorScheme={colorScheme} tint={spark.blue}><AboutPage /></NavigationStack>

  return <NavigationStack preferredColorScheme={colorScheme} tint={spark.blue} presentationBackground={spark.settingsBackground}>
    <VStack spacing={0} frame={{ maxWidth: 'infinity', maxHeight: 'infinity' }} background={<Rectangle foregroundStyle={spark.settingsBackground} ignoresSafeArea={{ edges: 'bottom' }} accessibilityHidden />} navigationContainerBackground={spark.settingsBackground} navigationBarVisibility="hidden">
      <HStack alignment="center" spacing={12} padding={{ leading: 18, trailing: 18, top: 8, bottom: 2 }}>
        <Button action={close} buttonStyle="plain" accessibilityLabel="关闭设置" frame={{ minWidth: 44, minHeight: 44 }}>
          <Image systemName="xmark" font="title2" fontWeight="regular" foregroundStyle="label" frame={{ width: 40, height: 40 }} background={{ style: spark.settingsCard, shape: 'circle' }} />
        </Button>
        <Spacer />
        <Text font="headline" fontWeight="semibold" foregroundStyle="label">设置</Text>
        <Spacer />
        <VStack frame={{ width: 44, height: 44 }} accessibilityHidden />
      </HStack>
      <ScrollViewReader>{proxy => { scrollProxy.current = proxy; return <List listStyle="insetGroup" scrollContentBackground="hidden" background={spark.settingsBackground}>
        <ErrorRow message={error} />
        <Section>
          <Button action={() => { void openAccounts() }} buttonStyle="plain" listRowInsets={{ top: 10, leading: 12, bottom: 10, trailing: 18 }} listRowBackground={card()} accessibilityLabel="全部账户，管理邮箱"><HStack spacing={12} frame={{ minHeight: 48, maxWidth: 'infinity', alignment: 'leading' }}>
            <Image systemName="envelope.fill" font="title2" foregroundStyle="white" frame={{ width: 40, height: 40 }} background={{ style: spark.compose, shape: 'circle' }} accessibilityHidden />
            <VStack alignment="leading" spacing={3} frame={{ maxWidth: 'infinity', alignment: 'leading' }}>
              <Text font="headline" fontWeight="semibold" foregroundStyle="label" lineLimit={1}>全部账户</Text>
              <Text font="subheadline" foregroundStyle={spark.secondary} lineLimit={1}>{firstLine || '尚未连接邮箱'}</Text>
            </VStack>
            <Image systemName="chevron.right" font="subheadline" foregroundStyle={spark.secondary} />
          </HStack></Button>
        </Section>
        <Section header={header('账户与服务')}>
          <RowButton symbol="at" title="邮箱账户" tail={String(shownBoxes.length + shownAccounts.length)} chevron action={() => { void openAccounts() }} />
          <RowButton symbol="key" title="Seek Mail API 连接" tail={isConnected ? '已连接' : '未连接'} chevron action={() => { void openSettings() }} />
        </Section>
        <Section header={header('个性化')}>
          <RowLink symbol="character.bubble" title="翻译与写作" detail="双语阅读 · 选段释义 · 写作助手" destination={<MailLanguageSettings preview={preview} />} />
          <RowLink symbol="doc.richtext" title="邮件查看器" tail={reading.rich ? '富文本' : '纯文本'} destination={<ReadingPage richHtml={reading.rich} remoteImages={reading.remote} onReadingChange={applyReading} onClearImageTrust={onClearImageTrust} preview={preview} />} />
          <RowLink symbol="bell.badge" title="邮件通知" detail="本机同步提醒 · N1 后台需单独绑定" destination={<MailNotificationSettings preview={preview} />} />
          <RowLink symbol="externaldrive.badge.timemachine" title="同步与本地缓存" detail="加密 · 容量 · 正文保留 · 全文搜索" destination={<LocalCacheSettings preview={preview} />} />
          <RowLink symbol="tray" title="收件箱" tail={preferences.listStyle === 'avatars' ? '头像' : '简洁'} destination={<InboxPreferencesPage inboxPreferences={preferences} onInboxPreferencesChange={applyInbox} />} />
          <RowLink symbol="circle.lefthalf.filled" title="外观" tail={themeLabel} destination={<AppearancePage inboxPreferences={preferences} onInboxPreferencesChange={applyInbox} />} />
        </Section>
        <Section header={header('通用')} footer={<Text font="caption" foregroundStyle={spark.secondary}>这些操作直接作用于 Seek Mail 服务器：页内会先校验权限，网络结果不明确时不会自动重试。</Text>}>
          <RowLink symbol="slider.horizontal.3" title="邮箱与邮件管理" detail="签名 · 联系人 · 过滤规则 · 存储与配额" disabled={!isConnected && !preview} destination={<ManagementHome boxes={shownBoxes} preview={preview} onMailboxesChanged={changedBoxes} onCatalogChanged={() => {}} />} />
          <RowButton symbol="magnifyingglass" title="完整搜索与文件夹" detail={isConnected || preview ? '在经典界面中搜索服务器邮件' : '需要先连接 Seek Mail API'} chevron disabled={!isConnected && !preview} action={() => { void openClassic() }} />
        </Section>
        <Section header={header('其他')} footer={<Text font="caption" foregroundStyle={spark.secondary}>Seek Mail 是独立客户端：界面参考 Spark 的设置布局，账户、数据与功能完全独立，不提供任何 Spark 订阅。</Text>}>
          <RowLink symbol="info.circle" title="功能说明" detail="已支持与暂未支持的能力" destination={<FeatureNotesPage />} />
          <RowLink symbol="envelope" title="关于 Seek Mail" detail="独立邮件客户端" destination={<AboutPage />} />
          <RowButton key="settings-security" symbol="lock.shield" title="安全与隐私" detail="API Key、权限与阅读隐私" chevron action={() => { void openSettings() }} />
        </Section>
      </List> }}</ScrollViewReader>
    </VStack>
  </NavigationStack>
}