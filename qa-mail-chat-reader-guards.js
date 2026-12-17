// Executes saved production load/close/open-reference action bodies. No native touches or real IO.
const fs = require('fs'), path = require('path')
const reader = fs.readFileSync(path.join(__dirname, 'mail-chat-reader.tsx'), 'utf8')
const chat = fs.readFileSync(path.join(__dirname, 'mail-chat-ui.tsx'), 'utf8')
const inbox = fs.readFileSync(path.join(__dirname, 'unified-ui.tsx'), 'utf8')
const surface = fs.readFileSync(path.join(__dirname, 'spark-reader.tsx'), 'utf8')
let checks = 0
function check(value, label) { if (!value) throw new Error('FAIL: ' + label); checks++ }
function extract(text, start, end) { const a = text.indexOf(start), b = text.indexOf(end, a + start.length); if (a < 0 || b < 0) throw new Error('production contract changed'); return text.slice(a, b).trim() }
const actions = {
  load: extract(reader, 'async function load(', 'function close()'),
  close: extract(reader, 'function close()', 'useEffect(() =>'),
  open: extract(chat, 'async function openReference(', 'async function executeAction(').replace('reference: MailChatReference', 'reference').replace('<ChatSourceExcerpt reference={reference} />', '({ kind: "excerpt", reference })'),
}
function bind(name, env) { return new Function('env', 'with (env) { return (' + actions[name] + ') }')(env) }
function deferred() { let resolve, reject; const promise = new Promise((ok, no) => { resolve = ok; reject = no }); return { promise, resolve, reject } }
const full = { mail: { fromAddress: 'fixture@example.test', bodyHtml: '<p>完整正文</p>' }, plainText: '完整段落。'.repeat(900) + 'FULL-END' }
function environment() {
  const counts = { reads: 0, sets: 0, dismiss: 0 }, seen = []
  const env = {
    mounted: { current: true }, sequence: { current: 0 }, pending: { current: false }, current: true,
    STALE: '账户状态变化', UNAVAILABLE: '邮件不可用', content: null, loading: true, error: '',
    pageCurrent: () => env.mounted.current && env.current,
    port: { current: async (current, force) => { counts.reads++; seen.push({ current, force }); return full } },
    setContent: value => { counts.sets++; env.content = value }, setError: value => { counts.sets++; env.error = value }, setLoading: value => { counts.sets++; env.loading = value },
    dismiss: () => { counts.dismiss++ },
  }
  return { env, counts, seen }
}
function chatEnvironment() {
  const env = { pending: { current: false }, modal: { current: false }, mounted: { current: true }, alive: true, notice: '', sourcePresentations: 0, fullPresentations: 0, sessionRef: { current: [{ id: 1, turns: [{ text: '保留对话' }] }] } }
  env.pageCurrent = () => env.mounted.current && env.alive
  env.setNotice = value => { env.notice = value }
  env.Navigation = { present: async node => { env.sourcePresentations++; env.node = node } }
  env.onOpenMail = async (reference, current) => { env.fullPresentations++; env.opened = { reference, current } }
  return env
}
async function main() {
  let { env, counts, seen } = environment()
  await bind('load', env)()
  check(counts.reads === 1 && seen[0].force === false && seen[0].current(), 'first mount performs one non-forced interactive read with live predicate')
  check(env.content === full && env.content.plainText.endsWith('FULL-END') && env.content.plainText.length > 4000, 'view commits the full object without excerpt or slicing')
  check(!env.loading && !env.pending.current && !env.error, 'successful read releases loading and lock')
  await bind('load', env)(true)
  check(counts.reads === 2 && seen[1].force === true, 'retry requests fresh complete content')
  ;({ env, counts } = environment()); env.current = false; await bind('load', env)()
  check(counts.reads === 0 && env.content === null && env.error === env.STALE && !env.loading, 'stale host fails closed before complete-body IO')
  ;({ env, counts } = environment()); env.mounted.current = false; await bind('load', env)()
  check(counts.reads === 0 && counts.sets === 0, 'unmounted view performs no IO or state updates')
  ;({ env, counts } = environment()); const waiting = deferred(); let live
  env.port.current = async current => { counts.reads++; live = current; return waiting.promise }
  const first = bind('load', env)(); await bind('load', env)(true)
  check(counts.reads === 1 && env.loading && env.pending.current, 'rapid repeat retry cannot start duplicate reader IO')
  const beforeClose = counts.sets; bind('close', env)(); waiting.resolve(full); await first
  check(!live() && counts.dismiss === 1 && !env.mounted.current, 'return to assistant immediately invalidates provider predicate and closes only reader')
  check(env.content === null && counts.sets === beforeClose && !env.pending.current, 'late body after close is discarded with no state writes')
  ;({ env, counts } = environment()); const stale = deferred(); env.port.current = async () => stale.promise
  const changed = bind('load', env)(); env.current = false; stale.resolve(full); await changed
  check(env.content === null && env.error === env.STALE && !env.loading && !env.pending.current, 'identity change during await discards full body and releases lock')
  ;({ env, counts } = environment()); env.port.current = async () => { throw new Error('PRIVATE_ACCOUNT_SECRET') }; await bind('load', env)()
  check(env.error === env.UNAVAILABLE && !JSON.stringify(env).includes('PRIVATE_ACCOUNT_SECRET') && !env.loading && !env.pending.current, 'provider errors are sanitized and retry stays usable')
  env.port.current = async () => full; await bind('load', env)(true)
  check(env.content === full && !env.error && !env.loading, 'failed read can recover by explicit retry')
  ;({ env } = environment()); const failed = deferred(); env.port.current = async () => failed.promise
  const unmounted = bind('load', env)(); bind('close', env)(); failed.reject(new Error('PRIVATE_LATE_ERROR')); await unmounted
  check(env.content === null && !env.error, 'late rejection after close neither leaks error nor commits state')
  let host = chatEnvironment(), ref = { item: { key: 'synthetic', subject: '合成历史邮件' }, excerpt: 'short' }, snapshot = host.sessionRef.current
  await bind('open', host)(ref)
  check(host.fullPresentations === 1 && host.sourcePresentations === 0 && host.opened.reference === ref, 'source tap dispatches complete reader instead of excerpt page')
  check(host.opened.current() && host.sessionRef.current === snapshot && host.sessionRef.current[0].turns[0].text === '保留对话', 'reader receives assistant lifetime and leaves sessions untouched')
  host.alive = false
  check(!host.opened.current() && !host.modal.current, 'reader current follows host invalidation and modal releases after return')
  host = chatEnvironment(); const modal = deferred(); host.onOpenMail = async () => { host.fullPresentations++; return modal.promise }
  const open = bind('open', host)(ref); await bind('open', host)(ref)
  check(host.fullPresentations === 1 && host.modal.current, 'duplicate source taps cannot present two readers')
  modal.resolve(); await open
  check(!host.modal.current, 'closing full reader unlocks assistant actions')
  host = chatEnvironment(); host.pending.current = true; await bind('open', host)(ref)
  check(!host.fullPresentations && !host.sourcePresentations, 'in-progress AI task blocks conflicting presentation')
  host = chatEnvironment(); host.alive = false; await bind('open', host)(ref)
  check(!host.fullPresentations && host.notice.includes('账户'), 'stale source tap is rejected before presentation')
  host = chatEnvironment(); host.onOpenMail = async () => { throw new Error('PRIVATE_ERROR') }; await bind('open', host)(ref)
  check(!host.modal.current && !host.notice.includes('PRIVATE_ERROR') && host.notice.includes('暂不可用'), 'presentation failure is sanitized and unlocks')
  host = chatEnvironment(); host.onOpenMail = undefined; await bind('open', host)(ref)
  check(host.sourcePresentations === 1 && host.node.kind === 'excerpt', 'excerpt fallback is kept for standalone legacy previews without a full reader port')
  const assistant = extract(inbox, 'async function openAssistant()', 'async function compose()')
  check(assistant.includes('onOpenMail={source ?') && assistant.includes('<MailChatReader') && assistant.includes('source.readFull(reference.item, reading, force)'), 'production all-account source is explicitly wired to complete reader')
  check(!/setActiveMail|dismiss\(|replaceTurns|Script.exit/.test(assistant), 'opening source never dismisses or recreates chat and never routes through inbox mutation reader')
  check(reader.includes('readOnly') && reader.includes('onRead={() => {}} onFlag={() => {}}') && !/onDelete=|onReply=|onForward=|onComplete=/.test(reader), 'full reader exposes no mail writes or compose actions')
  check(!/reference\.excerpt|bodyChars|\.slice\(|requestCloud|requestScripting|MailChatTask|Script.exit/.test(reader), 'full page neither slices body, uploads it to AI nor exits the host script')
  check(reader.includes('返回 AI 助理') && reader.includes('preferredColorScheme={appearance}') && surface.includes('label={backLabel}'), 'return label and light/dark appearance propagate to shared native reader')
  check(chat.includes('查看完整邮件') && chat.includes('只读打开完整正文，返回后保留当前对话'), 'complete-mail affordance and accessibility hint are visible')
  check(reader.includes('完整正文尚未读取') && reader.includes('seek-chat-reader-error'), 'failed full read cannot silently masquerade excerpt as complete mail')
  check(reader.includes('return () => { mounted.current = false; sequence.current++; pending.current = false }'), 'unmount invalidates async body work')
  console.log(JSON.stringify({ suite: 'mail-chat-full-reader-actions', passed: checks, liveMailReads: 0, liveModelCalls: 0, mutations: 0, nativeTouchTests: false }))
}
main().catch(error => { console.error(String(error)); process.exitCode = 1 })
