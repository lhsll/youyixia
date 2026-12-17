import { VStack, HStack, ZStack, Spacer, Text, Image, Button, Menu, TextField, ScrollView, GeometryReader, ProgressView, Rectangle, useState } from 'scripting'
import type { InboxMode, UnifiedMail } from './aggregate-inbox'
import type { Color } from 'scripting'
import type { InboxListStyle } from './inbox-preferences'
import { spark } from './spark-theme'
import { inboxDate, sourceColor, inboxSwipePresentation } from './inbox-presentation'
import { useBimiLogo, BimiSenderAvatar } from './mail-bimi-ui'

export type InboxAccountOption = { id: string; name: string; address: string; loadedUnread?: number }
export function SparkIconButton({ symbol, label, action }: { symbol: string; label: string; action: () => void }) {
  return <Button action={action} buttonStyle="plain" accessibilityLabel={label}><Image systemName={symbol} font="title2" foregroundStyle="label" frame={{ width: 44, height: 44 }} contentShape="rect" /></Button>
}
export function SparkNotice({ title, detail, symbol = 'tray', busy = false, action, actionTitle }: { title: string; detail: string; symbol?: string; busy?: boolean; action?: () => void; actionTitle?: string }) {
  return <VStack spacing={12} padding={{ horizontal: 28, vertical: 38 }} frame={{ maxWidth: 'infinity', minHeight: 210 }}>
    {busy ? <ProgressView /> : <Image systemName={symbol} font="largeTitle" foregroundStyle={spark.secondary} accessibilityHidden />}
    <Text font="headline" multilineTextAlignment="center">{title}</Text>
    <Text font="subheadline" foregroundStyle={spark.secondary} multilineTextAlignment="center" fixedSize={{ horizontal: false, vertical: true }}>{detail}</Text>
    {action && actionTitle ? <Button title={actionTitle} action={action} foregroundStyle={spark.blue} frame={{ minHeight: 44 }} /> : null}
  </VStack>
}
// Transient success only. Errors and uncertain server outcomes stay persistent in the inbox.
export function SparkActionNotice({ message, close }: { message: string; close: () => void }) {
  return <VStack padding={{ horizontal: 16, top: 8 }} frame={{ maxWidth: 'infinity' }}>
    <HStack spacing={10} padding={{ leading: 16, trailing: 6, vertical: 6 }} frame={{ maxWidth: 520, minHeight: 56 }} glassEffect={{ glass: UIGlass.regular(), shape: { type: 'rect', cornerRadius: 20 } }} accessibilityIdentifier="seek-inbox-action-notice">
      <Image systemName="checkmark.circle.fill" font="title3" foregroundStyle={spark.complete} accessibilityHidden />
      <Text font="subheadline" fontWeight="medium" foregroundStyle="label" fixedSize={{ horizontal: false, vertical: true }} frame={{ maxWidth: 'infinity', alignment: 'leading' }}>{message}</Text>
      <Button action={close} buttonStyle="plain" accessibilityLabel="关闭操作通知"><Image systemName="xmark" font="caption" fontWeight="semibold" foregroundStyle={spark.secondary} frame={{ width: 44, height: 44 }} contentShape="rect" /></Button>
    </HStack>
  </VStack>
}

export function SparkError({ title, detail, retry }: { title: string; detail: string; retry: () => void }) {
  return <HStack alignment="top" spacing={12} padding={16}>
    <Image systemName="exclamationmark.circle" foregroundStyle={spark.priority} accessibilityHidden />
    <VStack alignment="leading" spacing={5} frame={{ maxWidth: 'infinity', alignment: 'leading' }}><Text font="subheadline" fontWeight="semibold">{title}</Text><Text font="caption" foregroundStyle={spark.secondary} fixedSize={{ horizontal: false, vertical: true }}>{detail}</Text></VStack>
    <Button title="重试" action={retry} font="subheadline" foregroundStyle={spark.blue} frame={{ minWidth: 44, minHeight: 44 }} />
  </HStack>
}

export function SparkMailRow({ item, open, inboxListStyle: listStyle = 'simple', actions, busy = false, preparing = false, emphasized = false, preview = true, bimiActive = false }: { item: UnifiedMail; open: () => void; inboxListStyle?: InboxListStyle; busy?: boolean; preparing?: boolean; emphasized?: boolean; preview?: boolean; bimiActive?: boolean; actions?: { complete: () => void; remove: () => void; completeLabel: string; disabled: boolean; reason?: string } }) {
  const unread = !item.isRead
  const name = item.fromName || item.fromAddress || '未知发件人'
  const attachment = item.externalMail?.hasAttachments || item.seekMail?.hasAttachments
  const avatars = listStyle === 'avatars'
  const [bimiVisible,setBimiVisible] = useState(false)
  const bimi = useBimiLogo(item.fromAddress, preview || !avatars, bimiActive && bimiVisible)
  const swipe = inboxSwipePresentation(item)
  // Use native swipes on both edges. Deletion only opens the existing confirmation;
  // no destructive role here: UIKit must not remove the row before acceptance.
  return <Button onAppear={() => setBimiVisible(true)} onDisappear={() => setBimiVisible(false)} action={open} buttonStyle="plain" listRowBackground={<Rectangle foregroundStyle={emphasized ? spark.priorityBackground : spark.background} />} accessibilityLabel={`${unread ? '未读，' : ''}${item.isFlagged ? '已星标，' : ''}${name}，${item.subject || '无主题'}，${inboxDate(item.receivedAt)}，${item.accountLabel}${bimi.result?.status === 'logo' ? '，BIMI 域名 Logo，邮件身份未验证' : ''}`} accessibilityHint={actions?.reason || (actions ? swipe.hint : '打开邮件详情')}
    leadingSwipeActions={actions && !actions.reason ? { allowsFullSwipe: true, actions: [<Button title={swipe.title} systemImage={swipe.systemImage} tint={spark.complete} action={actions.complete} disabled={actions.disabled || busy} accessibilityLabel={actions.completeLabel} />] } : undefined}
    trailingSwipeActions={actions && !actions.reason ? { allowsFullSwipe: true, actions: [<Button title="删除" systemImage="trash" tint="systemRed" action={actions.remove} disabled={actions.disabled || busy} accessibilityLabel="删除此邮件，操作前需要确认" />] } : undefined}
    contextMenu={actions && !actions.reason ? { menuItems: <VStack><Button title={actions.completeLabel} systemImage={swipe.systemImage} action={actions.complete} disabled={actions.disabled || busy} /><Button title="删除邮件…" systemImage="trash" role="destructive" action={actions.remove} disabled={actions.disabled || busy} /></VStack> } : undefined}> 
    <HStack alignment="top" spacing={0} padding={{ leading: 12, trailing: 18, top: 4, bottom: 4 }} frame={{ maxWidth: 'infinity', minHeight: 72 }} contentShape="rect">
      <Image systemName="circle.fill" font={7} foregroundStyle={spark.compose} opacity={unread ? 1 : 0} frame={{ width: 12, height: 21 }} accessibilityHidden />
      {avatars ? <VStack padding={{ trailing: 9, top: 10 }} accessibilityHidden><BimiSenderAvatar name={name} result={bimi.result} /></VStack> : null}
      <VStack alignment="leading" spacing={2} padding={{ leading: 3 }} frame={{ maxWidth: 'infinity', alignment: 'leading' }}>
        <HStack spacing={4}>
          <Rectangle foregroundStyle={sourceColor(item.sourceId)} frame={{ width: 3, height: 11 }} clipShape="capsule" accessibilityHidden />
          <Text font="body" fontWeight="semibold" foregroundStyle="label" lineLimit={1} frame={{ maxWidth: 'infinity', alignment: 'leading' }}>{name}</Text>
          {bimi.result?.status === 'logo' ? <Text font="caption2" foregroundStyle={spark.secondary} fixedSize>Logo 未验证</Text> : null}
          {busy || preparing ? <ProgressView frame={{ width: 18 }} accessibilityLabel={preparing ? '正在准备归档' : '正在处理邮件'} /> : null}
          {item.isFlagged ? <Image systemName="star.fill" font="caption2" foregroundStyle={spark.priority} accessibilityHidden /> : null}
          {attachment ? <Image systemName="paperclip" font="caption" foregroundStyle={spark.secondary} accessibilityLabel="有附件" /> : null}
        </HStack>
        <Text font="callout" foregroundStyle="label" lineLimit={1} frame={{ maxWidth: 'infinity', alignment: 'leading' }}>{item.subject || '（无主题）'}</Text>
        <HStack alignment="firstTextBaseline" spacing={7}>
          <Text font="subheadline" foregroundStyle={spark.secondary} lineLimit={1} frame={{ maxWidth: 'infinity', alignment: 'leading' }}>{item.snippet.replace(/\s+/g, ' ').trim() || '无预览内容'}</Text>
          <Text font="caption" fontWeight="medium" foregroundStyle={spark.secondary} fixedSize monospacedDigit>{inboxDate(item.receivedAt)}</Text>
        </HStack>
      </VStack>
    </HStack>
  </Button>
}

export function SparkHeader({ mode, setMode, accountLabel, inboxListStyle: listStyle = 'simple', searching, setSearching, query, setQuery, openSidebar, refresh, settings, close, loading }: { mode: InboxMode; setMode: (mode: InboxMode) => void; accountLabel: string; inboxListStyle?: InboxListStyle; searching: boolean; setSearching: (value: boolean) => void; query: string; setQuery: (value: string) => void; openSidebar: () => void; refresh: () => void; settings: () => void; close: () => void; loading: boolean }) {
  const title = mode === 'unread' ? '未读邮件' : mode === 'starred' ? '星标邮件' : '收件箱'
  return <VStack spacing={0} background={spark.background}>
    {searching ? <HStack spacing={8} padding={{ horizontal: 12, vertical: 6 }}>
      <HStack spacing={8} padding={{ leading: 12, trailing: 4, vertical: 4 }} background={{ style: spark.field, shape: { type: 'rect', cornerRadius: 12 } }} frame={{ maxWidth: 'infinity', minHeight: 44 }}><Image systemName="magnifyingglass" foregroundStyle={spark.secondary} /><TextField title="搜索已加载的邮件" value={query} onChanged={setQuery} font="body" textInputAutocapitalization="never" autocorrectionDisabled submitLabel="search" />{query ? <Button action={() => setQuery('')} accessibilityLabel="清除搜索" buttonStyle="plain"><Image systemName="xmark.circle.fill" foregroundStyle={spark.secondary} frame={{ minWidth: 44, minHeight: 44 }} /></Button> : null}</HStack>
      <Button title="取消" action={() => { setQuery(''); setSearching(false) }} font="body" foregroundStyle={spark.blue} frame={{ minWidth: 44, minHeight: 44 }} />
    </HStack> : <HStack spacing={7} padding={{ leading: 12, trailing: 16, top: 2, bottom: 12 }} frame={{ minHeight: 64 }}>
      <SparkIconButton symbol="line.3.horizontal" label="打开邮箱侧栏" action={openSidebar} />
      <Menu menuIndicator="hidden" label={<VStack alignment="leading" spacing={0} padding={{ leading: 4 }} frame={{ maxWidth: 'infinity', minHeight: 48, alignment: 'leading' }} accessibilityLabel={`${title}，${accountLabel}，选择邮件筛选`}><HStack spacing={4}><Text font="headline" fontWeight="semibold" foregroundStyle="label">{title}</Text><Image systemName="chevron.down" font="caption2" foregroundStyle="label" /></HStack><Text font="caption" foregroundStyle={spark.secondary} lineLimit={1}>{accountLabel === '全部账户' ? listStyle === 'simple' ? '简洁列表' : '头像列表' : accountLabel}</Text></VStack>}>
        <Button title="全部邮件" systemImage={mode === 'all' ? 'checkmark' : 'tray'} action={() => setMode('all')} />
        <Button title="未读邮件" systemImage={mode === 'unread' ? 'checkmark' : 'envelope.badge'} action={() => setMode('unread')} />
        <Button title="星标邮件" systemImage={mode === 'starred' ? 'checkmark' : 'star'} action={() => setMode('starred')} />
      </Menu>
      {loading ? <ProgressView frame={{ width: 32 }} accessibilityLabel="正在同步" /> : <Menu menuIndicator="hidden" label={<Image systemName="paperplane" font="title2" foregroundStyle="label" frame={{ width: 44, height: 44 }} />} accessibilityLabel="收件箱选项"><Button title="刷新收件箱" systemImage="arrow.clockwise" action={refresh} /><Button title="设置" systemImage="gearshape" action={settings} /><Button title="关闭 Seek Mail" systemImage="xmark" action={close} /></Menu>}
      <SparkIconButton symbol="magnifyingglass" label="搜索邮件" action={() => setSearching(true)} />
    </HStack>}
  </VStack>
}

// Preserve the public component surface; the clear footer is isolated from other inbox chrome.
export { SparkFloatingActions as SparkBottomActions } from './spark-bottom-actions'

function SidebarRow({ symbol, title, color = spark.blue, selected = false, navigates = false, hint, identifier, action }: { symbol: string; title: string; color?: Color | { light: Color; dark: Color }; selected?: boolean; navigates?: boolean; hint?: string; identifier: string; action: () => void }) {
  return <Button action={action} buttonStyle="plain" accessibilityIdentifier={identifier} accessibilityLabel={title} accessibilityHint={hint} accessibilityValue={navigates ? undefined : selected ? '已选中' : '未选中'} accessibilityAddTraits={selected ? 'isSelected' : undefined}>
    <HStack spacing={12} padding={{ horizontal: 14, vertical: 8 }} frame={{ maxWidth: 'infinity', minHeight: 48, alignment: 'leading' }} contentShape="rect" background={{ style: selected ? spark.selected : 'clear', shape: { type: 'rect', cornerRadius: 12 } }}>
      <Image systemName={symbol} font="title3" foregroundStyle={color} frame={{ width: 26 }} accessibilityHidden />
      <Text font="body" fontWeight={selected ? 'semibold' : 'regular'} foregroundStyle={selected ? spark.blue : 'label'} frame={{ maxWidth: 'infinity', alignment: 'leading' }} fixedSize={{ horizontal: false, vertical: true }}>{title}</Text>
      {selected || navigates ? <Image systemName={selected ? 'checkmark' : 'chevron.right'} font="caption" foregroundStyle={selected ? spark.blue : spark.secondary} accessibilityHidden /> : null}
    </HStack>
  </Button>
}
export function SparkSidebar({ options, sourceId, mode, chooseSource, chooseMode, close, settings, addAccount, classic, folders = classic, unread, management, exit, notice, previewBottom = false }: { options: InboxAccountOption[]; sourceId: string; mode: InboxMode; chooseSource: (id: string) => void; chooseMode: (mode: InboxMode) => void; close: () => void; settings: () => void; addAccount: () => void; folders?: () => void; classic: () => void; unread: () => void; management: () => void; exit: () => void; notice?: string; previewBottom?: boolean }) {
  const [expanded, setExpanded] = useState(true)
  const [toolsExpanded, setToolsExpanded] = useState(previewBottom)
  const allSelected = sourceId === 'all' && mode === 'all'
  const currentAccount = options.find(option => option.id === sourceId)
  const scope = sourceId === 'all' ? '全部账户' : currentAccount?.name || currentAccount?.address || '当前账户'
  const hasBadges = options.some(option => typeof option.loadedUnread === 'number' && option.loadedUnread > 0)
  function chooseInbox(id: string) { chooseMode('all'); chooseSource(id) }
  return <GeometryReader>{geometry => <ZStack alignment="leading">
    <Button action={close} buttonStyle="plain" accessibilityIdentifier="seek-sidebar-dismiss" accessibilityLabel="关闭侧栏"><Rectangle foregroundStyle="black" opacity={0.35} frame={{ maxWidth: 'infinity', maxHeight: 'infinity' }} ignoresSafeArea={{ edges: 'vertical' }} /></Button>
    <VStack alignment="leading" spacing={0} accessibilityIdentifier="seek-sidebar" accessibilityAddTraits="isModal" frame={{ width: Math.min(420, geometry.size.width * 0.855), height: geometry.size.height, alignment: 'topLeading' }} background={<Rectangle foregroundStyle={spark.sidebar} ignoresSafeArea={{ edges: 'vertical' }} accessibilityHidden />}>
      <ScrollView scrollIndicator="hidden" defaultScrollAnchor={previewBottom ? 'bottom' : 'top'}><VStack alignment="leading" spacing={2} padding={{ horizontal: 12, top: 12, bottom: 20 }}>
        <HStack spacing={0} padding={{ leading: 14, trailing: 4 }} background={{ style: allSelected ? spark.selected : 'clear', shape: { type: 'rect', cornerRadius: 14 } }}>
          <Button action={() => chooseInbox('all')} buttonStyle="plain" accessibilityIdentifier="seek-sidebar-all" accessibilityLabel="收件箱，全部账户" accessibilityValue={allSelected ? '已选中' : '未选中'} accessibilityAddTraits={allSelected ? 'isSelected' : undefined}>
            <HStack spacing={12} padding={{ vertical: 8 }} frame={{ maxWidth: 'infinity', minHeight: 56, alignment: 'leading' }} contentShape="rect"><Image systemName="tray" font="title3" foregroundStyle={spark.blue} frame={{ width: 26 }} accessibilityHidden /><VStack alignment="leading" spacing={2} frame={{ maxWidth: 'infinity', alignment: 'leading' }}><Text font="body" fontWeight="semibold" foregroundStyle={allSelected ? spark.blue : 'label'}>收件箱</Text><Text font="caption" foregroundStyle={spark.secondary}>全部账户</Text></VStack></HStack>
          </Button>
          <Button action={() => setExpanded(value => !value)} buttonStyle="plain" accessibilityIdentifier="seek-sidebar-accounts-toggle" accessibilityLabel={expanded ? '折叠账户列表' : '展开账户列表'} accessibilityValue={expanded ? '已展开' : '已折叠'}><Image systemName={expanded ? 'chevron.up' : 'chevron.down'} font="caption" foregroundStyle={spark.secondary} frame={{ width: 44, height: 44 }} contentShape="rect" /></Button>
        </HStack>
        {expanded ? options.map(option => {
          const selected = sourceId === option.id
          const name = option.name || option.address
          return <Button key={option.id} action={() => chooseInbox(option.id)} buttonStyle="plain" accessibilityIdentifier={`seek-sidebar-account:${option.id}`} accessibilityLabel={`${name}${name !== option.address ? `，${option.address}` : ''}${option.loadedUnread ? `，当前已加载未读 ${option.loadedUnread} 封` : ''}`} accessibilityValue={selected ? '已选中' : '未选中'} accessibilityAddTraits={selected ? 'isSelected' : undefined} accessibilityHint="切换到此账户收件箱">
            <HStack spacing={10} padding={{ leading: 52, trailing: 14, vertical: 7 }} frame={{ maxWidth: 'infinity', minHeight: 44, alignment: 'leading' }} contentShape="rect" background={{ style: selected ? spark.selected : 'clear', shape: { type: 'rect', cornerRadius: 12 } }}>
              <Rectangle foregroundStyle={sourceColor(option.id)} frame={{ width: 3, height: 13 }} clipShape="capsule" accessibilityHidden />
              <Text font="subheadline" fontWeight={selected ? 'semibold' : 'regular'} foregroundStyle={selected ? spark.blue : 'label'} lineLimit={2} truncationMode="middle" frame={{ maxWidth: 'infinity', alignment: 'leading' }}>{name}</Text>
              {option.loadedUnread ? <Text font="caption2" fontWeight="semibold" monospacedDigit foregroundStyle={spark.blue} padding={{ horizontal: 7, vertical: 3 }} background={{ style: spark.selected, shape: 'capsule' }} fixedSize accessibilityHidden>{option.loadedUnread}</Text> : null}
              {selected ? <Image systemName="checkmark" font="caption" foregroundStyle={spark.blue} accessibilityHidden /> : null}
            </HStack>
          </Button>
        }) : null}
        {expanded && !options.length ? <Text font="subheadline" foregroundStyle={spark.secondary} padding={{ leading: 52, trailing: 14, vertical: 12 }} fixedSize={{ horizontal: false, vertical: true }}>还没有邮箱账户，点底部 ＋ 添加。</Text> : null}
        {expanded && hasBadges ? <Text font="caption2" foregroundStyle={spark.secondary} padding={{ leading: 52, trailing: 14, top: 4, bottom: 8 }} fixedSize={{ horizontal: false, vertical: true }}>角标仅含已加载的未读邮件</Text> : null}
        <VStack spacing={2} padding={{ top: 12 }}>
          <SidebarRow identifier="seek-sidebar-unread" symbol="envelope.badge" title="未读邮件" selected={mode === 'unread'} hint={`查看${scope}的未读邮件`} action={() => chooseMode('unread')} />
          <SidebarRow identifier="seek-sidebar-starred" symbol="star" title="星标" color={spark.priority} selected={mode === 'starred'} hint={`查看${scope}的星标邮件`} action={() => chooseMode('starred')} />
        </VStack>
        <Text font="caption" foregroundStyle={spark.secondary} padding={{ leading: 14, top: 22, bottom: 4 }} accessibilityAddTraits="isHeader">文件夹</Text>
        <SidebarRow identifier="seek-sidebar-folders" symbol="folder" title={sourceId.startsWith('external:') ? '文件夹' : '文件夹与标签'} navigates hint={sourceId === 'all' ? '选择账户后查看服务商的真实文件夹' : `打开${scope}的文件夹`} action={folders} />
        {notice ? <HStack alignment="top" spacing={8} padding={{ horizontal: 14, vertical: 8 }} accessibilityIdentifier="seek-sidebar-notice"><Image systemName="exclamationmark.circle" font="subheadline" foregroundStyle={spark.secondary} accessibilityHidden /><Text font="subheadline" foregroundStyle={spark.secondary} fixedSize={{ horizontal: false, vertical: true }}>{notice}</Text></HStack> : null}
        <Button action={() => setToolsExpanded(value => !value)} buttonStyle="plain" accessibilityIdentifier="seek-sidebar-tools-toggle" accessibilityLabel="更多工具" accessibilityValue={toolsExpanded ? '已展开' : '已折叠'}>
          <HStack spacing={12} padding={{ horizontal: 14, vertical: 8 }} frame={{ maxWidth: 'infinity', minHeight: 48, alignment: 'leading' }} contentShape="rect"><Image systemName="ellipsis.circle" font="title3" foregroundStyle={spark.secondary} frame={{ width: 26 }} accessibilityHidden /><Text font="body" foregroundStyle="label" frame={{ maxWidth: 'infinity', alignment: 'leading' }}>更多工具</Text><Image systemName={toolsExpanded ? 'chevron.down' : 'chevron.right'} font="caption" foregroundStyle={spark.secondary} accessibilityHidden /></HStack>
        </Button>
        {toolsExpanded ? <VStack spacing={2}>
          <SidebarRow identifier="seek-sidebar-server-search" symbol="magnifyingglass" title="Seek Mail 完整搜索" navigates action={classic} />
          <SidebarRow identifier="seek-sidebar-codes" symbol="number.square" title="Seek Mail 未读与验证码" navigates action={unread} />
          <SidebarRow identifier="seek-sidebar-management" symbol="externaldrive" title="邮箱管理与存储" navigates action={management} />
        </VStack> : null}
      </VStack></ScrollView>
      <Rectangle foregroundStyle={spark.separator} frame={{ height: 1 }} accessibilityHidden />
      <HStack spacing={8} padding={{ horizontal: 18, top: 8, bottom: 12 }} accessibilityIdentifier="seek-sidebar-footer">
        <Button action={settings} buttonStyle="plain" accessibilityIdentifier="seek-sidebar-settings" accessibilityLabel="设置"><HStack spacing={8} frame={{ minHeight: 44 }} contentShape="rect"><Image systemName="gearshape" font="title3" foregroundStyle={spark.blue} accessibilityHidden /><Text font="body" foregroundStyle="label" lineLimit={1}>设置</Text></HStack></Button>
        <Spacer />
        <SparkIconButton symbol="plus" label="添加邮箱账户" action={addAccount} />
        <Menu menuIndicator="hidden" label={<Image systemName="ellipsis" font="title3" foregroundStyle="label" frame={{ width: 44, height: 44 }} />} accessibilityLabel="侧栏更多选项"><Button title="管理其他邮箱" systemImage="person.crop.circle" action={addAccount} /><Button title="关闭侧栏" systemImage="xmark" action={close} /><Button title="关闭 Seek Mail" systemImage="power" action={exit} /></Menu>
      </HStack>
    </VStack>
  </ZStack>}</GeometryReader>
}
