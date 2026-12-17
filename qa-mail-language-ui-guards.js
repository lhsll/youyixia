// Executes extracted production action bodies with in-memory refs/ports. Not native UI.
// New cloud contract: load the selected AI config and run once; no per-request consent.
const fs = require('fs')
const path = require('path')
const source = fs.readFileSync(path.join(__dirname, 'mail-language-ui.tsx'), 'utf8')
let checks = 0
function check(value, label) { if (!value) throw new Error('FAIL: ' + label); checks++ }
function defer() { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
function extract(start, end) {
  const at = source.indexOf(start), next = source.indexOf(end, at + start.length)
  if (at < 0 || next < 0) throw new Error('source contract changed')
  return source.slice(at, next).trim()
    .replace('let running: MailLanguageTask | null = null', 'let running = null')
    .replace('let cloud: LanguageAIConfig | null = null', 'let cloud = null')
    .replace('let cloud: CloudLanguageConfig | null = null', 'let cloud = null')
    .replace(' as Pasteboard.Item', '')
}
const actions = {
  generate: extract('async function generate()', 'async function copy()'),
  copy: extract('async function copy()', 'async function speak()'),
  apply: extract('async function apply()', 'async function settings()'),
}
function bind(name, env) { return new Function('env', 'with (env) { return (' + actions[name] + ') }')(env) }
const SCRIPTING_CONFIG = { kind: 'scripting', providerID: 'provider-a', modelId: 'model-a' }
const CLOUD_CONFIG = { endpoint: 'https://synthetic.example.test/v1/chat/completions', model: 'fixture', apiKey: 'SYNTHETIC' }
function configKind(value) { return value && value.kind === 'scripting' ? 'scripting' : 'cloud' }
function sameConfig(actual, expected) {
  if (!actual || !expected || configKind(actual) !== configKind(expected)) return false
  if (configKind(expected) === 'scripting') return actual.providerID === expected.providerID && actual.modelId === expected.modelId
  return actual.endpoint === expected.endpoint && actual.model === expected.model && actual.apiKey === expected.apiKey
}
function environment(config = SCRIPTING_CONFIG) {
  const counts = { runs: 0, loads: 0, confirms: 0, applied: 0, copied: 0, output: 0, cancelled: 0, dismissed: 0 }
  const env = {
    validateLanguageRequest: () => {}, MAX_LANGUAGE_INPUT: 12000, STALE: '邮件、账户或撰写内容已变化，请关闭此页后重新打开。',
    pending: { current: false }, mounted: { current: true }, job: { current: 0 }, task: { current: null }, applyLock: { current: false },
    stamp: 'request-snapshot', input: 'Synthetic body', scope: 'all', preview: false, engine: 'cloud', action: 'polish', target: 'en', translation: {},
    request: { text: 'Synthetic body', engine: 'cloud', action: 'polish', source: 'auto', target: 'en' },
    current: true, activeStamp: 'request-snapshot', busy: false, notices: [], output: null, previous: null, lastCloud: undefined,
    shown: { result: { text: 'Revised synthetic body' } },
    pageCurrent: () => env.mounted.current && env.current,
    valid: (token, stamp) => env.pageCurrent() && token === env.job.current && stamp === env.activeStamp,
    setBusy: value => { env.busy = value }, setNotice: value => { env.notices.push(value) },
    stopSpeech: () => {}, setPrevious: value => { env.previous = value }, setShowPrevious: () => {},
    setOutput: value => { env.output = value; counts.output++ },
    LANGUAGE_ACTIONS: [{ id: 'polish', title: '润色' }, { id: 'explain', title: '词句释义' }],
    loadLanguageAIConfig: () => { counts.loads++; return config },
    Dialog: { confirm: async () => { counts.confirms++; return true } },
    MailLanguageTask: class {
      cancel() { counts.cancelled++ }
      async run(request, host, cloud, current) {
        counts.runs++; env.lastCloud = cloud
        if (!current()) throw new Error('stale')
        return { text: 'Revised synthetic body', paragraphs: [], engine: request.engine, action: request.action }
      }
    },
    onApply: value => { counts.applied++; return true }, dismiss: () => { counts.dismissed++ },
    Pasteboard: { setItems: async (items, options) => { counts.copied++; env.clipboard = { items, options } } },
  }
  return { env, counts, config }
}
async function main() {
  let { env, counts, config } = environment(SCRIPTING_CONFIG)
  await bind('generate', env)()
  check(counts.loads === 1 && counts.runs === 1 && counts.output === 1, 'scripting config loads once and runs exactly once')
  check(counts.confirms === 0, 'cloud generate no longer asks for per-request confirmation')
  check(sameConfig(env.lastCloud, config), 'runtime receives the selected scripting providerID/modelId unchanged')
  check(!env.pending.current && !env.busy, 'normal task unlocks UI')

  ;({ env, counts, config } = environment(CLOUD_CONFIG))
  await bind('generate', env)()
  check(counts.loads === 1 && counts.runs === 1 && counts.confirms === 0 && sameConfig(env.lastCloud, config), 'legacy cloud config still runs directly without a second consent')

  ;({ env, counts, config } = environment())
  env.Dialog.confirm = async () => { counts.confirms++; throw new Error('generate must not confirm') }
  await bind('generate', env)()
  check(counts.runs === 1 && counts.output === 1 && counts.confirms === 0, 'generate never touches Dialog.confirm')

  ;({ env, counts } = environment())
  env.loadLanguageAIConfig = () => { counts.loads++; return null }
  await bind('generate', env)()
  check(counts.loads === 1 && counts.runs === 0 && counts.output === 0 && counts.confirms === 0, 'missing AI config sends nothing and never confirms')
  check(!env.pending.current && !env.busy && env.engine === 'cloud', 'missing config unlocks without switching engine')

  ;({ env, counts } = environment())
  env.loadLanguageAIConfig = () => { counts.loads++; throw new Error('AI 配置暂不可读') }
  await bind('generate', env)()
  check(counts.loads === 1 && counts.runs === 0 && counts.output === 0 && counts.confirms === 0, 'config read error sends nothing')
  check(env.notices.length > 0 && !env.pending.current && !env.busy, 'config read error is surfaced and unlocks')
  check(env.engine === 'cloud', 'config read error does not fall back to another engine')

  ;({ env, counts } = environment())
  env.current = false
  await bind('generate', env)()
  check(counts.loads === 0 && counts.runs === 0 && counts.confirms === 0, 'stale host rejected before reading config')

  ;({ env, counts } = environment())
  env.loadLanguageAIConfig = () => { counts.loads++; env.current = false; return env.config || SCRIPTING_CONFIG }
  await bind('generate', env)()
  check(counts.loads === 1 && counts.runs === 0 && counts.output === 0, 'identity change during config load prevents task start')

  ;({ env, counts } = environment())
  env.loadLanguageAIConfig = () => { counts.loads++; env.mounted.current = false; return SCRIPTING_CONFIG }
  await bind('generate', env)()
  check(counts.loads === 1 && counts.runs === 0 && counts.output === 0, 'dismissed page during config load starts no task')

  ;({ env, counts } = environment())
  env.pending.current = true
  await bind('generate', env)()
  check(counts.loads === 0 && counts.runs === 0 && counts.confirms === 0, 'synchronous pending ref blocks double start before config read')

  ;({ env, counts } = environment())
  env.input = 'x'.repeat(12001)
  await bind('generate', env)()
  check(counts.loads === 0 && counts.runs === 0 && counts.confirms === 0, 'oversize whole input never silently truncates, loads or sends')

  ;({ env, counts } = environment())
  env.engine = 'device'; env.input = 'x'.repeat(2401)
  await bind('generate', env)()
  check(counts.loads === 0 && counts.runs === 0, 'device input limit checked before config load')

  ;({ env, counts } = environment())
  env.action = 'explain'; env.input = 'x'.repeat(1501)
  await bind('generate', env)()
  check(counts.loads === 0 && counts.runs === 0 && counts.confirms === 0, 'dictionary selection has smaller limit before config load')

  ;({ env, counts } = environment())
  env.validateLanguageRequest = () => { throw new Error('invalid plan') }
  await bind('generate', env)()
  check(counts.loads === 0 && counts.runs === 0 && counts.confirms === 0, 'invalid paragraph plan is rejected before config load')

  ;({ env, counts } = environment())
  env.preview = true
  await bind('generate', env)()
  check(counts.loads === 0 && counts.runs === 0 && counts.confirms === 0 && counts.output === 1, 'preview never reads real config or starts a task')

  ;({ env, counts } = environment())
  env.MailLanguageTask = class { cancel() {}; async run() { counts.runs++; throw new Error('service down') } }
  await bind('generate', env)()
  check(counts.runs === 1 && counts.output === 0 && counts.confirms === 0, 'cloud failure performs exactly one attempt and never retries')
  check(env.engine === 'cloud' && !env.pending.current && !env.busy, 'cloud failure does not fall back or leave the page locked')
  check(env.notices.includes('service down'), 'cloud failure surfaces the fixed runtime message')

  ;({ env, counts } = environment())
  const wait = defer()
  env.MailLanguageTask = class { cancel() {}; async run() { counts.runs++; return wait.promise } }
  const late = bind('generate', env)(); await Promise.resolve(); await Promise.resolve()
  env.current = false; wait.resolve({ text: 'late' }); await late
  check(counts.runs === 1 && counts.loads === 1 && counts.output === 0 && !env.pending.current && !env.busy, 'late success on invalidated account is ignored and same job unlocks')

  ;({ env, counts } = environment())
  const oldWait = defer()
  env.MailLanguageTask = class { cancel() {}; async run() { counts.runs++; return oldWait.promise } }
  const old = bind('generate', env)(); await Promise.resolve(); await Promise.resolve()
  env.job.current++; env.pending.current = true; env.busy = true; oldWait.resolve({ text: 'old' }); await old
  check(counts.output === 0 && env.pending.current && env.busy, 'old finalizer cannot unlock or overwrite a newer task')

  ;({ env, counts } = environment())
  await bind('apply', env)()
  check(counts.applied === 1 && counts.dismissed === 1 && env.applyLock.current, 'apply still requires confirmation then invokes body callback once')
  check(counts.confirms === 1, 'apply keeps its own explicit confirmation')
  await bind('apply', env)(); check(counts.applied === 1, 'double application blocked until dismissal')

  ;({ env, counts } = environment())
  env.Dialog.confirm = async () => { env.current = false; return true }
  await bind('apply', env)(); check(counts.applied === 0 && !env.applyLock.current, 'stale after apply confirmation cannot replace body')

  ;({ env, counts } = environment())
  env.onApply = () => { counts.applied++; return false }
  await bind('apply', env)(); check(counts.applied === 1 && counts.dismissed === 0 && !env.applyLock.current, 'host rejected snapshot keeps editor unchanged and sheet open')

  ;({ env, counts } = environment())
  env.scope = 'paragraph'
  await bind('apply', env)(); check(counts.applied === 0 && counts.confirms === 0, 'selected paragraph cannot replace complete draft')

  ;({ env, counts } = environment())
  env.action = 'explain'
  await bind('apply', env)(); check(counts.applied === 0 && counts.confirms === 0, 'dictionary explanation cannot replace draft')

  ;({ env, counts } = environment())
  env.preview = true
  await bind('apply', env)(); await bind('copy', env)(); check(counts.applied === 0 && counts.copied === 0, 'preview has no clipboard or editor effects')

  ;({ env, counts } = environment())
  await bind('copy', env)()
  check(counts.copied === 1 && env.clipboard.options.localOnly === true, 'explicit copy only, no universal clipboard')
  check(env.clipboard.options.expirationDate instanceof Date && Math.abs(env.clipboard.options.expirationDate.getTime() - Date.now() - 60000) < 500, 'copy uses one-minute system expiry')
  check(env.notices.some(value => value.includes('已复制')), 'void native copy completion counts as success')

  ;({ env, counts } = environment())
  env.current = false
  await bind('copy', env)(); check(counts.copied === 0, 'stale result cannot be copied')

  console.log(JSON.stringify({ suite: 'mail-language-real-action-memory-guards', passed: checks, nativeUI: false, liveNetwork: 0, keychain: 0, clipboard: 'injected only', note: 'Cloud generate reads the selected AI config and runs once without a Dialog; apply confirmation, copy safeguards and stale guards still execute.' }))
}
main().catch(error => { console.error(error); process.exitCode = 1 })
