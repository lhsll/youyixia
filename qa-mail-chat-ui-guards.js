// Extracted production action bodies, in-memory refs and fake task only. Not native touch QA.
const fs = require('fs')
const path = require('path')
const source = fs.readFileSync(path.join(__dirname, 'mail-chat-ui.tsx'), 'utf8')
let checks = 0
function check(value, label) { if (!value) throw new Error('FAIL: ' + label); checks++ }
function extract(start, end) {
  const at = source.indexOf(start), finish = source.indexOf(end, at + start.length)
  if (at < 0 || finish < 0) throw new Error('source contract changed')
  return source.slice(at, finish).trim().replace('let question: string', 'let question').replace('let running: MailChatTask | null = null', 'let running = null').replace('let port: MailChatPort', 'let port').replace('const asked: MailChatTurn', 'const asked')
}
const actions = { send: extract('async function send()', 'const suggestions ='), stop: extract('function stop()', 'function newChat()'), newChat: extract('function newChat()', 'async function history()'), selectFolder: extract('function selectFolder(', 'function selectDepth(').replace("value: MailChatSelection['folder']", 'value'), selectDepth: extract('function selectDepth(', 'async function send()').replace("value: MailChatSelection['depth']", 'value') }
function bind(name, env) { return new Function('env', 'with (env) { return (' + actions[name] + ') }')(env) }
function deferred() { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
const scripting = { kind: 'scripting', providerID: 'fixture-provider', modelId: 'fixture-model' }
const custom = { endpoint: 'https://fixture.example.test/v1/chat/completions', model: 'fixture', apiKey: 'synthetic' }
const reply = { text: '合成回答', references: [], notes: [] }
function environment(config = scripting) {
  const counts = { loads: 0, runs: 0, scripting: 0, custom: 0, cancel: 0, commits: 0 }
  const env = {
    pending: { current: false }, modal: { current: false }, mounted: { current: true }, job: { current: 0 }, task: { current: null }, selected: { current: 1 }, serial: { current: 1 }, turnSerial: { current: 100 },
    selection: { current: { folder: 'auto', depth: 'auto' } }, folder: 'auto', depth: 'auto', setFolder: value => { env.folder = value }, setDepth: value => { env.depth = value },
    sessionRef: { current: [{ id: 1, turns: [] }] }, input: '查找合成邮件', activeID: 1, preview: false, previewPort: undefined, busy: false, notice: '', stage: '', current: true,
    source: { scope: '合成', lookup: async () => ({ items: [], notes: [] }), read: async () => '' },
    MAIL_CHAT_LIMITS: { question: 2000, turns: 20, sessions: 8 },
    mailChatQuestion: value => { if (!value.trim() || value.length > 2000) throw new Error('question limit'); return value.trim() },
    loadLanguageAIConfig: () => { counts.loads++; return config },
    isScriptingLanguageConfig: value => value.kind === 'scripting',
    requestScriptingLanguage: async (value) => { counts.scripting++; env.lastConfig = value; return 'fixture' },
    requestCloudLanguage: async (value) => { counts.custom++; env.lastConfig = value; return 'fixture' },
    setBusy: value => { env.busy = value }, setNotice: value => { env.notice = value }, setStage: value => { env.stage = value }, setInput: value => { env.input = value }, setActiveID: value => { env.activeID = value },
    pageCurrent: () => env.mounted.current && env.current,
    replaceTurns: (id, turns) => { counts.commits++; env.sessionRef.current = env.sessionRef.current.map(session => session.id === id ? { ...session, turns } : session) },
    commit: next => { env.sessionRef.current = next },
    MailChatTask: class { cancel() { counts.cancel++ }; async run(question, history, port, valid, stage, timeout, selection) { counts.runs++; env.seen = { question, history, port, selection }; if (valid()) stage('progress'); await port.request('system', 'user', { signal: {}, current: valid }); return reply } },
  }
  return { env, counts }
}
async function main() {
  let { env, counts } = environment()
  await bind('send', env)()
  check(counts.loads === 1 && counts.runs === 1 && counts.scripting === 1 && counts.custom === 0, 'saved Scripting model dispatched once')
  check(env.lastConfig === scripting, 'precise config object passed unchanged')
  check(env.sessionRef.current[0].turns.length === 2 && env.sessionRef.current[0].turns[1].text === reply.text, 'user and answer committed')
  check(!env.pending.current && !env.busy && env.task.current === null, 'completion releases all locks')
  ;({ env, counts } = environment(custom)); await bind('send', env)()
  check(counts.custom === 1 && counts.scripting === 0 && env.lastConfig === custom, 'explicit legacy custom config preserved without fallback')
  ;({ env, counts } = environment(null)); await bind('send', env)()
  check(counts.loads === 1 && counts.runs === 0 && counts.commits === 0 && !!env.input, 'missing config neither uploads nor clears input')
  check(!env.busy && !env.pending.current && env.notice.includes('AI 模型'), 'missing config offers recovery and unlocks')
  ;({ env, counts } = environment()); env.loadLanguageAIConfig = () => { throw new Error('配置不可读') }; await bind('send', env)()
  check(counts.runs === 0 && !env.busy && !env.pending.current, 'unreadable config fails closed and unlocks')
  ;({ env, counts } = environment()); env.current = false; await bind('send', env)()
  check(counts.loads === 0 && counts.runs === 0, 'stale host rejected before config IO')
  ;({ env, counts } = environment()); env.pending.current = true; await bind('send', env)()
  check(counts.loads === 0 && counts.runs === 0, 'pending ref blocks double click')
  ;({ env, counts } = environment()); env.modal.current = true; await bind('send', env)()
  check(counts.loads === 0 && counts.runs === 0, 'nested modal blocks send')
  ;({ env, counts } = environment()); env.input = 'x'.repeat(2001); await bind('send', env)()
  check(counts.loads === 0 && counts.runs === 0, 'question budget checked before config IO')
  ;({ env, counts } = environment()); env.loadLanguageAIConfig = () => { env.current = false; return scripting }; await bind('send', env)()
  check(counts.runs === 0 && counts.commits === 0 && !env.busy, 'identity invalidated during load prevents task')
  ;({ env, counts } = environment()); env.preview = true; await bind('send', env)()
  check(counts.loads === 0 && counts.runs === 0, 'empty preview never reads production config')
  ;({ env, counts } = environment()); env.preview = true; env.previewPort = { request: async () => 'synthetic' }; await bind('send', env)()
  check(counts.loads === 0 && counts.runs === 1 && counts.scripting === 0 && counts.custom === 0, 'interactive preview uses fake port only')
  ;({ env, counts } = environment()); env.sessionRef.current[0].turns = Array.from({ length: 20 }, (_, id) => ({ id, role: 'user', text: 'fixture' })); await bind('send', env)()
  check(counts.loads === 0 && counts.runs === 0, 'conversation budget checked before upload')
  ;({ env, counts } = environment()); env.sessionRef.current[0].turns = Array.from({ length: 19 }, (_, id) => ({ id, role: 'user', text: 'fixture' })); await bind('send', env)()
  check(counts.loads === 0 && counts.runs === 0, 'odd failed-turn count cannot overflow the 20-message cap')
  ;({ env, counts } = environment()); const waiting = deferred()
  env.MailChatTask = class { cancel() { counts.cancel++ }; async run() { counts.runs++; return waiting.promise } }
  const running = bind('send', env)(); await Promise.resolve(); await bind('send', env)()
  check(counts.runs === 1 && counts.loads === 1, 'in-flight duplicate cannot start another request')
  bind('stop', env)(); waiting.resolve(reply); await running
  check(counts.cancel === 1 && env.sessionRef.current[0].turns.length === 1, 'stopped late answer never commits')
  check(!env.pending.current && !env.busy && env.notice.includes('无法撤回'), 'stop releases UI and discloses billing limitation')
  ;({ env, counts } = environment()); const late = deferred()
  env.MailChatTask = class { cancel() {}; async run() { return late.promise } }
  const lost = bind('send', env)(); await Promise.resolve(); env.mounted.current = false; late.resolve(reply); await lost
  check(env.sessionRef.current[0].turns.length === 1, 'unmounted host discards answer')
  ;({ env, counts } = environment()); env.sessionRef.current[0].turns = [{ id: 1, role: 'user', text: 'first' }]; bind('newChat', env)()
  check(env.sessionRef.current.length === 2 && env.selected.current === 2 && env.activeID === 2, 'new chat preserves previous in-memory history')
  check(env.sessionRef.current[0].turns[0].text === 'first' && env.sessionRef.current[1].turns.length === 0, 'history isolated by chat ID')
  env.sessionRef.current = Array.from({ length: 8 }, (_, id) => ({ id: id + 1, turns: [{ role: 'user', text: 'fixture' }] })); bind('newChat', env)()
  check(env.sessionRef.current.length === 8 && env.notice.includes('8'), 'history budget does not silently evict conversations')
  ;({ env, counts } = environment()); bind('selectFolder', env)('trash'); bind('selectDepth', env)('history'); await bind('send', env)()
  check(env.seen.selection.folder === 'trash' && env.seen.selection.depth === 'history', 'scope/depth selection captured and passed to task')
  check(env.folder === 'trash' && env.depth === 'history' && counts.loads === 1, 'selecting scope does not itself load model or start IO')
  env.pending.current = true; bind('selectFolder', env)('all'); bind('selectDepth', env)('recent')
  check(env.selection.current.folder === 'trash' && env.selection.current.depth === 'history', 'in-flight task scope cannot change')
  env.pending.current = false; env.modal.current = true; bind('selectFolder', env)('inbox')
  check(env.selection.current.folder === 'trash', 'modal guard also blocks scope edits')
  const bottom = fs.readFileSync(path.join(__dirname, 'spark-bottom-actions.tsx'), 'utf8'), inbox = fs.readFileSync(path.join(__dirname, 'unified-ui.tsx'), 'utf8'), header = fs.readFileSync(path.join(__dirname, 'spark-components.tsx'), 'utf8')
  check(bottom.includes('action={assistant}') && bottom.includes('AI 助理') && !bottom.includes('action={search}'), 'bottom routes to real assistant')
  check(inbox.includes('assistant={() => { void openAssistant() }}') && inbox.includes('<MailChatAssistant'), 'inbox presents assistant')
  check(header.includes('搜索邮件') && header.includes('setSearching(true)'), 'top ordinary search preserved')
  check(!/Storage\.|FileManager\.|SQLite\.|startConversation|openURL/.test(source), 'chat has no history persistence, tool conversation or link execution')
  console.log(JSON.stringify({ suite: 'mail-chat-ui-actions', passed: checks, nativeTouchTests: false, liveModelCalls: 0, liveMailReads: 0, mutations: 0 }))
}
main().catch(error => { console.error(String(error)); process.exitCode = 1 })
