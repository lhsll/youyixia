/* Offline unit harness for the exact UI handler, not a native rendering/gesture test.
 * Reads only mail-reader-smart-actions.tsx; strips two known TS-only annotations.
 * Native/action ports and hook state are in-memory fakes. No mailbox, browser or clipboard IO.
 */
const fs = require('node:fs')
const path = require('node:path')
const source = fs.readFileSync(path.join(__dirname, 'mail-reader-smart-actions.tsx'), 'utf8')
let assertions = 0
function check(value, label) { if (!value) throw new Error(label); assertions++ }
const start = source.indexOf('  const isSamePage =')
const end = source.indexOf('\n  if (!result ||', start)
check(start >= 0 && end > start, 'handler extraction is bounded')
const handler = source.slice(start, end)
  .replaceAll('(key: string)', '(key)')
  .replace("value: string, kind: 'code' | 'link'", 'value, kind')
  .replace(' as Pasteboard.Item', '')
const stale = /const STALE_ACTION_NOTICE = '([^']+)'/.exec(source)?.[1]
check(Boolean(stale), 'notice comes from production source')
const makeHandler = new Function('env', `
  const { mounted, active, current, identity, preview, pending, setBusy, setNotice,
    Dialog, Safari, Pasteboard, copyMailSmartAction, openMailVerificationLink, STALE_ACTION_NOTICE } = env;
  ${handler}
  return perform;
`)
function deferred() { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
function fixture(options = {}) {
  const state = { busy: false, notices: [], busyUpdates: [], copies: 0, opens: 0, alerts: 0, valid: true }
  const env = {
    mounted: { current: true }, active: { current: 'mail-A' }, identity: 'mail-A',
    current: () => state.valid, preview: Boolean(options.preview), pending: { current: false },
    setBusy: value => { state.busy = value; state.busyUpdates.push(value) },
    setNotice: value => { state.notices.push(value) },
    Dialog: { alert: async () => { state.alerts++; if (options.alertFails) throw new Error('synthetic alert failure') }, confirm: async () => { throw new Error('unexpected native confirmation') } },
    Safari: { openURL: () => { throw new Error('unexpected browser launch') } },
    Pasteboard: { setItems: () => { throw new Error('unexpected clipboard write') } },
    copyMailSmartAction: async () => { state.copies++; return options.copy ? options.copy() : 'copied' },
    openMailVerificationLink: async () => { state.opens++; return options.open ? options.open() : 'opened' },
    STALE_ACTION_NOTICE: stale,
  }
  return { env, state, perform: makeHandler(env) }
}
async function main() {
  let f = fixture(); f.state.valid = false
  await f.perform('731924', 'code')
  check(f.state.copies === 0 && !f.env.pending.current && !f.state.busy, 'stale-before-click cannot submit or lock')
  check(f.state.notices.at(-1) === stale, 'stale-before-click is explained')
  f = fixture(); f.env.mounted.current = false
  await f.perform('731924', 'code')
  check(!f.state.notices.length && !f.state.busyUpdates.length && !f.state.copies, 'unmounted handler is inert')
  const hold = deferred(); f = fixture({ copy: () => hold.promise })
  const first = f.perform('731924', 'code')
  await f.perform('731924', 'code')
  check(f.state.copies === 1 && f.env.pending.current && f.state.busy, 'double-click submits once while pending')
  hold.resolve('copied'); await first
  check(!f.env.pending.current && !f.state.busy, 'successful copy releases both locks')
  check(f.state.notices.at(-1).startsWith('已复制'), 'same-page copy reports success')
  for (const kind of ['copy', 'open']) {
    const held = deferred(); f = fixture({ [kind]: () => held.promise })
    const task = f.perform(kind === 'copy' ? '731924' : 'https://auth.example.com/verify', kind === 'copy' ? 'code' : 'link', kind === 'open')
    f.state.valid = false; held.resolve('stale'); await task
    check(!f.env.pending.current && !f.state.busy, kind + ': invalidation during action releases same-page busy')
    check(f.state.notices.at(-1) === stale, kind + ': invalidation during action is explained')
    await f.perform('731924', 'code')
    check(f.state.copies + f.state.opens === 1, kind + ': invalid account still blocks resubmission')
  }
  for (const change of ['unmount', 'replace']) {
    const held = deferred(); f = fixture({ copy: () => held.promise })
    const task = f.perform('731924', 'code')
    const updates = f.state.busyUpdates.length, notices = f.state.notices.length
    if (change === 'unmount') f.env.mounted.current = false
    else f.env.active.current = 'mail-B'
    held.resolve('copied'); await task
    check(!f.env.pending.current, change + ': internal pending is released')
    check(f.state.busyUpdates.length === updates && f.state.notices.length === notices, change + ': no late UI update')
  }
  f = fixture({ open: () => 'cancelled' }); await f.perform('https://auth.example.com/verify', 'link', true)
  check(!f.state.busy && !f.env.pending.current && f.state.notices.at(-1) === '', 'cancel unlocks without false success')
  f = fixture({ open: () => 'failed' }); await f.perform('https://auth.example.com/verify', 'link', true)
  check(!f.state.busy && f.state.notices.at(-1).startsWith('链接未打开'), 'open failure unlocks and is explained')
  f = fixture({ copy: () => 'failed' }); await f.perform('731924', 'code')
  check(!f.state.busy && f.state.notices.at(-1).startsWith('复制未完成'), 'copy failure unlocks and is explained')
  f = fixture({ preview: true })
  await f.perform('731924', 'code'); await f.perform('https://auth.example.com/verify', 'link', true)
  check(f.state.alerts === 2 && !f.state.copies && !f.state.opens && !f.env.pending.current && !f.state.busyUpdates.length, 'preview only uses a fake alert and never locks or acts')
  f = fixture({ preview: true, alertFails: true })
  try { await f.perform('731924', 'code') } catch { /* Synthetic rejected preview alert. */ }
  check(!f.env.pending.current && !f.state.busyUpdates.length && !f.state.copies, 'preview alert failure cannot strand locks')
  console.log(JSON.stringify({ suite: 'smart-actions-ui-handler-guards', passed: true, assertions, classification: 'exact handler with known type annotations removed; fake state and ports, not a native UI test', realClipboardAccesses: 0, realBrowserLaunches: 0, realMailboxAccesses: 0 }))
}
main().catch(error => { console.error(error); process.exitCode = 1 })
