// Executes extracted production settings actions with in-memory refs/ports, not native UI.
const fs = require('fs'), path = require('path')
const source = fs.readFileSync(path.join(__dirname, 'mail-language-settings.tsx'), 'utf8')
let assertions = 0
function check(value, title) { if (!value) throw new Error('FAIL: ' + title); assertions++ }
function deferred() { let resolve, reject; const promise = new Promise((done, fail) => { resolve = done; reject = fail }); return { promise, resolve, reject } }
function extract(start, end) { return source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start))).trim().replace('save(verifyFirst: boolean)', 'save(verifyFirst)').replace("'scripting' as const", "'scripting'") }
const actions = { save: extract('async function save(', 'async function clear()'), clear: extract('async function clear()', 'const providerName ='), choose: extract('async function chooseModel()', 'async function save(') }
function bind(action, env) { return new Function('env', 'with (env) { return (' + actions[action] + ') }')(env) }
function environment() {
  const calls = { verify: 0, customWrites: 0, choiceWrites: 0, providers: 0, pick: 0, confirms: 0, clear: [], order: [] }
  class SafeError extends Error { constructor(code) { super('Safe ' + code); this.code = code } }
  const env = {
    lock: { current: false }, mounted: { current: true }, validation: { current: null }, modelTouched: { current: false },
    preview: false, ready: true, choiceReady: true, connection: 'scripting', selection: { kind: 'scripting', providerID: 'fixture-account', modelId: 'fixture-model' },
    endpoint: 'https://fixture.test/chat/completions', model: 'fixture-custom-model', key: '', notices: [], busy: false,
    storedChoice: { kind: 'scripting', providerID: 'fixture-account', modelId: 'fixture-model' },
    storedCustom: { endpoint: 'https://fixture.test/chat/completions', model: 'old-custom-model', apiKey: 'PRIVATE_FIXTURE' },
    AbortController,
    ScriptingLanguageError: SafeError, LanguageServiceError: SafeError,
    normalizeLanguageAISelection: value => { if (!value || value.kind !== 'scripting') throw new SafeError('config'); return { ...value } },
    isScriptingLanguageConfig: value => value.kind === 'scripting',
    resolveScriptingLanguageModel: config => { if (env.modelMissing) throw new SafeError('unavailable'); return config },
    Assistant: {
      getProviders: async () => { calls.providers++; return [] },
      presentModelPicker: async options => { calls.pick++; env.pickerOptions = options; return { providerID: 'second-account', modelId: 'second-model' } },
    },
    languageAISelectionStore: {
      load: () => env.storedChoice,
      save: value => { calls.order.push('choice-write'); calls.choiceWrites++; env.storedChoice = { ...value } },
      clear: () => { calls.clear.push('choice'); env.storedChoice = null },
    },
    languageConfigStore: {
      load: () => env.storedCustom,
      prepare: value => { calls.order.push('prepare'); return { ...value, apiKey: value.apiKey || env.storedCustom.apiKey } },
      save: value => { calls.order.push('custom-write'); calls.customWrites++; env.storedCustom = { ...value } },
      clear: () => { calls.clear.push('custom'); env.storedCustom = null },
    },
    verifyLanguageAI: async (config, options) => { calls.verify++; calls.order.push('verify'); env.verifiedConfig = config; env.verificationOptions = options },
    Dialog: { confirm: async () => { calls.confirms++; return true } },
    setBusy: value => { env.busy = value }, setNotice: value => { env.notices.push(value) }, setProviders: value => { env.providers = value },
    setSelection: value => { env.selection = value }, setKey: value => { env.key = value }, setSaved: value => { env.saved = value },
    setReady: value => { env.ready = value }, setChoiceReady: value => { env.choiceReady = value }, setEndpoint: value => { env.endpoint = value }, setModel: value => { env.model = value }, setConnection: value => { env.connection = value },
  }
  return { env, calls }
}
async function tick() { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() }
async function main() {
  let { env, calls } = environment()
  await bind('save', env)(true)
  check(calls.verify === 1 && calls.choiceWrites === 1 && calls.customWrites === 0, 'Scripting verify-and-save makes exactly one probe and one identifier write')
  check(calls.order.join(',') === 'verify,choice-write', 'verification succeeds before any Scripting persistence')
  check(env.verifiedConfig.providerID === 'fixture-account' && env.verifiedConfig.modelId === 'fixture-model', 'probe receives the exact selected account/model')
  check(!env.busy && !env.lock.current && env.validation.current === null && calls.confirms === 0, 'success unlocks without a repeated confirmation')
  check(env.notices.some(value => value.includes('联网验证成功')), 'success is disclosed only after verification and save')
  ;({ env, calls } = environment()); await bind('save', env)(false)
  check(calls.verify === 0 && calls.choiceWrites === 1 && calls.providers === 1, 'offline save discovers local models but never probes')
  check(env.notices.some(value => value.includes('未联网验证')), 'offline save does not claim online verification')
  ;({ env, calls } = environment()); env.selection = null; await bind('save', env)(true)
  check(calls.verify === 0 && calls.choiceWrites === 0 && !env.busy, 'missing selection cannot probe, write, or leave UI busy')
  ;({ env, calls } = environment()); env.preview = true; await bind('save', env)(true)
  check(calls.verify === 0 && calls.providers === 0 && calls.choiceWrites === 0, 'preview has no discovery, network, or writes')
  ;({ env, calls } = environment()); env.choiceReady = false; await bind('save', env)(true)
  check(calls.verify === 0 && calls.choiceWrites === 0, 'unreadable selector never gets overwritten')
  ;({ env, calls } = environment()); env.connection = 'custom'; env.ready = false; await bind('save', env)(true)
  check(calls.verify === 0 && calls.customWrites === 0, 'unreadable custom record never gets overwritten')
  ;({ env, calls } = environment()); const pending = deferred()
  env.verifyLanguageAI = async () => { calls.verify++; return pending.promise }
  const first = bind('save', env)(true); await tick(); await bind('save', env)(true)
  check(calls.verify === 1 && calls.choiceWrites === 0 && env.lock.current, 'synchronous lock blocks duplicate probes and saves')
  pending.resolve(); await first
  check(calls.choiceWrites === 1 && !env.lock.current, 'only the original validated save commits')
  ;({ env, calls } = environment()); env.verifyLanguageAI = async () => { calls.verify++; throw new Error('PRIVATE provider body') }
  await bind('save', env)(true)
  check(calls.verify === 1 && calls.choiceWrites === 0 && calls.customWrites === 0, 'failed verification never saves or falls back')
  check(env.notices.every(value => !value.includes('PRIVATE')) && !env.busy, 'unknown validation errors are redacted and UI unlocks')
  ;({ env, calls } = environment()); env.modelMissing = true; await bind('save', env)(true)
  check(calls.verify === 0 && calls.choiceWrites === 0, 'deleted account/model never probes another service')
  ;({ env, calls } = environment()); const discovery = deferred()
  env.Assistant.getProviders = async () => discovery.promise
  const lostBeforeSend = bind('save', env)(true); env.mounted.current = false; discovery.resolve([]); await lostBeforeSend
  check(calls.verify === 0 && calls.choiceWrites === 0, 'unmounted page during local discovery sends nothing')
  ;({ env, calls } = environment()); const late = deferred()
  env.verifyLanguageAI = async (config, options) => { calls.verify++; env.probeOptions = options; return late.promise }
  const lostAfterSend = bind('save', env)(true); await tick(); env.mounted.current = false; env.validation.current.abort(); late.resolve(); await lostAfterSend
  check(calls.verify === 1 && calls.choiceWrites === 0 && env.probeOptions.signal.aborted, 'dismissal aborts probe and cannot persist a late success')
  ;({ env, calls } = environment()); env.verifyLanguageAI = async () => { calls.verify++; env.storedChoice = { kind: 'custom' } }
  await bind('save', env)(true)
  check(calls.choiceWrites === 0 && env.notices.some(value => value === 'Safe changed'), 'async validation never overwrites a newly selected connection from another page')
  ;({ env, calls } = environment()); env.connection = 'custom'; await bind('save', env)(true)
  check(calls.order.join(',') === 'prepare,verify,custom-write,choice-write', 'custom key is prepared before probe and is saved only after success')
  check(calls.customWrites === 1 && env.storedChoice.kind === 'custom' && env.key === '', 'custom selection persists only custom marker and clears key input')
  check(env.verifiedConfig.apiKey === 'PRIVATE_FIXTURE', 'same-endpoint retained key is available for verification without UI refill')
  ;({ env, calls } = environment()); env.connection = 'custom'; env.verifyLanguageAI = async () => { calls.verify++; env.storedCustom = { ...env.storedCustom, apiKey: 'OTHER_PRIVATE' } }
  await bind('save', env)(true)
  check(calls.customWrites === 0 && calls.choiceWrites === 0 && env.storedCustom.apiKey === 'OTHER_PRIVATE', 'concurrent credential change is preserved')
  ;({ env, calls } = environment()); env.connection = 'custom'; env.verifyLanguageAI = async () => { calls.verify++; throw new env.LanguageServiceError('auth') }
  await bind('save', env)(true)
  check(calls.customWrites === 0 && calls.choiceWrites === 0 && calls.providers === 0, 'custom auth failure never probes or saves a Scripting account')
  ;({ env, calls } = environment()); await bind('choose', env)()
  check(env.pickerOptions.providerID === 'fixture-account' && env.pickerOptions.modelId === 'fixture-model', 'native picker starts from the exact current selection')
  check(env.selection.providerID === 'second-account' && calls.choiceWrites === 0 && calls.verify === 0, 'choosing a model is local and does not save or send until requested')
  ;({ env, calls } = environment()); env.Assistant.presentModelPicker = async () => null; await bind('choose', env)()
  check(env.selection.providerID === 'fixture-account' && calls.providers === 1 && !env.lock.current, 'cancelled model picker only reads local metadata and leaves selection unchanged')
  ;({ env, calls } = environment()); env.modelMissing = true; env.Assistant.presentModelPicker = async options => { env.pickerOptions = options; calls.pick++; return null }; await bind('choose', env)()
  check(calls.pick === 1 && env.pickerOptions === undefined && calls.choiceWrites === 0 && calls.verify === 0, 'obsolete saved account can reopen an unseeded picker without silently saving another model')
  ;({ env, calls } = environment()); await bind('clear', env)()
  check(calls.confirms === 1 && calls.clear.join(',') === 'custom,choice', 'removal keeps destructive confirmation and clears legacy key before selector')
  check(env.selection === null && env.modelTouched.current && env.connection === 'scripting', 'clear prevents a late default suggestion from restoring selection')
  ;({ env, calls } = environment()); env.Dialog.confirm = async () => false; await bind('clear', env)()
  check(calls.clear.length === 0 && !env.lock.current && !env.busy, 'cancelled removal touches no storage and unlocks')
  ;({ env, calls } = environment()); env.Dialog.confirm = async () => { env.mounted.current = false; return true }; await bind('clear', env)()
  check(calls.clear.length === 0, 'dismissed settings cannot clear a configuration after confirmation')
  console.log(JSON.stringify({ suite: 'mail-language-settings-action-guards', passed: assertions, nativeUI: false, networkRequests: 0, keychainAccesses: 0, persistence: 'injected in-memory config ports only' }))
}
main().catch(error => { console.error(error); process.exitCode = 1 })
