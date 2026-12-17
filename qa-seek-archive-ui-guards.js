/* Offline unit harness for the exact runInboxAction / unlockInboxAction bodies,
 * not a native UI, mailbox, Keychain or storage test.
 *
 * Production code is read, never written:
 *  - unified-ui.tsx: only the two handler signatures and `item.accountId!` are stripped.
 *  - inbox-action-activity.ts: the real class is executed after removing only the
 *    explicitly listed TS annotations below.
 *  - inbox-actions.ts: seekIdentity + inboxActionCapabilities are executed after
 *    removing their two signatures.
 *  - aggregate-inbox.ts: unifiedKey is executed after removing its signature.
 * Dialog, gate, refs, state setters and the external service are in-memory fakes.
 * No native UI, gesture, network, Keychain, SQLite or filesystem write is performed.
 */
const fs = require('node:fs')
const path = require('node:path')
const uiSource = fs.readFileSync(path.join(__dirname, 'unified-ui.tsx'), 'utf8')
const activitySource = fs.readFileSync(path.join(__dirname, 'inbox-action-activity.ts'), 'utf8')
const inboxActionsSource = fs.readFileSync(path.join(__dirname, 'inbox-actions.ts'), 'utf8')
const aggregateSource = fs.readFileSync(path.join(__dirname, 'aggregate-inbox.ts'), 'utf8')

let assertions = 0
const scenarios = []
const coverage = []
function check(value, label) { if (!value) throw new Error(label); assertions++ }
function deferred() {
  let resolve, reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}
async function flush() {
  for (let i = 0; i < 12; i++) await Promise.resolve()
  await new Promise(resolve => setTimeout(resolve, 0))
  for (let i = 0; i < 12; i++) await Promise.resolve()
}

/* ------------------------------------------------------------------ extraction */
const handlerStart = uiSource.indexOf('  async function runInboxAction(')
const handlerEnd = uiSource.indexOf('\n  function row(', handlerStart)
check(handlerStart >= 0 && handlerEnd > handlerStart, 'handler extraction is bounded')
const rawHandlers = uiSource.slice(handlerStart, handlerEnd)
const helperStart = uiSource.indexOf('  function removeUnified(')
check(helperStart >= 0 && helperStart < handlerStart, 'UI helper extraction is bounded')
const rawHelpers = uiSource.slice(helperStart, handlerStart)
check(rawHelpers.includes('actionActivity.current.commitRemoval(key, scope)'), 'removeUnified helper is present verbatim')
check(rawHelpers.includes('setActionProblems(old => [...old.filter'), 'reportActionProblem helper is present verbatim')
check(rawHelpers.includes('noticeSequence.current'), 'showActionNotice helper is present verbatim')
const strippedHelpers = rawHelpers
  .replace('function removeUnified(key: string, scope = actionActivity.current.scope(key)) {', 'function removeUnified(key, scope = actionActivity.current.scope(key)) {')
  .replace('function dismissActionProblem(key: string) {', 'function dismissActionProblem(key) {')
  .replace('function reportActionProblem(item: UnifiedMail, text: string, scope = actionActivity.current.scope(item.key)) {', 'function reportActionProblem(item, text, scope = actionActivity.current.scope(item.key)) {')
  .replace('function showActionNotice(message: string) {', 'function showActionNotice(message) {')
check(!strippedHelpers.includes(': string') && !strippedHelpers.includes(': UnifiedMail'), 'only the authorized helper annotations were removed')
check(rawHandlers.includes('async function runInboxAction(item: UnifiedMail, kind: InboxAction, fromDetail = false) {'), 'runInboxAction signature is present verbatim')
check(rawHandlers.includes('async function unlockInboxAction(item: UnifiedMail) {'), 'unlockInboxAction signature is present verbatim')
check(rawHandlers.includes('externalMailService.cacheScope(item.accountId!)'), 'known non-null assertion is present verbatim')
const strippedHandlers = rawHandlers
  .replace('async function runInboxAction(item: UnifiedMail, kind: InboxAction, fromDetail = false) {', 'async function runInboxAction(item, kind, fromDetail = false) {')
  .replace('async function unlockInboxAction(item: UnifiedMail) {', 'async function unlockInboxAction(item) {')
  .replace('externalMailService.cacheScope(item.accountId!)', 'externalMailService.cacheScope(item.accountId)')
check(strippedHandlers.includes('async function runInboxAction(item, kind, fromDetail = false) {'), 'runInboxAction body remains after signature strip')
check(strippedHandlers.includes('async function unlockInboxAction(item) {'), 'unlockInboxAction body remains after signature strip')
check(!strippedHandlers.includes(': UnifiedMail') && !strippedHandlers.includes(': InboxAction') && !strippedHandlers.includes('accountId!'), 'only the authorized handler annotations were removed')

const classStart = activitySource.indexOf('export class InboxActionActivity {')
const classEnd = activitySource.lastIndexOf('}')
check(classStart >= 0 && classEnd > classStart, 'activity class extraction is bounded')
let activityCode = activitySource.slice(classStart, classEnd + 1)
const activityStrips = [
  ['export class InboxActionActivity', 'class InboxActionActivity'],
  ['private ', ''],
  ['new Set<string>()', 'new Set()'],
  ['new Map<string, PendingInboxEffect | undefined>()', 'new Map()'],
  ['new Map<string, string>()', 'new Map()'],
  [': ReadonlyMap<string, string>', ''],
  [': ReadonlySet<string>', ''],
  [': PendingInboxEffect | undefined', ''],
  [': PendingInboxEffect', ''],
  [': UnifiedMail[]', ''],
  [': UnifiedMail', ''],
  [': InboxMode', ''],
  [': boolean', ''],
  [': string[]', ''],
  [': string', ''],
  [': number', ''],
  [' as string[]', ''],
]
for (const [from, to] of activityStrips) activityCode = activityCode.split(from).join(to)
check(!/\b(private|export)\b/.test(activityCode), 'no private/export modifiers remain in the activity class')
check(!/\b(ReadonlyMap|ReadonlySet|PendingInboxEffect|UnifiedMail|InboxMode)\b/.test(activityCode), 'no authorized type names remain in the activity class')
const InboxActionActivity = new Function(activityCode + '\nreturn InboxActionActivity;')()

const ukStart = aggregateSource.indexOf('export function unifiedKey(')
const ukEnd = aggregateSource.indexOf('\n}', ukStart)
check(ukStart >= 0 && ukEnd > ukStart, 'unifiedKey extraction is bounded')
const unifiedKeySource = aggregateSource.slice(ukStart, ukEnd + 2)
  .replace('export function unifiedKey(sourceId: string, folderId: string, messageId: string): string {', 'function unifiedKey(sourceId, folderId, messageId) {')
check(!unifiedKeySource.includes(': string'), 'unifiedKey signature only was stripped')
const unifiedKey = new Function(unifiedKeySource + '\nreturn unifiedKey;')()

class InboxActionError extends Error {
  constructor(message, uncertain = false) { super(message); this.name = 'InboxActionError'; this.uncertain = uncertain }
}
const seekStart = inboxActionsSource.indexOf('function seekIdentity(')
const seekEnd = inboxActionsSource.indexOf('\n}', seekStart)
const capStart = inboxActionsSource.indexOf('export function inboxActionCapabilities(')
const capEnd = inboxActionsSource.indexOf('\nexport type InboxActionPorts', capStart)
check(seekStart >= 0 && seekEnd > seekStart, 'seekIdentity extraction is bounded')
check(capStart >= 0 && capEnd > capStart, 'inboxActionCapabilities extraction is bounded')
const seekSource = inboxActionsSource.slice(seekStart, seekEnd + 2)
  .replace('function seekIdentity(item: UnifiedMail): number {', 'function seekIdentity(item) {')
const capSource = inboxActionsSource.slice(capStart, capEnd)
  .replace('export function inboxActionCapabilities(item: UnifiedMail, accounts: ExternalAccount[]) {', 'function inboxActionCapabilities(item, accounts) {')
check(!seekSource.includes(': UnifiedMail') && !capSource.includes(': UnifiedMail') && !capSource.includes(': ExternalAccount[]'), 'only the two capability signatures were stripped')
const inboxActionCapabilities = new Function('InboxActionError', 'unifiedKey', seekSource + '\n' + capSource + '\nreturn inboxActionCapabilities;')(InboxActionError, unifiedKey)

const handlerFactory = new Function('env', [
  'const { activeView, actionActivity, accounts, currentQuery, actionGateFor, preview, seekCacheScope, getKey, externalMailService, inboxActionCapabilities, InboxActionError, Dialog, setActionRevision, seekUnified, setItems, applyInboxUpdate, currentMode, boxes, setActionNotice, setCachedMatches, setActiveMail, currentSources, setError, setActionProblems, previewArchiveReady, foregroundRef, modalBusyRef, removeJunk, noticeSequence } = env;',
  strippedHelpers,
  strippedHandlers,
  'return { runInboxAction, unlockInboxAction };',
].join('\n'))

/* ------------------------------------------------------------------ fixtures */
const ACCOUNT = { id: 'acct', address: 'acct@example.test', name: 'Acct', provider: 'imap', readOnly: false }

function makeSeek(id = 7, extra = {}) {
  const mailboxId = extra.mailboxId || 1
  const folderId = extra.folderId === undefined ? 'inbox' : extra.folderId
  const sourceId = 'seek:' + mailboxId
  const messageId = String(id)
  return {
    key: unifiedKey(sourceId, folderId, messageId),
    sourceId, sourceKind: 'seek', provider: 'seek', mailboxId,
    accountLabel: 'Seek', folderId, messageId,
    isRead: false, isFlagged: true, subject: 'Synthetic ' + id,
    fromAddress: 'sender@example.test', snippet: '',
    seekMail: { id, mailboxId, folderId: folderId === 'inbox' ? null : Number(folderId), fromAddress: 'sender@example.test', subject: 'Synthetic ' + id, isRead: false, isFlagged: true },
    ...extra,
  }
}
function makeExternal(id = '9', extra = {}) {
  const accountId = extra.accountId || 'acct'
  const sourceId = 'external:' + accountId
  const folderId = extra.folderId || 'INBOX'
  const messageId = String(id)
  return {
    key: unifiedKey(sourceId, folderId, messageId),
    sourceId, sourceKind: 'external', provider: 'imap', accountId,
    accountLabel: 'Acct', folderId, messageId,
    isRead: false, isFlagged: false, subject: 'External ' + id,
    fromAddress: 'external@example.test', snippet: '',
    externalMail: { id: messageId, folderId, fromAddress: 'external@example.test', subject: 'External ' + id },
    ...extra,
  }
}
function defaultGateRun(ctx) {
  if (ctx.kind === 'complete') ctx.options.onPrepared?.()
  return { kind: 'removed' }
}

function fixture(options = {}) {
  const activity = new InboxActionActivity()
  let credential = options.credential || 'cred-A'
  const sourceIds = new Set(options.sourceIds || [])
  for (const item of options.items || []) sourceIds.add(item.sourceId)
  const state = {
    items: (options.items || []).slice(),
    cachedMatches: [],
    problems: [],
    notices: [],
    notice: null,
    revision: 0,
    activeMail: options.activeMail || null,
    removedKeys: [],
    removeJunkCalls: [],
    alerts: [],
    confirmTitles: [],
    gateCalls: [],
    acknowledgeCalls: [],
    error: '',
    preparedSnapshot: null,
    itemSnapshots: [],
  }
  const gates = new Map()
  const gateLocks = new Map()
  const gateBusy = new Map()
  const confirmQueue = (options.confirms || []).slice()
  const seekScope = key => 'seek-scope:' + key
  const externalScope = accountId => 'external-scope:' + credential + ':' + accountId
  function scopeForSource(sourceId) {
    return sourceId.startsWith('seek:') ? seekScope(credential) : externalScope(sourceId.slice('external:'.length))
  }
  function refreshScopes() {
    const map = new Map()
    for (const sourceId of sourceIds) map.set(sourceId, scopeForSource(sourceId))
    activity.setSourceScopes(map)
  }
  function gateFor(scope) {
    let gate = gates.get(scope)
    if (gate) return gate
    const locks = gateLocks.get(scope) || new Set()
    const busies = gateBusy.get(scope) || new Set()
    gateLocks.set(scope, locks)
    gateBusy.set(scope, busies)
    gate = {
      locked: key => locks.has(key),
      busy: key => busies.has(key),
      acknowledge(key) {
        state.acknowledgeCalls.push({ scope, key })
        if (busies.has(key)) return false
        const custom = options.acknowledge ? options.acknowledge({ scope, key, gate, state, activity }) : undefined
        if (custom === false) return false
        locks.delete(key)
        return true
      },
      run(item, kind, accounts, ports, runOptions) {
        state.gateCalls.push({ scope, key: item.key, kind })
        const runner = options.runGate || defaultGateRun
        return Promise.resolve().then(() => runner({ item, kind, options: runOptions, scope, gate, state, activity }))
      },
    }
    gates.set(scope, gate)
    return gate
  }
  function lock(scope, key) {
    const locks = gateLocks.get(scope) || new Set()
    gateLocks.set(scope, locks)
    locks.add(key)
    gateFor(scope)
  }
  function setBusy(scope, key, value) {
    const busies = gateBusy.get(scope) || new Set()
    gateBusy.set(scope, busies)
    if (value) busies.add(key); else busies.delete(key)
    gateFor(scope)
  }
  const env = {
    activeView: { current: true },
    actionActivity: { current: activity },
    accounts: options.accounts || [ACCOUNT],
    currentQuery: { current: options.query || '' },
    actionGateFor: gateFor,
    preview: Boolean(options.preview),
    seekCacheScope: seekScope,
    getKey: () => credential,
    externalMailService: { cacheScope: accountId => externalScope(accountId) },
    inboxActionCapabilities,
    InboxActionError,
    Dialog: {
      alert: async alertOptions => { state.alerts.push(alertOptions) },
      confirm: confirmOptions => {
        state.confirmTitles.push(confirmOptions.title)
        const entry = confirmQueue.shift()
        if (entry === undefined) return Promise.resolve(true)
        if (entry && entry.promise) return entry.promise
        if (entry instanceof Error) return Promise.reject(entry)
        if (typeof entry === 'function') return Promise.resolve(entry(confirmOptions))
        return Promise.resolve(entry)
      },
    },
    setActionRevision: value => { state.revision = typeof value === 'function' ? value(state.revision) : value },
    removeJunk: key => { state.removeJunkCalls.push(key) },
    seekUnified: () => { throw new Error('unexpected updated/read result in a removal-only UI guard') },
    setItems: updater => {
      const before = new Set(state.items.map(item => item.key))
      state.items = typeof updater === 'function' ? updater(state.items) : updater
      const after = new Set(state.items.map(item => item.key))
      for (const key of before) if (!after.has(key)) state.removedKeys.push(key)
      state.itemSnapshots.push(state.items.map(item => item.key))
    },
    applyInboxUpdate: () => { throw new Error('unexpected applyInboxUpdate in a removal-only UI guard') },
    currentMode: { current: 'all' },
    boxes: [],
    setActionNotice: value => {
      state.notice = value
      if (value && typeof value === 'object' && typeof value.message === 'string') state.notices.push(value.message)
    },
    noticeSequence: { current: 0 },
    setCachedMatches: updater => { state.cachedMatches = typeof updater === 'function' ? updater(state.cachedMatches) : updater },
    setActiveMail: value => { state.activeMail = typeof value === 'function' ? value(state.activeMail) : value },
    currentSources: { current: new Set(sourceIds) },
    setError: value => { state.error = value },
    setActionProblems: updater => { state.problems = typeof updater === 'function' ? updater(state.problems) : updater },
    previewArchiveReady: { current: false },
    foregroundRef: { current: options.foreground !== false },
    modalBusyRef: { current: options.modalBusy || 0 },
  }
  const handlers = handlerFactory(env)
  const f = {
    env, state, activity, handlers,
    visibleKeys: () => activity.presentation(activity.project(state.items), env.currentMode.current).map(item => item.key),
    visible: key => f.visibleKeys().includes(key),
    gate: gateFor,
    gateLocked: (scope, key) => gateFor(scope).locked(key),
    lock,
    setBusy,
    markUncertain: key => {
      const scope = activity.scope(key)
      activity.markUncertain(key, scope)
      lock(scope, key)
      return scope
    },
    setCredential: value => { credential = value; refreshScopes() },
    scopeOf: item => activity.scope(item.key),
  }
  refreshScopes()
  return f
}

/* ------------------------------------------------------------------ scenarios */
async function main() {
  // 1. Slow archive-directory work keeps unrelated actions usable.
  scenarios.push('slow-directory-does-not-freeze-unrelated-actions')
  coverage.push('preparing one Seek archive does not block an unrelated delete')
  {
    const a = makeSeek(7), b = makeExternal('9')
    const hold = deferred()
    let slowCtx = null
    const f = fixture({
      items: [a, b], sourceIds: ['seek:1', 'external:acct'],
      runGate: ctx => {
        if (ctx.item.key === a.key) {
          slowCtx = ctx
          return hold.promise.then(() => { ctx.options.onPrepared?.(); return { kind: 'removed' } })
        }
        return defaultGateRun(ctx)
      },
    })
    const taskA = f.handlers.runInboxAction(a, 'complete')
    await flush()
    check(Boolean(slowCtx), 'slow archive reaches the gate')
    check(f.activity.preparing(a.key) && !f.activity.pending(a.key), 'archive directory preparation is visible without staging a hide')
    check(f.visible(a.key), 'preparing archive row stays visible')
    const taskB = f.handlers.runInboxAction(b, 'delete')
    await taskB
    check(!f.visible(b.key), 'unrelated delete completes while archive preparation is slow')
    check(f.state.notices.at(-1) === '已移入垃圾箱', 'unrelated delete reports its own success')
    check(f.activity.preparing(a.key) && f.visible(a.key), 'slow preparation is still untouched by the unrelated action')
    hold.resolve()
    await taskA
    check(!f.visible(a.key), 'archive row is removed only after the slow gate succeeds')
    check(f.state.notices.at(-1) === '已移入“归档”文件夹', 'archive reports success after preparation')
    check(!f.activity.claimed(a.key) && !f.activity.pending(a.key) && !f.activity.preparing(a.key), 'archive release clears its own state')
    check(f.state.removedKeys.length === 2, 'exactly the two successful removals remove rows')
  }

  // 2. A real delete dialog, not mere preparation, is the only mutex.
  scenarios.push('delete-dialog-is-the-only-mutex-and-cancel-keeps-row')
  coverage.push('cancel delete: no stage, row retained, no success notice; only an open dialog blocks others')
  {
    const a = makeSeek(7), b = makeExternal('9'), c = makeSeek(8)
    const dialog = deferred()
    const f = fixture({ items: [a, b, c], sourceIds: ['seek:1', 'external:acct'], confirms: [dialog] })
    const cScope = f.markUncertain(c.key)
    check(f.activity.uncertain(c.key) && f.gateLocked(cScope, c.key), 'synthetic new problem starts locked and uncertain')
    const taskA = f.handlers.runInboxAction(a, 'delete')
    await flush()
    check(f.activity.confirming(), 'first delete dialog holds confirmation state')
    check(f.state.gateCalls.length === 0, 'delete has not reached the gate while the dialog is open')
    check(f.state.confirmTitles.length === 1, 'exactly one delete dialog is open')
    await f.handlers.runInboxAction(b, 'delete')
    check(f.state.gateCalls.length === 0, 'unrelated delete is rejected while a real dialog is open')
    check(f.visible(b.key) && f.state.notices.length === 0, 'rejected unrelated delete keeps its row and reports no success')
    const unlockDialogCount = f.state.confirmTitles.length
    await f.handlers.unlockInboxAction(c)
    check(f.state.confirmTitles.length === unlockDialogCount && f.state.acknowledgeCalls.length === 0, 'unlock cannot open or acknowledge while another real dialog is open')
    check(f.activity.uncertain(c.key) && f.gateLocked(cScope, c.key), 'blocked unlock leaves the existing lock intact')
    dialog.resolve(false)
    await taskA
    check(!f.activity.confirming() && !f.activity.claimed(a.key) && !f.activity.pending(a.key) && !f.activity.preparing(a.key), 'delete cancellation releases every lock')
    check(f.visible(a.key), 'cancelled delete keeps the canonical row')
    check(f.state.notices.length === 0, 'cancelled delete never reports success')
    check(f.state.removedKeys.length === 0 && f.state.gateCalls.length === 0, 'cancelled delete never stages, gates or removes')
    const taskB = f.handlers.runInboxAction(b, 'delete')
    await taskB
    check(!f.visible(b.key) && f.state.notices.at(-1) === '已移入垃圾箱', 'the same unrelated action proceeds after the dialog closes')
  }

  // 3. Archive creation confirmation is the only mutex; cancellation preserves the row.
  scenarios.push('archive-create-dialog-mutex-and-cancel')
  coverage.push('slow directory listing itself is not mutually exclusive; creation dialog is; cancel never stages')
  {
    const a = makeSeek(7), b = makeExternal('9')
    const dialog = deferred()
    let confirmingBeforeDialog = null
    const f = fixture({
      items: [a, b], sourceIds: ['seek:1', 'external:acct'], confirms: [dialog],
      runGate: async ctx => {
        if (ctx.item.key !== a.key) return defaultGateRun(ctx)
        confirmingBeforeDialog = ctx.activity.confirming()
        const accepted = await ctx.options.confirmCreateSeekArchive()
        if (!accepted) return { kind: 'cancelled' }
        ctx.options.onPrepared?.()
        return { kind: 'removed' }
      },
    })
    const taskA = f.handlers.runInboxAction(a, 'complete')
    await flush()
    check(confirmingBeforeDialog === false, 'slow directory listing does not open the mutex by itself')
    check(f.activity.confirming(), 'archive creation dialog opens the mutex only when actually shown')
    check(f.activity.preparing(a.key) && f.visible(a.key), 'creation confirmation keeps the row visible and marked preparing')
    const gateCalls = f.state.gateCalls.length
    await f.handlers.runInboxAction(b, 'delete')
    check(f.state.gateCalls.length === gateCalls, 'unrelated action is blocked only while the creation dialog is open')
    check(f.visible(b.key) && f.state.notices.length === 0, 'blocked unrelated action has no side effect')
    dialog.resolve(false)
    await taskA
    check(!f.activity.confirming() && !f.activity.preparing(a.key) && !f.activity.pending(a.key), 'cancelled creation releases confirmation and preparation')
    check(f.visible(a.key), 'cancelled archive keeps the row')
    check(f.state.notices.length === 0 && f.state.removedKeys.length === 0, 'cancelled archive does not stage, remove or report success')
    check(!f.env.previewArchiveReady.current, 'cancelled creation never marks the archive ready')
    const taskB = f.handlers.runInboxAction(b, 'delete')
    await taskB
    check(!f.visible(b.key) && f.state.notices.at(-1) === '已移入垃圾箱', 'unrelated action proceeds after the creation dialog closes')
  }

  // 4. Confirmation -> prepared/staged only then -> success removal.
  scenarios.push('confirmed-archive-stages-then-removes')
  coverage.push('after confirmation, submit/stage happens before gate success; detail closes at submit')
  {
    const a = makeSeek(7)
    const dialog = deferred()
    const f = fixture({
      items: [a], sourceIds: ['seek:1'], confirms: [dialog], activeMail: a,
      runGate: async ctx => {
        const accepted = await ctx.options.confirmCreateSeekArchive()
        if (!accepted) return { kind: 'cancelled' }
        ctx.options.onPrepared?.()
        f.state.preparedSnapshot = {
          pending: ctx.activity.pending(a.key),
          preparing: ctx.activity.preparing(a.key),
          removeCalls: f.state.removedKeys.length,
          successNotices: f.state.notices.length,
          visible: ctx.activity.presentation(ctx.activity.project(f.state.items), 'all').some(item => item.key === a.key),
          activeMail: f.state.activeMail,
        }
        return { kind: 'removed' }
      },
    })
    const task = f.handlers.runInboxAction(a, 'complete', true)
    await flush()
    check(f.activity.confirming() && f.activity.preparing(a.key), 'archive creation dialog and preparation are both active before confirmation')
    dialog.resolve(true)
    await task
    const snapshot = f.state.preparedSnapshot
    check(Boolean(snapshot), 'gate observed the prepared callback')
    check(snapshot.pending && !snapshot.preparing, 'approved creation submits and clears preparation before gate success')
    check(snapshot.removeCalls === 0 && snapshot.successNotices === 0, 'staging happens before any removal or success notice')
    check(snapshot.visible === false, 'staged archive hides the row from presentation')
    check(snapshot.activeMail === null, 'detail reader closes at staged submit')
    check(!f.visible(a.key), 'successful archive remains removed after release')
    check(f.state.notices.at(-1) === '已移入“归档”文件夹', 'successful archive reports exactly one success')
    check(f.state.removedKeys.length === 1 && f.state.removedKeys[0] === a.key, 'successful archive removes the exact row once')
    check(!f.activity.claimed(a.key) && !f.activity.pending(a.key) && !f.activity.preparing(a.key) && !f.activity.confirming(), 'successful archive releases all activity state')
  }

  // 5. Failure after staging restores the canonical row and reports a problem, never success.
  scenarios.push('staged-failure-restores-row')
  coverage.push('archive/delete failure after submit restores the row and replaces success with a problem')
  {
    const a = makeSeek(7)
    const f = fixture({
      items: [a], sourceIds: ['seek:1'], confirms: [true],
      runGate: async ctx => {
        const accepted = await ctx.options.confirmCreateSeekArchive()
        if (!accepted) return { kind: 'cancelled' }
        ctx.options.onPrepared?.()
        throw new InboxActionError('合成归档写入失败', false)
      },
    })
    await f.handlers.runInboxAction(a, 'complete')
    check(f.state.items.some(item => item.key === a.key), 'failed archive keeps the canonical header')
    check(f.visible(a.key), 'failed archive restores the visible row after release')
    check(f.state.removedKeys.length === 0, 'failed archive never removes the row')
    check(f.state.notices.length === 0, 'failed archive never reports success')
    check(f.state.problems.some(problem => problem.item.key === a.key && problem.message === '合成归档写入失败'), 'failed archive reports the exact problem')
    check(!f.activity.claimed(a.key) && !f.activity.pending(a.key) && !f.activity.preparing(a.key), 'failed archive releases staged and prepared state')
    check(!f.activity.uncertain(a.key) && f.state.error === '', 'definite failure is not marked uncertain and does not replace the screen error')

    const b = makeExternal('9')
    const d = fixture({
      items: [b], sourceIds: ['external:acct'], confirms: [true],
      runGate: () => { throw new InboxActionError('合成删除失败', false) },
    })
    await d.handlers.runInboxAction(b, 'delete')
    check(d.visible(b.key), 'failed delete restores the staged row')
    check(d.state.notices.length === 0 && d.state.removedKeys.length === 0, 'failed delete reports no success and removes nothing')
    check(d.state.problems.some(problem => problem.message === '合成删除失败'), 'failed delete reports the gate problem')
    check(!d.activity.claimed(b.key) && !d.activity.pending(b.key), 'failed delete releases its own locks')
  }

  // 6. Credential switch: old finally must not touch a different new-scope action.
  scenarios.push('credential-switch-finally-does-not-pollute-new-scope')
  coverage.push('old scope failure/finally leaves a different-key new-scope action claimed and preparing; the late old failure removes neither row')
  {
    const a = makeSeek(7), b = makeSeek(8)
    const holdA = deferred(), holdB = deferred()
    const f = fixture({
      items: [a, b], sourceIds: ['seek:1'],
      runGate: ctx => {
        if (ctx.scope === 'seek-scope:cred-A' && ctx.item.key === a.key) return holdA.promise
        if (ctx.scope === 'seek-scope:cred-B' && ctx.item.key === b.key) {
          return holdB.promise.then(() => { ctx.options.onPrepared?.(); return { kind: 'removed' } })
        }
        return defaultGateRun(ctx)
      },
    })
    const taskA = f.handlers.runInboxAction(a, 'complete')
    await flush()
    check(f.activity.preparing(a.key) && f.activity.claimed(a.key), 'old-scope archive is in flight')
    f.setCredential('cred-B')
    check(f.scopeOf(a) === 'seek-scope:cred-B', 'credential switch re-scopes the item')
    const taskB = f.handlers.runInboxAction(b, 'complete')
    await flush()
    check(f.activity.claimed(b.key) && f.activity.preparing(b.key), 'new-scope action starts independently')
    check(f.state.gateCalls.some(call => call.scope === 'seek-scope:cred-B' && call.key === b.key), 'new-scope action reaches its new gate')
    holdA.reject(new InboxActionError('合成账户切换失败', false))
    await taskA
    check(f.activity.claimed(b.key) && f.activity.preparing(b.key), 'old finally preserves the new-scope claim and preparation')
    check(f.state.problems.some(problem => problem.item.key === a.key && problem.scope === 'seek-scope:cred-A'), 'late old failure is reported in its original scope')
    check(f.state.error.includes('账户状态已变化'), 'late old failure asks the user to verify the old provider')
    check(f.visible(a.key) && f.visible(b.key), 'late old failure removes neither old nor new rows')
    check(f.state.notices.length === 0, 'late old failure cannot show a success notice')
    holdB.resolve()
    await taskB
    check(!f.visible(b.key), 'new-scope action still removes its row after the old finally')
    check(f.visible(a.key), 'old-scope failed row remains independently visible')
    check(f.state.notices.at(-1) === '已移入“归档”文件夹', 'new-scope action still reports its own success')
    check(!f.activity.claimed(b.key) && !f.activity.pending(b.key) && !f.activity.preparing(b.key), 'new-scope action releases normally')
  }

  // 7. Same key, new scope: old release must preserve the new scope's uncertainty and gate lock.
  scenarios.push('credential-switch-preserves-new-scope-uncertainty')
  coverage.push('old-scope finally does not clear new-scope uncertain/gate lock; unlock uses the new scope')
  {
    const a = makeSeek(7)
    const hold = deferred()
    const f = fixture({
      items: [a], sourceIds: ['seek:1'],
      runGate: ctx => ctx.scope === 'seek-scope:cred-A' && ctx.item.key === a.key ? hold.promise : defaultGateRun(ctx),
    })
    const taskA = f.handlers.runInboxAction(a, 'complete')
    await flush()
    f.setCredential('cred-B')
    const newScope = f.markUncertain(a.key)
    check(newScope === 'seek-scope:cred-B', 'new-scope uncertainty is bound to the current credential scope')
    const gateCallsBefore = f.state.gateCalls.length
    await f.handlers.runInboxAction(a, 'complete')
    check(f.state.gateCalls.length === gateCallsBefore, 'new-scope action is blocked by the new-scope uncertainty')
    check(f.state.problems.some(problem => problem.item.key === a.key && problem.message.includes('待核对')), 'blocked new-scope action explains the unknown result')
    hold.reject(new InboxActionError('合成旧账户失败', false))
    await taskA
    check(f.activity.uncertain(a.key) && f.gateLocked('seek-scope:cred-B', a.key), 'old finally does not clear the new scope uncertainty or gate lock')
    check(f.visible(a.key), 'same key remains visible while uncertainty is preserved')
    check(f.state.confirmTitles.length === 0, 'old failure opens no unlock or retry dialog')
    await f.handlers.unlockInboxAction(a)
    check(!f.activity.uncertain(a.key) && !f.gateLocked('seek-scope:cred-B', a.key), 'unlock clears the new-scope uncertainty after explicit confirmation')
    check(f.state.acknowledgeCalls.some(call => call.scope === 'seek-scope:cred-B' && call.key === a.key), 'unlock acknowledges the new-scope gate')
    check(!f.state.problems.some(problem => problem.item.key === a.key), 'successful unlock removes the key problem')
  }

  // 8. Unlock during preparation or gate busy must keep the lock.
  scenarios.push('unlock-preparing-or-busy-keeps-lock')
  coverage.push('anyPreparing blocks unlock before dialog; gate busy acknowledgement failure preserves uncertainty')
  {
    const a = makeSeek(7), c = makeSeek(8)
    const hold = deferred()
    const f = fixture({
      items: [a, c], sourceIds: ['seek:1'], confirms: [true],
      runGate: ctx => ctx.item.key === a.key ? hold.promise : defaultGateRun(ctx),
    })
    const cScope = f.markUncertain(c.key)
    const taskA = f.handlers.runInboxAction(a, 'complete')
    await flush()
    check(f.activity.preparing(a.key) && f.activity.anyPreparing(), 'another archive is preparing')
    const confirmCount = f.state.confirmTitles.length
    await f.handlers.unlockInboxAction(c)
    check(f.state.confirmTitles.length === confirmCount && f.state.acknowledgeCalls.length === 0, 'preparing blocks unlock before any dialog or acknowledgement')
    check(f.activity.uncertain(c.key) && f.gateLocked(cScope, c.key), 'preparing cannot clear the uncertain lock')
    hold.resolve({ kind: 'cancelled' })
    await taskA
    check(!f.activity.anyPreparing(), 'preparation ends after the slow action settles')

    await f.handlers.unlockInboxAction(c)
    check(!f.activity.uncertain(c.key) && !f.gateLocked(cScope, c.key), 'unlock succeeds when preparation is over and the gate agrees')
    const acknowledged = f.state.acknowledgeCalls.length

    f.activity.markUncertain(c.key, cScope)
    f.lock(cScope, c.key)
    f.setBusy(cScope, c.key, true)
    await f.handlers.unlockInboxAction(c)
    check(f.state.confirmTitles.at(-1) === '已核对服务商记录？', 'busy unlock still asks for explicit verification')
    check(f.state.acknowledgeCalls.length === acknowledged + 1, 'busy unlock reaches the gate acknowledgement')
    check(f.activity.uncertain(c.key) && f.gateLocked(cScope, c.key), 'busy gate acknowledgement failure keeps both locks')
    f.setBusy(cScope, c.key, false)

    const acknowledges = f.state.acknowledgeCalls.length
    f.activity.markUncertain(c.key, cScope)
    f.lock(cScope, c.key)
    f.env.Dialog.confirm = () => { f.state.confirmTitles.push('forced-cancel'); return Promise.resolve(false) }
    await f.handlers.unlockInboxAction(c)
    check(f.state.acknowledgeCalls.length === acknowledges, 'cancelled unlock never acknowledges the gate')
    check(f.activity.uncertain(c.key) && f.gateLocked(cScope, c.key), 'cancelled unlock keeps the lock')
  }

  console.log(JSON.stringify({
    suite: 'seek-archive-ui-handler-guards',
    passed: true,
    assertions,
    scenarios,
    coverage,
    extraction: {
      handlers: 'unified-ui.tsx runInboxAction + unlockInboxAction verbatim',
      handlerStrips: [
        'runInboxAction(item: UnifiedMail, kind: InboxAction, fromDetail = false) -> (item, kind, fromDetail = false)',
        'unlockInboxAction(item: UnifiedMail) -> (item)',
        'externalMailService.cacheScope(item.accountId!) -> cacheScope(item.accountId)',
      ],
      uiHelpers: 'unified-ui.tsx removeUnified + dismissActionProblem + reportActionProblem + showActionNotice verbatim',
      helperStrips: [
        'removeUnified(key: string, ...) -> removeUnified(key, ...)',
        'dismissActionProblem(key: string) -> dismissActionProblem(key)',
        'reportActionProblem(item: UnifiedMail, text: string, ...) -> reportActionProblem(item, text, ...)',
        'showActionNotice(message: string) -> showActionNotice(message)',
      ],
      activity: 'inbox-action-activity.ts InboxActionActivity class executed',
      activityStrips: activityStrips.map(pair => pair[0]),
      capability: 'inbox-actions.ts seekIdentity + inboxActionCapabilities executed',
      key: 'aggregate-inbox.ts unifiedKey executed',
    },
    fakes: ['Dialog', 'InboxActionGate/run/acknowledge', 'App state setters', 'refs', 'externalMailService.cacheScope'],
    limitations: [
      'Not a native UI, gesture, rendering or real Dialog test.',
      'The real InboxActionGate and SeekArchiveFolderResolver are replaced at the handler boundary; their internal port/retry behavior is covered separately by qa-seek-archive-folder-tests.ts.',
      'The updated/read result branch is not exercised; seekUnified/applyInboxUpdate throw if a removal-only scenario reaches them.',
      'inflightKeys in the production activity class is key-global, not scope-keyed; this suite asserts scoped claim/preparing survival but does not assert inflight survival across the same key in two scopes.',
      'No network, Keychain, SQLite, file writes, native UI or user mailbox access.',
    ],
    classification: 'exact extracted production handlers, UI helpers and activity class with only named TS annotations removed; in-memory fakes for native/state/gate ports',
    realMailboxAccesses: 0,
    realNativeUIAccesses: 0,
    realKeychainAccesses: 0,
    realStorageWrites: 0,
    realNetworkRequests: 0,
  }))
}
main().catch(error => {
  console.error('FAILED_MESSAGE=' + String(error && error.message ? error.message : error))
  if (error && error.stack) console.error(error.stack)
  process.exitCode = 1
})
