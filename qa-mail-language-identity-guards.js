// Real production guard function bodies, in-memory credential/cache/store substitutes only.
const fs = require('fs'), path = require('path')
const read = name => fs.readFileSync(path.join(__dirname, name), 'utf8')
let checks = 0
function check(value, label) { if (!value) throw new Error(label); checks++ }
function extract(source) { const start = source.indexOf('function languageCurrent(): boolean {'); const end = source.indexOf('\n  }', start) + 4; if (start < 0 || end < 4) throw new Error('contract changed'); return source.slice(start, end).replace('(): boolean', '()') }
const seekBody = extract(read('classic-ui.tsx')), externalBody = extract(read('external-ui.tsx'))
function bind(body, environment) { return new Function('env', 'with (env) { return (' + body + ') }')(environment) }
let key = 'SYNTHETIC_A'
const seek = { lock: { current: false }, preview: false, languageIdentity: { current: '' }, getKey: () => key, seekCacheScope: value => value ? 'scope:' + value : '', cacheGeneration: () => { throw new Error('translation must not depend on cache generation') } }
const current = bind(seekBody, seek)
check(current(), 'first Seek source captured')
check(current(), 'normal flag/cache writes do not invalidate writer')
key = 'SYNTHETIC_B'; check(!current(), 'replacing key rejects old writer')
key = ''; check(!current(), 'removing key rejects writer')
key = 'SYNTHETIC_A'; seek.lock.current = true; check(!current(), 'write lock rejected')
seek.lock.current = false; seek.preview = true; check(current(), 'preview does not access real credentials')
let epoch = 'a', captured = 0
const external = { sendLock: { current: false }, account: { id: 'account-a', readOnly: false }, languageSession: { current: null }, externalAccountStore: { session: id => { captured++; return { epoch, account: { id, readOnly: false } } }, assertCurrent: session => { if (session.epoch !== epoch) throw new Error('changed credential') } } }
const currentExternal = bind(externalBody, external)
check(currentExternal() && captured === 1, 'external captures one authenticated session')
check(currentExternal() && captured === 1, 'reuses bound session without new context on every check')
epoch = 'b'; check(!currentExternal(), 'external credential epoch replacement invalidates writer')
epoch = 'a'; external.sendLock.current = true; check(!currentExternal(), 'external send lock blocks language apply')
external.sendLock.current = false; external.account.readOnly = true; check(!currentExternal(), 'external read-only blocks write assistant')
console.log(JSON.stringify({ suite: 'mail-language-real-identity-guards', passed: checks, nativeStorage: false, liveNetwork: 0, note: 'Extracts actual Seek/external languageCurrent bodies; checks credential scope/epoch, not mutable cache generation.' }))
