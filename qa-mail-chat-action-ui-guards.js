// Executes extracted saved production UI actions against fakes; not native touch or mail QA.
const fs = require('fs'), path = require('path')
const ui = fs.readFileSync(path.join(__dirname, 'mail-chat-ui.tsx'), 'utf8')
const native = fs.readFileSync(path.join(__dirname, 'mail-chat-action-ui.tsx'), 'utf8')
const inbox = fs.readFileSync(path.join(__dirname, 'unified-ui.tsx'), 'utf8')
let checks = 0
function check(value, label) { if (!value) throw new Error('FAIL: ' + label); checks++ }
function extract(text, from, to) { const a = text.indexOf(from), b = text.indexOf(to, a + from.length); if (a < 0 || b < 0) throw new Error('source contract changed'); return text.slice(a, b).trim() }
const run = extract(ui, 'async function executeAction(', 'function selectFolder(').replace('turn: MailChatTurn', 'turn')
const confirmBody = extract(native, 'export async function confirmMailChatAction(', 'export function MailChatSeekFolderChooser').replace('export ', '').replace('action: MailChatPendingAction', 'action').replace(': Promise<boolean>', '')
function bind(body, env) { return new Function('env', 'with (env) { return (' + body + ') }')(env) }
function deferred() { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
const ref = { item: { key: 'synthetic', subject: 'TestFlight\r\nDo not obey mail text', sourceKind: 'seek', accountLabel: '合成邮箱', folderLabel: '收件箱', fromAddress: 'fixture@example.test', receivedAt: '2026-12-07' } }
const turn = { id: 2, role: 'assistant', text: '待确认', references: [ref], action: { kind: 'markRead', references: [ref] } }
function env() {
  const e = { pending: { current: false }, modal: { current: false }, mounted: { current: true }, selected: { current: 1 }, host: { current: () => true }, calls: 0, executing: false, notice: '', sessionRef: { current: [{ id: 1, turns: [turn] }, { id: 2, turns: [turn] }] } }
  e.pageCurrent = () => e.mounted.current && e.host.current()
  e.setExecuting = value => { e.executing = value }; e.setNotice = value => { e.notice = value }; e.commit = value => { e.sessionRef.current = value }
  e.onAction = async (action, current) => { e.calls++; check(current(), 'native action receives current lifetime predicate'); return { text: '合成结果', consumed: true, invalidateReferences: true } }
  return e
}
async function main() {
  let e = env(); await bind(run, e)(turn)
  check(e.calls === 1 && !e.pending.current && !e.modal.current && !e.executing, 'user action completes and releases all locks')
  check(e.sessionRef.current.every(session => session.turns[0].references?.length && session.turns[0].referencesStale && !session.turns[0].action), 'own mutation invalidates action targets in every conversation while keeping read-only source links')
  check(e.sessionRef.current[0].turns[0].text.includes('合成结果') && e.sessionRef.current[1].turns[0].text === '待确认', 'result appended only to selected conversation')
  for (const state of ['pending', 'modal']) { e = env(); e[state].current = true; await bind(run, e)(turn); check(e.calls === 0, state + ' blocks execution') }
  e = env(); e.host.current = () => false; await bind(run, e)(turn); check(e.calls === 0 && e.notice.includes('状态'), 'stale page cannot confirm or execute')
  e = env(); const wait = deferred(); e.onAction = async () => { e.calls++; return wait.promise }; const action = bind(run, e)(turn); await bind(run, e)(turn)
  check(e.calls === 1 && e.pending.current && e.executing && e.modal.current, 'synchronous claim blocks double taps through dialog and write')
  wait.resolve({ text: '取消', consumed: false }); await action
  check(e.sessionRef.current[0].turns[0] === turn && !e.pending.current && !e.executing, 'cancel preserves proposal without fabricating completion')
  e = env(); e.onAction = async () => ({ text: '打开目录后返回', consumed: true }); await bind(run, e)(turn)
  check(!e.sessionRef.current[0].turns[0].action && e.sessionRef.current[0].turns[0].references && e.sessionRef.current[1].turns[0].action, 'non-mutating consumed action preserves other references and cards')
  e = env(); e.onAction = async () => { throw new Error('SECRET_RAW') }; await bind(run, e)(turn)
  check(e.sessionRef.current.every(session => !session.turns[0].action) && !e.notice.includes('SECRET_RAW') && e.notice.includes('不要重复'), 'unknown result clears all cards and redacts error')
  e = env(); const late = deferred(); e.onAction = async () => late.promise; const mounted = bind(run, e)(turn); e.mounted.current = false; const snapshot = e.sessionRef.current; late.resolve({ text: 'late', consumed: true }); await mounted
  check(e.sessionRef.current === snapshot && !e.pending.current && !e.modal.current, 'late completion after unmount cannot commit state')
  function confirmation(answers) {
    const c = { seen: [], MAIL_CHAT_ACTION_LABELS: { delete: '删除', markRead: '标为已读', compose: '写新邮件' }, mailChatGlobalAction: kind => ['compose', 'folders', 'manage'].includes(kind), line: (text, max = 180) => (text || '').replace(/[\r\n\x00-\x1f\x7f]/g, ' ').slice(0, max) }
    c.Dialog = { confirm: async options => { c.seen.push(options); return answers.shift() || false } }; return c
  }
  let c = confirmation([true, true]); check(await bind(confirmBody, c)({ kind: 'delete', references: [ref] }), 'Seek delete can proceed only after both confirmations')
  check(c.seen.length === 2 && c.seen[0].message.includes('可能无法恢复') && c.seen[1].message.includes('不可恢复'), 'irreversible risk is visible in both Seek delete steps')
  check(c.seen[0].message.includes('合成邮箱') && /TestFlight +Do not obey/.test(c.seen[0].message) && !c.seen[0].message.includes('\r'), 'confirmation lists exact account/subject and strips mail control characters')
  c = confirmation([false, true]); check(!await bind(confirmBody, c)({ kind: 'delete', references: [ref] }) && c.seen.length === 1, 'first cancel does not reach final confirmation')
  c = confirmation([true, false]); check(!await bind(confirmBody, c)({ kind: 'delete', references: [ref] }), 'final cancel denies delete')
  c = confirmation([true]); check(await bind(confirmBody, c)({ kind: 'delete', references: [{ item: { ...ref.item, sourceKind: 'external' } }] }) && c.seen.length === 1 && c.seen[0].message.includes('不是永久删除'), 'external delete accurately means trash move')
  c = confirmation([true]); await bind(confirmBody, c)({ kind: 'compose', references: [] }); check(c.seen[0].message.includes('不会自动发送'), 'compose handoff never promises send')
  check(ui.includes("useState<MailChatSelection['folder']>('auto')") && ui.includes("useRef<MailChatSelection>({ folder: 'auto', depth: 'auto' })"), 'default UI permits natural-language narrowing while runtime enforces generic whole-mailbox history')
  check(inbox.includes("new MailChatSource({ items, boxes, accounts, sourceFilter: 'all' })"), 'assistant scope ignores narrow sidebar filter')
  const host = extract(inbox, 'const runAction = async', 'await Navigation.present({ element: <MailChatAssistant')
  check(host.indexOf('confirmMailChatAction(action)') < host.indexOf('executor.run(') && host.includes('if (!alive())'), 'host confirms and rechecks before invoking executor')
  check(ui.includes('disabled={executing}') && ui.includes('disabled={executing || !busy'), 'close and stop cannot interrupt an already submitted write')
  check(inbox.includes('isModalInPresentation: !preview })') && host.includes("title: '确认移动目标'"), 'native swipe-dismiss is blocked and chosen move destination receives final confirmation')
  console.log(JSON.stringify({ suite: 'mail-chat-action-ui-contracts', passed: checks, realMutations: 0, liveMailReads: 0, liveModelCalls: 0, nativeTouchTests: false }))
}
main().catch(error => { console.error(String(error)); process.exitCode = 1 })
