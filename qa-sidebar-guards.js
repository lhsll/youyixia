// Offline regression: executes bounded production handlers with in-memory ports.
// JSX construction is replaced with marker objects; this is NOT a native tap test.
const fs = require('node:fs')
const path = require('node:path')
const ui = fs.readFileSync(path.join(__dirname, 'unified-ui.tsx'), 'utf8')
const components = fs.readFileSync(path.join(__dirname, 'spark-components.tsx'), 'utf8')
const classic = fs.readFileSync(path.join(__dirname, 'classic-ui.tsx'), 'utf8')
const external = fs.readFileSync(path.join(__dirname, 'external-ui.tsx'), 'utf8')
let checks = 0
const scenarios = []
function check(value, label) { if (!value) throw new Error('FAIL: ' + label); checks++ }
function extract(source, start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a + start.length)
  check(a >= 0 && b > a, 'bounded source extraction: ' + start)
  return source.slice(a, b).trim()
}
let handlers = extract(ui, '  async function presentFolderSource(', '  async function openTool(')
  .replace('presentFolderSource(id: string)', 'presentFolderSource(id)')
  .replace('Navigation.present<string | undefined>', 'Navigation.present')
  .replace('<ClassicApp preview={preview} appearance={effectiveAppearance} initialMailboxId={box.id} initialMailboxes={boxes} folderOnly />', "element('seek', { preview, appearance: effectiveAppearance, initialMailboxId: box.id, initialMailboxes: boxes, folderOnly: true })")
  .replace('<ExternalInboxView account={account} showClose appearance={effectiveAppearance} />', "element('external', { account, showClose: true, appearance: effectiveAppearance })")
  .replace('<FolderAccountChooser options={accountOptions} appearance={effectiveAppearance} />', "element('chooser', { options: accountOptions, appearance: effectiveAppearance })")
check(!handlers.includes('<Classic') && !handlers.includes('<External') && !handlers.includes('<Folder') && !handlers.includes(': string'), 'only signatures and the three JSX expressions were replaced')
const factory = new Function('env', 'with (env) { ' + handlers + '; return { openFolders, presentFolderSource }; }')
function fixture(overrides = {}) {
  const state = { events: [], error: '', refreshes: 0, sidebar: true }
  const env = {
    activeView: { current: true }, modalBusyRef: { current: 0 }, preview: false,
    boxes: [{ id: 1, address: 'one@example.test' }, { id: 2, address: 'two@example.test' }],
    accounts: [{ id: 'opaque:account', address: 'external@example.test', provider: 'imap', readOnly: true }],
    accountOptions: [{ id: 'seek:1' }, { id: 'seek:2' }, { id: 'external:opaque:account' }],
    sourceFilter: 'all', effectiveAppearance: 'dark', selection: undefined,
    element: (type, props) => ({ type, props }),
    beginModal: () => { state.events.push('begin'); env.modalBusyRef.current++ },
    endModal: () => { state.events.push('end'); env.modalBusyRef.current-- },
    setSidebar: value => { state.sidebar = value; state.events.push('sidebar:' + value) },
    setSidebarNotice: value => { state.error = value },
    refreshAggregate: async () => { state.refreshes++; state.events.push('refresh') },
    Navigation: { present: async view => { state.events.push(view.type); state.last = view; if (view.type === 'chooser') return env.selection } },
    ...overrides,
  }
  return { env, state, actions: factory(env) }
}
async function main() {
  let ctx = fixture({ sourceFilter: 'seek:2' })
  await ctx.actions.openFolders()
  check(ctx.state.last.type === 'seek' && ctx.state.last.props.initialMailboxId === 2, 'exact selected Seek mailbox opens directly')
  check(ctx.state.last.props.folderOnly && ctx.state.last.props.initialMailboxes === ctx.env.boxes, 'Seek route is isolated and receives current metadata')
  check(ctx.state.events.slice(0, 3).join(',') === 'begin,sidebar:false,seek', 'modal guard and sidebar close precede presentation')
  check(ctx.env.modalBusyRef.current === 0 && ctx.state.refreshes === 1, 'successful close releases guard and refreshes headers')
  scenarios.push('selected Seek')

  ctx = fixture({ sourceFilter: 'external:opaque:account' })
  await ctx.actions.openFolders()
  check(ctx.state.last.type === 'external' && ctx.state.last.props.account === ctx.env.accounts[0], 'opaque external ID is matched without numeric coercion')
  check(ctx.state.last.props.showClose && ctx.state.last.props.appearance === 'dark', 'external root gets explicit close and current appearance')
  scenarios.push('selected external')

  ctx = fixture({ selection: 'external:opaque:account' })
  await ctx.actions.openFolders()
  check(ctx.state.events.filter(x => ['chooser', 'external', 'seek'].includes(x)).join(',') === 'chooser,external', 'all-source selection finishes before one mailbox opens')
  check(ctx.state.refreshes === 1 && ctx.env.modalBusyRef.current === 0, 'chooser and mailbox share one outer lifecycle guard')
  scenarios.push('all-source selection')

  ctx = fixture()
  await ctx.actions.openFolders()
  check(ctx.state.last.type === 'chooser' && !ctx.state.error && ctx.state.refreshes === 0, 'cancel neither opens the first account nor refreshes mail')
  ctx = fixture({ selection: 'external:missing' })
  await ctx.actions.openFolders()
  check(ctx.state.last.type === 'chooser', 'invalid chooser return does not open an unavailable account')
  scenarios.push('cancel and invalid selection')

  ctx = fixture({ accountOptions: [{ id: 'seek:2' }] })
  await ctx.actions.openFolders()
  check(ctx.state.last.type === 'seek' && ctx.state.last.props.initialMailboxId === 2, 'single source bypasses chooser')
  ctx = fixture({ accountOptions: [], boxes: [], accounts: [] })
  await ctx.actions.openFolders()
  check(ctx.state.last.type === 'chooser' && ctx.state.last.props.options.length === 0, 'empty configuration gets an honest empty chooser')
  ctx = fixture({ sourceFilter: 'seek:999' })
  await ctx.actions.openFolders()
  check(ctx.state.last.type === 'chooser', 'stale source never falls back to unrelated account')
  scenarios.push('single, empty and stale source')

  ctx = fixture({ modalBusyRef: { current: 1 } })
  await ctx.actions.openFolders()
  check(ctx.state.events.length === 0 && ctx.env.modalBusyRef.current === 1, 'busy route ignores duplicate open')
  ctx = fixture({ activeView: { current: false } })
  await ctx.actions.openFolders()
  check(ctx.state.events.length === 0, 'unmounted inbox cannot open a modal')
  scenarios.push('busy and unmounted guard')

  ctx = fixture({ preview: true, sourceFilter: 'seek:1' })
  await ctx.actions.openFolders()
  check(ctx.state.last.props.preview && ctx.state.refreshes === 0, 'synthetic preview never refreshes real sources')
  ctx = fixture({ sourceFilter: 'seek:1', Navigation: { present: async () => { throw new Error('synthetic failure') } } })
  await ctx.actions.openFolders()
  check(ctx.state.error.includes('重新选择账户') && ctx.state.sidebar && ctx.state.refreshes === 0 && ctx.env.modalBusyRef.current === 0, 'failure reopens sidebar with local notice and releases guard without refresh')
  ctx = fixture()
  ctx.env.Navigation.present = async view => { ctx.state.events.push(view.type); ctx.env.activeView.current = false; return 'seek:1' }
  await ctx.actions.openFolders()
  check(!ctx.state.events.includes('seek') && ctx.state.refreshes === 0 && ctx.env.modalBusyRef.current === 0, 'unmount during selection prevents late mailbox presentation and refresh')
  scenarios.push('preview, failure and late completion')

  const selector = extract(ui, 'export function FolderAccountChooser(', 'function UnifiedComposeChooser(')
  const choose = extract(selector, '  function choose(id: string)', '  return <NavigationStack')
    .replace('function choose(id: string)', 'function choose(id)')
  const chosen = [], lock = { current: false }
  const select = new Function('lock', 'dismiss', choose + '; return choose')(lock, id => chosen.push(id))
  select('seek:1'); select('seek:2')
  check(chosen.join(',') === 'seek:1', 'chooser double activation returns only its first result')
  check(!selector.includes('Navigation.present(') && !selector.includes('externalMailService') && !selector.includes('getKey('), 'source chooser only returns identity and opens no nested page or credentials')
  scenarios.push('chooser lock')

  const sidebar = components.slice(components.indexOf('export function SparkSidebar('))
  const inbox = extract(sidebar, '  function chooseInbox(id: string)', '  return <GeometryReader>')
    .replace('function chooseInbox(id: string)', 'function chooseInbox(id)')
  const calls = []
  const chooseInbox = new Function('chooseMode', 'chooseSource', inbox + '; return chooseInbox')(value => calls.push('mode:' + value), value => calls.push('source:' + value))
  chooseInbox('external:opaque:account')
  check(calls.join(',') === 'mode:all,source:external:opaque:account', 'account activation explicitly returns to that inbox')
  check(sidebar.includes('const selected = sourceId === option.id') && !sidebar.includes('const selected = sourceId === option.id &&'), 'account scope remains highlighted under unread or starred filtering')
  const sourceAction = ui.match(/chooseSource=\{id => \{([^}]+)\}\}/)
  const modeAction = ui.match(/chooseMode=\{next => \{([^}]+)\}\}/)
  check(sourceAction && modeAction, 'exact parent sidebar callbacks found')
  const values = { source: 'all', mode: 'starred', query: 'old query', searching: true, sidebar: true }
  const vars = ['setSourceFilter', 'setMode', 'setQuery', 'setSearching', 'setSidebar']
  const setters = [v => values.source = v, v => values.mode = v, v => values.query = v, v => values.searching = v, v => values.sidebar = v]
  new Function(...vars, 'id', sourceAction[1])(...setters, 'seek:2')
  check(values.source === 'seek:2' && values.mode === 'all' && !values.query && !values.searching && !values.sidebar, 'account change clears hidden search and mode')
  values.query = 'another'; values.searching = true; values.sidebar = true
  new Function(...vars, 'next', modeAction[1])(...setters, 'unread')
  check(values.source === 'seek:2' && values.mode === 'unread' && !values.query && !values.searching && !values.sidebar, 'filter change preserves source and clears hidden search')
  scenarios.push('inbox and filter transitions')

  const staticChecks = [
    [sidebar.split('options.map(').length === 2, 'one account rendering only'],
    [ui.includes('folders={() => { void openFolders() }}'), 'production sidebar uses the source-aware folder route'],
    [!handlers.includes('setError(') && handlers.includes('if (visited && !preview'), 'folder failures and chooser cancellation do not affect sync error or restart sources'],
    [!sidebar.includes('address:${option.id}') && !sidebar.includes('其他邮箱文件夹'), 'duplicate account block and misrouted external-folder row removed'],
    [sidebar.includes('useState(previewBottom)'), 'secondary tools collapsed in normal runtime'],
    [sidebar.indexOf('seek-sidebar-footer') > sidebar.indexOf('</ScrollView>'), 'footer lies outside scrolling content'],
    [sidebar.includes('sourceId === \'all\' && mode === \'all\''), 'all-inbox highlight is conditional'],
    [sidebar.includes('accessibilityAddTraits={selected ? \'isSelected\''), 'selected account state is not color-only'],
    [sidebar.includes('角标仅含已加载的未读邮件'), 'loaded-window unread disclosure remains visible with badges'],
    [sidebar.includes('sourceId.startsWith(\'external:\') ? \'文件夹\' : \'文件夹与标签\''), 'external mailbox is not promised Seek tags'],
    [classic.includes('primaryAction: folderOnly ? undefined') && classic.includes('!connected && !folderOnly'), 'folder-only route cannot replace credentials through settings'],
    [classic.includes('if (folderOnly && connected && !preview) void loadCatalog()'), 'folder-only route discovers real custom folders automatically'],
    [classic.includes('{!folderOnly ? <Section><NavigationLink title="QQ、Gmail、Outlook 等邮箱"') && classic.includes('{!folderOnly ? <NavigationLink title="邮箱管理与存储"'), 'folder-only route hides account mutations that would stale parent metadata'],
    [external.includes('export function ExternalInboxView') && external.includes('cancellationAction: showClose ?'), 'existing external inbox keeps optional independent modal close'],
    [!sidebar.includes('title="已发送"') && !sidebar.includes('title="草稿"') && !sidebar.includes('title="会议记录"'), 'unsupported reference features are not fake navigation rows'],
  ]
  for (const [value, name] of staticChecks) check(value, name)
  console.log(JSON.stringify({ suite: 'sidebar-navigation-guards', assertions: checks, scenarios, staticContracts: staticChecks.length, nativeTouchTests: 0, liveMailRequests: 0, credentialAccesses: 0 }, null, 2))
}
main().catch(error => { console.error(error.stack || error); process.exitCode = 1 })
