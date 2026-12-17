// Offline only: virtual time, injected TLS, synthetic folders/messages. No native IO.
import { Script } from 'scripting'
import { imapAdapter } from './external-imap'
import { ExternalMailError, ProviderSession } from './external-types'
import { validateAccount } from './external-validation'
import { encode, ImapFixture } from './qa-imap-fixture'
import type { FixtureCommand, FixtureSocket } from './qa-imap-fixture'

const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error('failed: ' + label); checks.push(label) }
const inbox = 'imap:SU5CT1g'
const other = 'imap:QXJjaGl2ZQ'
const MAX_UID = 4294967295
const session: ProviderSession = {
  account: validateAccount({ id: 'f'.repeat(32), provider: 'imap', address: 'fixture@example.test', name: 'Offline', imap: { host: 'imap.example.test', port: 993 }, smtp: { host: 'smtp.example.test', port: 465 }, readOnly: true, createdAt: 1 }),
  secret: { password: 'synthetic-only-password' }, saveSecret: () => { throw new Error('unexpected secret write') },
}
type Fault = '' | 'exists' | 'duplicate' | 'invalid-uid' | 'overfull' | 'missing-search' | 'empty-search'
let uids: number[] = [], matches = new Set<number>(), fromMatches = new Set<number>(), validity = '5', fault: Fault = ''
let afterSearch: (() => void) | undefined
function reset(count: number) { uids = Array.from({ length: count }, (_, i) => i + 1); matches = new Set(); fromMatches = new Set(); validity = '5'; fault = ''; afterSearch = undefined }
function sendSearch(socket: FixtureSocket, tag: string, ids: number[]) {
  socket.send(`* SEARCH${ids.length ? ' ' + ids.join(' ') : ''}\r\n${tag} OK search\r\n`)
}
function handler(command: FixtureCommand, socket: FixtureSocket) {
  if (command.name === 'CAPABILITY') { socket.send(`* CAPABILITY IMAP4rev1\r\n${command.tag} OK caps\r\n`); return }
  if (command.name === 'LOGIN') { socket.send(`${command.tag} OK login\r\n`); return }
  if (command.name === 'EXAMINE') { socket.send(`${fault === 'exists' ? '' : '* ' + uids.length + ' EXISTS\r\n'}* OK [UIDVALIDITY ${validity}] selected\r\n${command.tag} OK examine\r\n`); return }
  if (command.name === 'UID' && /^SEARCH\b/.test(command.args)) {
    const range = /^SEARCH CHARSET UTF-8 (\d+):(\d+)(?:\s|$)/.exec(command.args)
    // This is deliberately a huge reply for the old unbounded implementation.
    if (!range) { sendSearch(socket, command.tag, uids); return }
    const lo = Number(range[1]), hi = Number(range[2])
    const ceiling = Number(/ UID 1:(\d+)/.exec(command.args)?.[1] || MAX_UID)
    let ids = uids.slice(lo - 1, hi).filter(uid => uid <= ceiling && (!/ OR (?:FROM|SUBJECT) /.test(command.args) || matches.has(uid) || / OR FROM /.test(command.args) && fromMatches.has(uid)))
    if (fault === 'duplicate') ids = [1, 1]
    if (fault === 'invalid-uid') ids = [MAX_UID + 1]
    if (fault === 'overfull') ids = Array.from({ length: hi - lo + 2 }, (_, i) => i + 1)
    if (fault === 'empty-search') ids = []
    if (fault === 'missing-search') { socket.send(`${command.tag} OK missing\r\n`); return }
    sendSearch(socket, command.tag, ids)
    const callback = afterSearch; afterSearch = undefined; callback?.()
    return
  }
  if (command.name === 'UID' && /^FETCH\b/.test(command.args)) {
    const ids = /^FETCH ([\d,]+) /.exec(command.args)?.[1]?.split(',').map(Number) || []
    for (const uid of ids) {
      const sequence = uids.indexOf(uid) + 1
      if (!sequence) continue
      if (!/HEADER\.FIELDS/.test(command.args)) { socket.send(`* ${sequence} FETCH (UID ${uid})\r\n`); continue }
      const bytes = encode(`From: sender@example.test\r\nSubject: message ${uid}\r\nDate: Fri, 28 Nov 2026 10:00:00 +0000\r\n\r\n`)
      socket.send(`* ${sequence} FETCH (UID ${uid} FLAGS () BODY[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID CONTENT-TYPE CONTENT-DISPOSITION)] {${bytes.byteLength}}\r\n`)
      socket.send(bytes); socket.send(')\r\n')
    }
    socket.send(`${command.tag} OK fetch\r\n`); return
  }
  socket.send(`${command.tag} OK\r\n`)
}
async function read(cursor?: string, query?: string, folderId = inbox, current = session) {
  const fixture = new ImapFixture(handler, { sessionIdleMs: 0 })
  // 150 literal/header records need more than the shared fixture's 400 Promise
  // turns. Drain queued parsing before advancing virtual timeout timers; this
  // does not change a production timeout or the virtual deadline.
  fixture.clock.flush = async () => { for (let i = 0; i < 10000; i++) await Promise.resolve() }
  try {
    const result = await fixture.settle(imapAdapter.list(current, { folderId, cursor, query }))
    return { ...result, writes: fixture.sockets.flatMap(socket => socket.writes) }
  } finally { fixture.close() }
}
function ids(result: Awaited<ReturnType<typeof read>>) { return result.result?.items.map(mail => Number(mail.id.split(':')[1])) || [] }
function searches(writes: string[]) { return writes.filter(value => / UID SEARCH /.test(value)) }
function bounded(writes: string[]) { return searches(writes).every(value => / UID SEARCH CHARSET UTF-8 \d+:\d+(?:\s|\r)/.test(value) && !/\bALL\b|:\*/.test(value)) }
function noWrites(writes: string[]) { return !writes.some(value => / (STORE|MOVE|EXPUNGE|COPY)\b|BODY\.PEEK\[\]/.test(value)) }

async function main() {
  // 1) The old full inventory would exceed the 256 KiB protocol line budget.
  reset(60007)
  check(uids.join(' ').length > 256 * 1024, 'large fixture really exceeds the old SEARCH line cap')
  const first = await read()
  check(!first.error && ids(first).length === 30 && ids(first)[0] === 60007 && ids(first)[29] === 59978, '60k folder first page returns only newest thirty')
  check(searches(first.writes).length === 1 && /59978:60007/.test(searches(first.writes)[0]), 'ordinary first page searches one thirty-sequence window')
  check(bounded(first.writes) && noWrites(first.writes), 'ordinary first page never inventories or writes/full-fetches')
  check(!!first.result?.nextCursor && first.result.nextCursor.length < 1024, 'large folder has a compact continuation')
  const second = await read(first.result?.nextCursor)
  check(!second.error && ids(second).length === 150 && ids(second)[0] === 59977 && ids(second)[149] === 59828, 'large continuation returns the next 150 without gaps')
  check(second.writes.some(value => / UID FETCH 59978,59979,59980,59981 \(UID\)/.test(value)), 'continuation re-anchors on delivered UIDs')
  check(bounded(second.writes) && noWrites(second.writes), 'large continuation remains bounded and read-only')

  // 2) Small folders, sparse maximum UIDs, legacy cursors and expunge re-anchoring.
  reset(40)
  const small = await read(), tail = await read(small.result?.nextCursor)
  check(ids(tail).join(',') === Array.from({ length: 10 }, (_, i) => 10 - i).join(',') && !tail.result?.nextCursor, 'small folder tail finishes without an invented continuation')
  reset(0); uids = [1, 1000000, MAX_UID]
  const sparse = await read()
  check(!sparse.error && ids(sparse).join(',') === `${MAX_UID},1000000,1`, 'sparse maximum UID list is sequence-bounded')
  check(/1:3/.test(searches(sparse.writes)[0]) && !sparse.result?.nextCursor, 'sparse UID values never become a huge UID range')
  reset(40)
  const legacy = await read('5:31')
  check(!legacy.error && ids(legacy).length === 30 && ids(legacy)[0] === 30 && !legacy.result?.nextCursor, 'old validity:uid cursor resumes by an anchor and ceiling')
  const oldest = await read('5:1')
  check(!oldest.error && ids(oldest).length === 0 && searches(oldest.writes).length === 0, 'oldest UID cursor never reverses into a full range')
  const oversized = await read(`5:${MAX_UID + 1}`)
  check(oversized.error instanceof ExternalMailError && oversized.error.code === 'validation', 'legacy UID outside the 32-bit range is rejected')
  const start = await read()
  uids = uids.filter(uid => ![11, 12, 13].includes(uid))
  const shifted = await read(start.result?.nextCursor)
  check(!shifted.error && ids(shifted).join(',') === '10,9,8,7,6,5,4,3,2,1', 'partial anchor expunge overlaps safely without dropping older UIDs')
  reset(40)
  const allStart = await read()
  uids = uids.filter(uid => ![11, 12, 13, 14].includes(uid)).concat([41, 42, 43, 44, 45])
  const allLost = await read(allStart.result?.nextCursor)
  check(!allLost.error && ids(allLost).join(',') === '10,9,8,7,6,5,4,3,2,1', 'all anchors lost restarts a bounded window but keeps the old UID ceiling')
  check(!ids(allLost).some(uid => uid >= 11) && bounded(allLost.writes), 'anchor-loss restart neither redelivers newer rows nor inventories')

  // 3) Dense server-side search: do not discard matches below the first page.
  reset(60007); matches = new Set(uids)
  const dense = await read(undefined, '验证码')
  check(!dense.error && ids(dense).length === 30 && ids(dense)[29] === 59978, 'dense server-side query returns its newest thirty matches')
  check(searches(dense.writes).length === 1 && /50008:60007/.test(searches(dense.writes)[0]), 'dense query bounds its single SEARCH reply to ten thousand sequences')
  check(/ OR FROM "验证码" OR SUBJECT "验证码" BODY "验证码"/.test(searches(dense.writes)[0]), 'server search includes sender, subject and body with the same quoted literal')
  check(!dense.result?.nextCursor?.includes('验证码'), 'new cursor stores no raw search text')
  const denseNext = await read(dense.result?.nextCursor, '验证码')
  check(!denseNext.error && ids(denseNext).length === 150 && ids(denseNext)[0] === 59977 && ids(denseNext)[149] === 59828, 'dense query continuation does not skip leftover matches in its earlier span')
  check(bounded(denseNext.writes) && noWrites(denseNext.writes), 'dense query remains bounded and does not download MIME')

  reset(40); fromMatches = new Set([39])
  const senderOnly = await read(undefined, '2691932202')
  check(!senderOnly.error && ids(senderOnly).join(',') === '39', 'FROM-only match is returned even when subject and body do not match')
  check(searches(senderOnly.writes).some(command => command.includes('OR FROM "2691932202" OR SUBJECT "2691932202" BODY "2691932202"')), 'sender natural-language keyword uses a quoted FROM condition')

  // 4) Sparse query pages advance at the scan budget, including zero-match pages.
  reset(100005); matches = new Set([100005, 50000, 3])
  const sparseFirst = await read(undefined, 'sparse')
  check(!sparseFirst.error && ids(sparseFirst).join(',') === '100005' && !!sparseFirst.result?.nextCursor, 'sparse query stops after four spans without declaring end')
  check(searches(sparseFirst.writes).length === 5, 'sparse query uses four search spans plus one tiny boundary probe')
  const sparseSecond = await read(sparseFirst.result?.nextCursor, 'sparse')
  const sparseThird = await read(sparseSecond.result?.nextCursor, 'sparse')
  check(!sparseSecond.error && !sparseThird.error && ids(sparseSecond).join(',') === '50000' && ids(sparseThird).join(',') === '3', 'sparse continuation finds older matches beyond the per-call budget')
  check(!sparseThird.result?.nextCursor, 'sparse query ends only after sequence one was searched')
  reset(100005)
  const emptyFirst = await read(undefined, 'absent')
  const emptySecond = await read(emptyFirst.result?.nextCursor, 'absent')
  const emptyThird = await read(emptySecond.result?.nextCursor, 'absent')
  check(!emptyFirst.error && !emptySecond.error && !emptyThird.error && ids(emptyFirst).length === 0 && ids(emptySecond).length === 0, 'zero-match pages are successful bounded reads')
  check(!!emptyFirst.result?.nextCursor && !!emptySecond.result?.nextCursor && emptyFirst.result.nextCursor !== emptySecond.result.nextCursor && !emptyThird.result?.nextCursor, 'zero-match continuations advance instead of looping or ending early')
  check([emptyFirst, emptySecond, emptyThird].every(result => bounded(result.writes) && searches(result.writes).length <= 5), 'every sparse call has a fixed command and reply bound')

  // 5) Query/folder identity, UIDVALIDITY and malformed responses fail closed.
  reset(40); matches = new Set(uids)
  const scoped = await read(undefined, 'one')
  const changedQuery = await read(scoped.result?.nextCursor, 'two')
  const changedFolder = await read(scoped.result?.nextCursor, 'one', other)
  check(changedQuery.error instanceof ExternalMailError && changedQuery.error.code === 'validation' && searches(changedQuery.writes).length === 0, 'new cursor cannot be consumed by a different query')
  check(changedFolder.error instanceof ExternalMailError && changedFolder.error.code === 'validation', 'new cursor cannot be consumed by a different folder')
  const changedAccount = await read(scoped.result?.nextCursor, 'one', inbox, { ...session, account: { ...session.account, id: 'e'.repeat(32) } })
  const changedEpoch = await read(scoped.result?.nextCursor, 'one', inbox, { ...session, connectionEpoch: 'new-synthetic-epoch' })
  check(changedAccount.error instanceof ExternalMailError && changedAccount.error.code === 'validation', 'new cursor cannot be consumed by a different account')
  check(changedEpoch.error instanceof ExternalMailError && changedEpoch.error.code === 'validation', 'new cursor cannot survive credential epoch replacement')
  validity = '6'
  const rebuilt = await read(scoped.result?.nextCursor, 'one')
  check(rebuilt.error instanceof ExternalMailError && rebuilt.error.code === 'protocol' && searches(rebuilt.writes).length === 0, 'UIDVALIDITY replacement cannot consume the old cursor')
  for (const nextFault of ['exists', 'duplicate', 'invalid-uid', 'overfull', 'missing-search', 'empty-search'] as const) {
    reset(40); fault = nextFault
    const bad = await read()
    check(bad.error instanceof ExternalMailError && bad.error.code === 'protocol', nextFault + ' response fails closed without a false completed page')
  }
  reset(40)
  const valid = await read()
  const rawCursor = JSON.parse(valid.result!.nextCursor!)
  for (const patch of [{ uid: MAX_UID + 1 }, { anchors: [] }, { anchors: [14, 11] }, { validity: '0' }, { validity: 5 }, { s: 'wrong' }]) {
    const bad = await read(JSON.stringify({ ...rawCursor, ...patch }))
    check(bad.error instanceof ExternalMailError && bad.error.code === 'validation', 'malformed/foreign cursor rejected: ' + Object.keys(patch)[0])
  }

  // Cross-span matches: the second span can overfill a page after a sparse first.
  reset(20005); matches = new Set([20005, ...Array.from({ length: 60 }, (_, i) => 10005 - i)])
  const crossFirst = await read(undefined, 'cross')
  const crossSecond = await read(crossFirst.result?.nextCursor, 'cross')
  const crossIds = [...ids(crossFirst), ...ids(crossSecond)]
  check(!crossFirst.error && !crossSecond.error && new Set(crossIds).size === 61 && crossIds.length === 61 && [...matches].every(uid => crossIds.includes(uid)), 'matches spanning two search batches survive the page limit without duplicates or gaps')
  check(!crossSecond.result?.nextCursor && searches(crossFirst.writes).length === 2, 'cross-span search finishes only after its remaining matches are emitted')

  // 6) All returned anchors vanish between SEARCH and FETCH. Still no UID gaps.
  reset(200)
  afterSearch = () => { uids = uids.filter(uid => ![171, 172, 173, 174].includes(uid)) }
  const vanished = await read()
  const resumed = await read(vanished.result?.nextCursor)
  const finished = await read(resumed.result?.nextCursor)
  const delivered = new Set([...ids(vanished), ...ids(resumed), ...ids(finished)])
  check(!vanished.error && !resumed.error && !finished.error && uids.every(uid => delivered.has(uid)) && delivered.size === uids.length, 'SEARCH/FETCH expunge race eventually covers every surviving UID exactly by stable key')
  check(!finished.result?.nextCursor && [vanished, resumed, finished].every(result => noWrites(result.writes)), 'expunge recovery finishes without mailbox writes')

  reset(0)
  const empty = await read()
  check(!empty.error && ids(empty).length === 0 && !empty.result?.nextCursor && searches(empty.writes).length === 0, 'empty folder uses EXISTS without SEARCH or FETCH')
  Script.exit({ passed: checks.length, checks, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, realWrites: 0, virtualTime: true })
}
main().catch(error => Script.exit({ error: error instanceof Error ? error.message : 'imap_list_offline_failed', passedBeforeFailure: checks.length, lastPassed: checks[checks.length - 1], liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, realWrites: 0 }))
