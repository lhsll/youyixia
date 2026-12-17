// Offline only: virtual clock, injected TLS, synthetic IDs. No network/storage.
import { Script } from 'scripting'
import { Buffer } from 'node:buffer'
import { imapAdapter } from './external-imap'
import { ExternalMailError, HeaderSyncOptions, HeaderSyncPage, ProviderSession } from './external-types'
import { validateAccount } from './external-validation'
import { parseImapCursor, parseImapSyncCursor } from './mail-sync-protocol'
import { encode, ImapFixture } from './qa-imap-fixture'
import type { FixtureCommand, FixtureSocket } from './qa-imap-fixture'

const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error('failed: ' + label); checks.push(label) }
const inbox = 'imap:' + Buffer.from('INBOX').toString('base64url')
const FULL_RECONCILE_MS = 6 * 60 * 60 * 1000
// RFC 3501 caps a UID at 2^32-1; high+1 is not a legal UID and must never be sent.
const MAX_UID = 4294967295

function makeSession(host = 'imap.example.com'): ProviderSession {
  return {
    account: validateAccount({ id: 'b'.repeat(32), provider: 'imap', address: 'fixture@example.com', name: 'Offline', imap: { host, port: 993 }, smtp: { host: 'smtp.example.com', port: 465 }, readOnly: true, createdAt: 1 }),
    secret: { password: 'abcdefghijklmnop' }, saveSecret: () => { throw new Error('unexpected secret write') },
  }
}

// Synthetic mailbox, ordered by ascending UID. Sequence = index + 1.
let mailbox: number[] = []
let flags = new Map<number, string>()
let modseq = '100'
let changedUids: number[] = []
let advertiseCondstore = true
let includeModseq = true
let existsMode: 'ok' | 'missing' | 'bad' = 'ok'
let corruptFetch = false
let listMode = false

function resetMailbox(ids: number[]) { mailbox = [...ids]; flags = new Map(); changedUids = []; corruptFetch = false; existsMode = 'ok'; listMode = false }
function removeUids(ids: number[]) { const gone = new Set(ids); mailbox = mailbox.filter(uid => !gone.has(uid)) }
function header(uid: number): Uint8Array {
  return encode(`From: sender@example.net\r\nTo: fixture@example.com\r\nSubject: message ${uid}\r\nDate: Fri, 28 Nov 2026 10:00:00 +0000\r\n\r\n`)
}
function sendHeader(socket: FixtureSocket, sequence: number, uid: number) {
  const bytes = header(uid)
  socket.send(`* ${sequence} FETCH (UID ${uid} FLAGS (${flags.get(uid) || ''}) INTERNALDATE "28-Nov-2026 10:00:00 +0000" BODY[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID CONTENT-TYPE CONTENT-DISPOSITION)] {${bytes.byteLength}}\r\n`)
  socket.send(bytes)
  socket.send(')\r\n')
}
function handler(command: FixtureCommand, socket: FixtureSocket) {
  const send = (value: string) => socket.send(value)
  if (command.name === 'CAPABILITY') {
    send(`* CAPABILITY IMAP4rev1 UIDPLUS${advertiseCondstore ? ' CONDSTORE' : ''} BINARY\r\n${command.tag} OK caps\r\n`); return
  }
  if (command.name === 'LOGIN') { send(`${command.tag} OK login\r\n`); return }
  if (command.name === 'LIST' && listMode) {
    send(`* LIST (\\HasNoChildren \\Junk) "/" "Junk"\r\n* LIST (\\HasNoChildren) "/" "INBOX"\r\n* LIST (\\HasNoChildren \\Trash) "/" "Trash"\r\n${command.tag} OK list\r\n`); return
  }
  if (command.name === 'EXAMINE') {
    const exists = existsMode === 'ok' ? `* ${mailbox.length} EXISTS\r\n` : existsMode === 'bad' ? '* x EXISTS\r\n' : ''
    const highest = advertiseCondstore && includeModseq ? `* OK [HIGHESTMODSEQ ${modseq}] current\r\n` : ''
    send(`${exists}* OK [UIDVALIDITY 5] selected\r\n${highest}${command.tag} OK selected\r\n`); return
  }
  if (command.name === 'UID' && /^SEARCH\b/.test(command.args)) {
    const query = command.args.replace(/^SEARCH\s+/i, '').trim()
    let ids: number[] = []
    if (query === 'ALL' || /^SINCE\b/i.test(query)) ids = [...mailbox]
    else {
      const range = /^UID\s+(\d+):(\d+|\*)$/i.exec(query)
      if (range) {
        const lo = Number(range[1]); const hi = range[2] === '*' ? Number.MAX_SAFE_INTEGER : Number(range[2])
        ids = mailbox.filter(uid => uid >= lo && uid <= hi)
      }
    }
    send(`* SEARCH${ids.length ? ' ' + ids.join(' ') : ''}\r\n${command.tag} OK search\r\n`); return
  }
  if (command.name === 'UID' && /^FETCH\b/.test(command.args)) {
    if (/^FETCH \* \(UID\)$/.test(command.args)) {
      const uid = mailbox[mailbox.length - 1]
      if (uid !== undefined) send(`* ${mailbox.length} FETCH (UID ${uid})\r\n`)
      send(`${command.tag} OK uid\r\n`); return
    }
    if (/CHANGEDSINCE/.test(command.args)) {
      for (const uid of changedUids) send(`* 1 FETCH (UID ${uid} FLAGS (${flags.get(uid) || ''}))\r\n`)
      send(`${command.tag} OK changed\r\n`); return
    }
    const ids = /FETCH ([\d,]+)/.exec(command.args)?.[1]?.split(',').map(Number) || []
    for (const uid of ids) {
      const sequence = mailbox.indexOf(uid) + 1
      if (sequence > 0) sendHeader(socket, sequence, uid)
    }
    send(`${command.tag} OK fetch\r\n`); return
  }
  if (command.name === 'FETCH' && /CHANGEDSINCE/.test(command.args)) {
    for (const uid of changedUids) {
      const sequence = mailbox.indexOf(uid) + 1
      if (sequence > 0) send(`* ${sequence} FETCH (UID ${uid} FLAGS (${flags.get(uid) || ''}))\r\n`)
    }
    send(`${command.tag} OK changed\r\n`); return
  }
  if (command.name === 'FETCH' && /^(\d+):(\d+)\b/.test(command.args)) {
    const match = /^(\d+):(\d+)\b/.exec(command.args)!
    const lo = Number(match[1]); const hi = Number(match[2])
    for (let sequence = lo; sequence <= hi; sequence++) {
      const uid = mailbox[sequence - 1]
      if (uid === undefined) continue
      if (corruptFetch && sequence === lo) {
        send(`* ${sequence} FETCH (UID 0 FLAGS () INTERNALDATE "28-Nov-2026 10:00:00 +0000" BODY[HEADER.FIELDS (SUBJECT)] {5}\r\n`)
        socket.send(encode('oops\n')); send(')\r\n'); continue
      }
      sendHeader(socket, sequence, uid)
    }
    send(`${command.tag} OK fetch\r\n`); return
  }
  send(`${command.tag} OK\r\n`)
}
async function runSync(options: Partial<HeaderSyncOptions> & { loadKnownIds?: () => Promise<string[]>; host?: string } = {}, advanceMs = 0): Promise<{ result?: HeaderSyncPage; error?: unknown; writes: string[]; sockets: FixtureSocket[] }> {
  const host = options.host
  const syncOptions = { ...options }; delete (syncOptions as { host?: string }).host
  const fixture = new ImapFixture(handler, { sessionIdleMs: 0 })
  try {
    if (advanceMs) await fixture.advance(advanceMs)
    const settled = await fixture.settle(imapAdapter.sync!(makeSession(host), { folderId: inbox, ...syncOptions }), fixture.clock.now() + 120_000)
    return { ...settled, writes: fixture.sockets.flatMap(socket => socket.writes), sockets: fixture.sockets }
  } finally { fixture.close() }
}
function idsOf(page: any): string[] { return (page?.items || []).map((item: any) => item.id) }
function uidsOf(page: any): number[] { return idsOf(page).map(id => Number(id.split(':')[1])) }
function checkpointOf(page: any): any { return page?.checkpoint ? JSON.parse(page.checkpoint) : undefined }
function cursorOf(page: any): any { return page?.nextCursor ? JSON.parse(page.nextCursor) : undefined }
function uidList(count: number): number[] { return Array.from({ length: count }, (_, index) => index + 1) }

async function main() {
  // 1) Cold start: EXAMINE EXISTS + one bounded sequence window. No SEARCH ALL.
  {
    resetMailbox(uidList(40))
    let loads = 0
    const cold = await runSync({ loadKnownIds: async () => { loads++; return [] } })
    const page = cold.result
    check(!cold.error && page?.items.length === 30, 'cold first page returns 30 headers')
    check(uidsOf(page).join(',') === Array.from({ length: 30 }, (_, index) => 40 - index).join(','), 'cold first page is newest-first')
    check(loads === 0, 'cold first page never loads local identities')
    check(!!page?.nextCursor && !page?.checkpoint, 'cold first page is a cursor snapshot, not a checkpoint')
    const cursor = cursorOf(page)
    check(cursor.nextSequence === 10 && cursor.beforeUid === 11 && cursor.anchorUids.join(',') === '11,12,13,14' && cursor.total === 40, 'window cursor records the sequence boundary, UID boundary and anchors')
    check(cold.writes.some(value => / FETCH 11:40 /.test(value)), 'cold page uses one bounded sequence FETCH')
    check(!cold.writes.some(value => /UID SEARCH/.test(value)), 'cold page sends no mailbox-wide UID SEARCH')
    check(cold.writes.some(value => / EXAMINE /.test(value)) && !cold.writes.some(value => / SELECT /.test(value)), 'sync stays read-only with EXAMINE')
    check(!cold.writes.some(value => /BODY\.PEEK\[\]/.test(value) || / (STORE|EXPUNGE) /.test(value)), 'header sync never requests MIME or writes')
  }

  // 2) Continuation: re-anchor on a delivered UID, then fetch the next window.
  {
    resetMailbox(uidList(40))
    const first = await runSync({})
    const next = await runSync({ cursor: first.result!.nextCursor, loadKnownIds: async () => { throw new Error('continuation must not load identities') } })
    check(!next.error && next.result?.items.length === 10 && !next.result?.nextCursor, 'continuation finishes the remaining 10 headers')
    check(uidsOf(next.result).join(',') === '10,9,8,7,6,5,4,3,2,1', 'continuation returns the oldest headers in order')
    check(!!next.result?.checkpoint, 'continuation commits the checkpoint only when history is complete')
    const cp = checkpointOf(next.result)
    check(cp.high === 40 && cp.validity === '5' && cp.fullAt === 0, 'checkpoint keeps UIDVALIDITY/high and scan timing')
    check(next.writes.some(value => /UID FETCH 11,12,13,14 \(UID\)/.test(value)), 'continuation re-anchors on already-delivered UIDs')
    check(next.writes.some(value => / FETCH 1:10 /.test(value)), 'continuation fetches the next bounded window')
    check(!next.writes.some(value => /UID SEARCH/.test(value)), 'continuation issues no UID SEARCH')
  }

  // 3) Empty mailbox: no placeholder rows, immediate checkpoint.
  {
    resetMailbox([])
    let loads = 0
    const empty = await runSync({ loadKnownIds: async () => { loads++; return [] } })
    check(!empty.error && empty.result?.items.length === 0 && !!empty.result?.checkpoint, 'empty mailbox completes with a checkpoint')
    check(checkpointOf(empty.result).high === 0, 'empty mailbox checkpoint has no high water mark')
    check(loads === 0 && !empty.writes.some(value => / (FETCH|UID SEARCH) /.test(value)), 'empty cold mailbox performs no search or fetch')
  }

  // 4) >50k mailbox: still one bounded first page, no hard failure.
  {
    resetMailbox(uidList(60007))
    const large = await runSync({})
    check(!large.error && large.result?.items.length === 30, '60k mailbox cold sync returns a bounded first page')
    check(uidsOf(large.result)[0] === 60007 && uidsOf(large.result)[29] === 59978, 'large mailbox first page is the newest 30')
    check(large.writes.some(value => / FETCH 59978:60007 /.test(value)), 'large mailbox uses a bounded sequence window')
    check(!large.writes.some(value => /UID SEARCH/.test(value)), 'large cold sync never lists all UIDs')
    check(cursorOf(large.result).nextSequence === 59977, 'large mailbox cursor continues below the first window')
  }

  // 5) EXPUNGE between pages: overlap is filtered by the UID boundary, no gap.
  {
    resetMailbox(uidList(40))
    const first = await runSync({})
    removeUids([5, 11, 12, 13])
    const rest = await runSync({ cursor: first.result!.nextCursor })
    check(!rest.error && rest.result?.items.length === 9, 'expunge shifts the next window without skipping')
    check(uidsOf(rest.result).join(',') === '10,9,8,7,6,4,3,2,1', 'expunge window returns exactly the surviving older UIDs')
    const firstUids = uidsOf(first.result)
    check(uidsOf(rest.result).every(uid => !firstUids.includes(uid)), 'expunge overlap is filtered by the UID boundary')
    const covered = new Set([...firstUids, ...uidsOf(rest.result)])
    check(mailbox.every(uid => covered.has(uid)), 'every surviving UID is covered after an expunge between pages')
    check(!!rest.result?.checkpoint, 'expunge-shifted continuation still completes the snapshot')
  }

  // 5b) All four window anchors expunged: a real restart from the newest page.
  // Removing only three anchors leaves the fourth alive, which still re-anchors;
  // here every recorded anchor is gone, so anchorSequence returns null and the
  // adapter must restart the bounded snapshot instead of guessing an offset.
  {
    resetMailbox(uidList(40)); modseq = '100'; changedUids = []
    const first = await runSync({})
    const firstCursor = cursorOf(first.result)
    check(firstCursor.anchorUids.length === 4, 'first page records four window anchors')
    removeUids(firstCursor.anchorUids)
    // A newer MODSEQ arrives mid-backfill: the restarted snapshot must still
    // keep the frozen 100 so the flag change is delivered by the next delta.
    modseq = '105'; flags.set(35, '\\Seen'); changedUids = [35]
    const knownForRestart = [...firstCursor.anchorUids.map((uid: number) => '5:' + uid), '5:35']
    const restarted = await runSync({ cursor: first.result!.nextCursor, knownIds: knownForRestart })
    const page = restarted.result
    check(!restarted.error && page?.items.length === 30 && uidsOf(page)[0] === 40, 'anchor loss restarts with the newest 30 surviving headers')
    check(restarted.writes.some(value => /UID FETCH 11,12,13,14 \(UID\)/.test(value)), 'restart probes every recorded anchor')
    check(restarted.writes.some(value => / FETCH 7:36 /.test(value)) && !restarted.writes.some(value => / FETCH 1:10 /.test(value)), 'restart refetches the newest window instead of a shifted offset')
    check(new Set(idsOf(page)).size === idsOf(page).length, 'restart page has no duplicate row id')
    check(idsOf(page).every(id => /^5:\d+$/.test(id)), 'restart rows keep the stable validity:uid key used for UI de-duplication')
    check(page?.removedIds.length === 0, 'restart never reports a deletion, even for the expunged anchors')
    check(!restarted.writes.some(value => / (SEARCH|STORE|EXPUNGE) /.test(value)), 'restart neither inventories nor writes to the mailbox')
    const restartCursor = cursorOf(page)
    check(restartCursor.nextSequence === 6 && restartCursor.beforeUid === 7 && restartCursor.anchorUids.join(',') === '7,8,9,10' && restartCursor.total === 36, 'restarted cursor tracks the surviving lowest anchors and count')
    check(restartCursor.modseq === '100', 'restart freezes the snapshot MODSEQ instead of the newer EXAMINE value')
    // The restarted page necessarily repeats rows already delivered before the
    // expunge; the continuation below must still reach the remaining history.
    const tail = await runSync({ cursor: page!.nextCursor })
    check(!tail.error && uidsOf(tail.result).join(',') === '6,5,4,3,2,1', 'restart continues below the surviving anchors without a gap')
    const saved = checkpointOf(tail.result)
    check(saved.high === 40 && saved.modseq === '100', 'restart completion keeps the frozen MODSEQ and high water mark')
    check(tail.result?.removedIds.length === 0, 'restart completion reports no deletions')
    const covered = new Set([...uidsOf(first.result), ...uidsOf(page), ...uidsOf(tail.result)])
    check(mailbox.every(uid => covered.has(uid)), 'every surviving UID is covered after an anchor-loss restart')
    const delta = await runSync({ checkpoint: tail.result!.checkpoint })
    check(!delta.error && uidsOf(delta.result).join(',') === '35' && delta.result?.items[0]?.isRead === true, 'post-restart delta delivers only the changed UID')
    check(delta.writes.some(value => /\(CHANGEDSINCE 100\)/.test(value)), 'post-restart delta starts from the frozen snapshot MODSEQ')
    check(!delta.writes.some(value => /FETCH \d+:\d+ \(UID FLAGS INTERNALDATE/.test(value)), 'post-restart delta does not re-fetch the already-covered header window')
    modseq = '100'
  }

  // 6) Missing/malformed EXISTS is a protocol fault, never a mailbox search.
  for (const mode of ['missing', 'bad'] as const) {
    resetMailbox(uidList(40)); existsMode = mode
    const malformed = await runSync({})
    check(malformed.error instanceof ExternalMailError && malformed.error.code === 'protocol', mode + ' EXISTS fails safe')
    check(!malformed.writes.some(value => / (FETCH|UID SEARCH) /.test(value)), mode + ' EXISTS never falls back to a mailbox search')
    check(malformed.sockets[0]?.destroyed === true, mode + ' EXISTS closes the unusable session')
  }
  existsMode = 'ok'

  // 7) Legacy checkpoint: bounded delta first; deletion checks are deferred.
  {
    resetMailbox(uidList(42)); flags.set(7, '\\Seen'); modseq = '105'; changedUids = [7]
    let loads = 0
    const cp = JSON.stringify({ v: 1, f: inbox, validity: '5', modseq: '100', high: 40 })
    const legacy = await runSync({ checkpoint: cp, loadKnownIds: async () => { loads++; return ['5:99'] } })
    check(!legacy.error && uidsOf(legacy.result).join(',') === '42,41,7', 'legacy checkpoint performs a bounded delta instead of a full scan')
    check(loads === 0, 'legacy first page never loads the local identity index')
    check(legacy.result?.removedIds.length === 0, 'legacy first page does not guess deletions')
    const searches = legacy.writes.filter(value => /UID SEARCH/.test(value))
    check(searches.length > 0 && /UID SEARCH UID 41:42/.test(searches[0]), 'legacy checkpoint searches a bounded new-UID span')
    check(!/SEARCH ALL/.test(legacy.writes.join('')) && !/SEARCH SINCE/.test(legacy.writes.join('')), 'legacy checkpoint never runs a mailbox inventory')
    check(legacy.writes.some(value => /\(CHANGEDSINCE 100\)/.test(value)), 'legacy checkpoint applies the trusted MODSEQ delta')
    const saved = checkpointOf(legacy.result)
    check(saved.high === 42 && saved.fullAt === 0, 'legacy checkpoint advances high but defers fullAt')
    // The deferred reconcile happens on a later pass, only against known IDs.
    const deferred = await runSync({ checkpoint: legacy.result!.checkpoint, knownIds: [...uidList(40).map(uid => '5:' + uid), '5:99'] }, FULL_RECONCILE_MS + 1)
    check(!deferred.error && deferred.result?.removedIds.join(',') === '5:99', 'deferred reconciliation checks known IDs later')
    check(!deferred.writes.some(value => /SEARCH ALL/.test(value)), 'deferred reconciliation uses targeted UID checks only')
    check(deferred.writes.some(value => /UID FETCH 99,40,39,/.test(value)), 'deferred reconciliation batches known UIDs newest-first')
  }

  // 8) Fresh trusted CONDSTORE: new UID + CHANGEDSINCE only, no inventory.
  {
    resetMailbox(uidList(42)); flags.set(7, '\\Seen'); modseq = '105'; changedUids = [7]
    const cp = JSON.stringify({ v: 1, f: inbox, validity: '5', modseq: '100', high: 40, at: 0, fullAt: 0 })
    const incremental = await runSync({ checkpoint: cp, loadKnownIds: async () => { throw new Error('delta must not load identities') } })
    check(!incremental.error && uidsOf(incremental.result).join(',') === '42,41,7', 'incremental sync fetches new UIDs then changed UIDs')
    check(incremental.writes.some(value => /\(CHANGEDSINCE 100\)/.test(value)), 'incremental sync uses the previous MODSEQ for flags')
    check(!incremental.writes.some(value => /SEARCH ALL/.test(value)), 'fresh incremental sync never inventories the mailbox')
    const saved = checkpointOf(incremental.result)
    check(saved.high === 42 && saved.modseq === '105' && saved.fullAt === 0, 'incremental checkpoint advances high/MODSEQ and preserves fullAt')
  }

  // 9) Unchanged HIGHESTMODSEQ avoids CHANGEDSINCE.
  {
    resetMailbox(uidList(40)); modseq = '100'; changedUids = [7]
    const cp = JSON.stringify({ v: 1, f: inbox, validity: '5', modseq: '100', high: 40, at: 0, fullAt: 0 })
    const same = await runSync({ checkpoint: cp })
    check(!same.error && same.result?.items.length === 0, 'unchanged MODSEQ yields an empty incremental page')
    check(!same.writes.some(value => /CHANGEDSINCE/.test(value)), 'unchanged MODSEQ skips CHANGEDSINCE entirely')
  }

  // 10) Stale timing: bounded deletion reconciliation, no SEARCH ALL failure.
  {
    resetMailbox(uidList(40)); modseq = '100'; changedUids = []
    let loads = 0
    const cp = JSON.stringify({ v: 1, f: inbox, validity: '5', modseq: '100', high: 40, at: 0, fullAt: 0 })
    const stale = await runSync({ checkpoint: cp, loadKnownIds: async () => { loads++; return [...uidList(39).map(uid => '5:' + uid), '5:99'] } }, FULL_RECONCILE_MS + 1)
    check(!stale.error && loads === 1, 'stale checkpoint wakes the lazy identity index once')
    check(stale.result?.removedIds.includes('5:99'), 'stale reconciliation reports the expunged UID')
    check(checkpointOf(stale.result).fullAt >= FULL_RECONCILE_MS, 'stale reconciliation refreshes fullAt')
    check(!stale.writes.some(value => /SEARCH (ALL|SINCE)/.test(value)), 'stale reconciliation never inventories the mailbox')
    check(stale.writes.some(value => /UID FETCH 99,39,38,/.test(value)), 'stale reconciliation checks known UIDs in one small batch')
  }

  // 11) Large trusted reconcile: bounded UID ranges, no SEARCH ALL, no failure.
  {
    resetMailbox(uidList(60007)); modseq = '100'; changedUids = []
    let loads = 0
    const cp = JSON.stringify({ v: 1, f: inbox, validity: '5', modseq: '100', high: 60007, at: 0, fullAt: 0 })
    const large = await runSync({ checkpoint: cp, loadKnownIds: async () => { loads++; return ['5:1', '5:60007', '5:99999'] } }, FULL_RECONCILE_MS + 1)
    check(!large.error && loads === 1, 'large trusted reconcile completes without a size failure')
    check(large.result?.removedIds.join(',') === '5:99999', 'large reconcile reports only the genuinely missing UID')
    check(!large.writes.some(value => /SEARCH (ALL|UID 1:)/.test(value)), 'large reconcile never walks or lists the mailbox')
    check(large.writes.some(value => /UID FETCH 99999,60007,1 \(UID\)/.test(value)), 'large reconcile checks only the known UIDs')
  }

  // 12) No trustworthy MODSEQ: bounded header window, never a full inventory.
  for (const scenario of ['no-condstore', 'missing-modseq', 'regressed-modseq'] as const) {
    resetMailbox(uidList(40)); flags.set(35, '\\Seen'); changedUids = []
    advertiseCondstore = scenario !== 'no-condstore'
    includeModseq = scenario !== 'missing-modseq'
    modseq = scenario === 'regressed-modseq' ? '99' : '100'
    const cp = JSON.stringify({ v: 1, f: inbox, validity: '5', modseq: '100', high: 40, at: 0, fullAt: 0 })
    const result = await runSync({ checkpoint: cp })
    check(!result.error && result.result?.items.length === 30, scenario + ': falls back to a bounded header window')
    check(result.result?.items.find(item => item.id === '5:35')?.isRead === true, scenario + ': changed read flag is visible immediately')
    check(result.writes.some(value => / FETCH 11:40 /.test(value)), scenario + ': uses the sequence window')
    check(!result.writes.some(value => /UID SEARCH (ALL|SINCE)/.test(value) || /CHANGEDSINCE/.test(value)), scenario + ': no inventory or untrusted flag delta')
  }
  advertiseCondstore = true; includeModseq = true; modseq = '100'

  // 12b) Sparse UIDs: flag changes must be scanned by SEQUENCE span.
  {
    resetMailbox([1, 1000000]); flags.set(1000000, '\\Seen'); modseq = '101'; changedUids = [1000000]
    const cp = JSON.stringify({ v: 1, f: inbox, validity: '5', modseq: '100', high: 1000000, at: 0, fullAt: 0 })
    const sparse = await runSync({ checkpoint: cp })
    check(!sparse.error && uidsOf(sparse.result).join(',') === '1000000', 'sparse high UID flag change is not skipped')
    check(sparse.result?.items[0]?.isRead === true, 'sparse high UID read flag is visible')
    check(sparse.writes.some(value => / FETCH 1:2 \(UID FLAGS\) \(CHANGEDSINCE 100\)/.test(value)), 'flag scan uses a sequence span')
    check(!sparse.writes.some(value => /UID FETCH 1:2/.test(value)), 'flag scan never uses a UID span')
  }

  // 12c) A huge new-UID burst falls back before any oversized SEARCH line.
  {
    resetMailbox(uidList(60100)); modseq = '100'; changedUids = []
    const cp = JSON.stringify({ v: 1, f: inbox, validity: '5', modseq: '100', high: 100, at: 0, fullAt: 0 })
    const burst = await runSync({ checkpoint: cp })
    check(!burst.error && burst.result?.items.length === 30, 'huge new-UID burst still returns a bounded page')
    check(!burst.writes.some(value => /UID SEARCH UID 101:\*/.test(value)), 'huge burst never sends an unbounded new-UID SEARCH')
    check(burst.writes.some(value => /UID FETCH \* \(UID\)/.test(value)), 'burst is bounded by a cheap max-UID probe')
    check(burst.writes.some(value => / FETCH 60071:60100 /.test(value)), 'burst falls back to the newest sequence window')
    check(!burst.result?.checkpoint && !!burst.result?.nextCursor, 'burst does not advance the checkpoint before history is scanned')
  }

  // 12d) A flag change during a window backfill must survive the checkpoint.
  {
    resetMailbox(uidList(40)); modseq = '100'; changedUids = []
    const first = await runSync({})
    flags.set(35, '\\Seen'); modseq = '101'; changedUids = [35]
    const rest = await runSync({ cursor: first.result!.nextCursor })
    check(!rest.error && checkpointOf(rest.result).modseq === '100', 'window completion keeps the snapshot start MODSEQ')
    const delta = await runSync({ checkpoint: rest.result!.checkpoint })
    check(!delta.error && uidsOf(delta.result).join(',') === '35' && delta.result?.items[0]?.isRead === true, 'mid-backfill flag change is delivered by the next delta')
    check(delta.writes.some(value => /\(CHANGEDSINCE 100\)/.test(value)), 'next delta starts from the frozen snapshot MODSEQ')
  }

  // 12e) Explicit known IDs can be checked after the first window page.
  {
    resetMailbox(uidList(40)); modseq = '100'; changedUids = []
    const page = await runSync({ knownIds: ['5:1', '5:2', '5:999'] })
    check(!page.error && page.result?.items.length === 30, 'known-ID check does not shrink the newest page')
    check(page.result?.removedIds.join(',') === '5:999', 'explicit known IDs are checked exactly')
    const headerAt = page.writes.findIndex(value => / FETCH 11:40 /.test(value))
    const knownAt = page.writes.findIndex(value => /UID FETCH 999,2,1 \(UID\)/.test(value))
    check(headerAt >= 0 && knownAt > headerAt, 'known-ID check runs after the header window')
    check(!page.writes.some(value => /SEARCH ALL/.test(value)), 'known-ID check never asks for a mailbox inventory')
  }

  // 12f) New UIDs just below the 32-bit ceiling stay inside a bounded search.
  {
    resetMailbox([1, MAX_UID - 1, MAX_UID]); modseq = '105'; changedUids = []
    const cp = JSON.stringify({ v: 1, f: inbox, validity: '5', modseq: '100', high: MAX_UID - 2, at: 0, fullAt: 0 })
    const near = await runSync({ checkpoint: cp })
    check(!near.error && uidsOf(near.result).join(',') === `${MAX_UID},${MAX_UID - 1}`, 'new UIDs adjacent to the ceiling are delivered')
    check(!near.writes.join('').includes(String(MAX_UID + 1)), 'no command overflows past the maximum legal UID')
    check(near.writes.some(value => new RegExp(`UID SEARCH UID ${MAX_UID - 1}:${MAX_UID}`).test(value)), 'new-UID search stays inside the legal range')
    check(!near.writes.some(value => /UID SEARCH UID \d+:\*/.test(value)), 'near-ceiling probe is never an unbounded UID range')
    const saved = checkpointOf(near.result)
    check(saved.high === MAX_UID && saved.modseq === '105', 'checkpoint accepts the maximum UID as a high water mark')
  }

  // 12g) UID exactly at the ceiling: no high+1 probe, bounded window, no false delete.
  {
    resetMailbox([1, MAX_UID - 1, MAX_UID]); modseq = '105'; changedUids = []; flags.set(MAX_UID, '\\Seen')
    const cp = JSON.stringify({ v: 1, f: inbox, validity: '5', modseq: '100', high: MAX_UID, at: 0, fullAt: 0 })
    const capped = await runSync({ checkpoint: cp, knownIds: ['5:1', `5:${MAX_UID}`] })
    check(!capped.error && uidsOf(capped.result).join(',') === `${MAX_UID},${MAX_UID - 1},1`, 'a ceiling high water mark still returns a bounded newest page')
    check(!capped.writes.some(value => /UID SEARCH/.test(value)), 'ceiling high water mark never issues a new-UID search')
    check(!capped.writes.join('').includes(String(MAX_UID + 1)), 'ceiling high water mark never computes high+1')
    check(capped.result?.items.find(item => item.id === `5:${MAX_UID}`)?.isRead === true, 'ceiling page still reflects current flags')
    check(capped.result?.removedIds.length === 0, 'existing ceiling UIDs are never reported as deleted')
    check(capped.writes.some(value => new RegExp(`UID FETCH ${MAX_UID},1 \\(UID\\)`).test(value)), 'known-ID check uses legal UID values only')
    check(new Set(idsOf(capped.result)).size === 3, 'ceiling page returns each UID exactly once')
    const saved = checkpointOf(capped.result)
    check(saved.high === MAX_UID && saved.modseq === '105', 'ceiling checkpoint neither wraps nor regresses')
    modseq = '100'
  }

  // 13) Old pending-UID cursor remains readable.
  {
    resetMailbox(uidList(40))
    const cursor = JSON.stringify({ v: 1, f: inbox, validity: '5', high: 40, at: 0, fullAt: 0, pending: [3, 2, 1] })
    const legacy = await runSync({ cursor, loadKnownIds: async () => { throw new Error('legacy cursor must not load identities') } })
    check(!legacy.error && uidsOf(legacy.result).join(',') === '3,2,1', 'legacy pending cursor is still honoured')
    check(!!legacy.result?.checkpoint && checkpointOf(legacy.result).high === 40, 'legacy cursor completion writes a compatible checkpoint')
    check(!legacy.writes.some(value => /UID SEARCH/.test(value)), 'legacy cursor continuation issues no search')
  }

  // 14) Cursor parser accepts the new window and rejects mixed/corrupt state.
  {
    const window = JSON.stringify({ v: 1, f: inbox, validity: '5', high: 40, at: 0, fullAt: 0, nextSequence: 10, beforeUid: 11, anchorUids: [11, 12], total: 40 })
    check((parseImapCursor(window, inbox) as any).nextSequence === 10, 'new window cursor parses')
    let rejected = false
    try { parseImapCursor(JSON.stringify({ ...JSON.parse(window), pending: [1] }), inbox) } catch { rejected = true }
    check(rejected, 'mixed pending/window cursor is rejected')
    rejected = false
    try { parseImapCursor(JSON.stringify({ ...JSON.parse(window), beforeUid: 0 }), inbox) } catch { rejected = true }
    check(rejected, 'invalid window UID boundary is rejected')
    rejected = false
    try { parseImapSyncCursor(window, inbox) } catch { rejected = true }
    check(rejected, 'legacy-only parser refuses a window cursor')
    const legacy = JSON.stringify({ v: 1, f: inbox, validity: '5', high: 40, pending: [2, 1] })
    check(parseImapSyncCursor(legacy, inbox).pending.length === 2, 'legacy pending cursor parser remains compatible')
  }

  // 15) Header must be bound to a valid UID in the same FETCH record.
  {
    resetMailbox(uidList(40)); corruptFetch = true
    const corrupt = await runSync({})
    check(corrupt.error instanceof ExternalMailError && corrupt.error.code === 'protocol', 'header with an invalid UID fails safe')
    corruptFetch = false
  }

  // 16) Cancellation before the first command writes nothing.
  {
    resetMailbox(uidList(40))
    const cancelled = await runSync({ isCancelled: () => true })
    check(cancelled.error instanceof ExternalMailError && cancelled.error.code === 'cancelled', 'cancelled sync reports cancelled')
    check(cancelled.sockets.length === 0, 'cancelled sync opens no socket')
  }

  // 17) LIST maps only a server-declared \Junk to specialUse, never Trash.
  {
    resetMailbox(uidList(1)); listMode = true
    const fixture = new ImapFixture(handler, { sessionIdleMs: 0 })
    try {
      const folders = await fixture.settle(imapAdapter.folders(makeSession()))
      const list = folders.result || []
      check(!folders.error && list.map(folder => folder.name).join(',') === 'INBOX,Junk,Trash', 'folder order and names stay unchanged')
      check(list.find(folder => folder.name === 'Junk')?.specialUse === 'junk', 'real \\Junk maps to specialUse junk')
      check(list.find(folder => folder.name === 'Trash')?.specialUse === undefined, '\\Trash is never treated as junk')
      check(list.find(folder => folder.name === 'INBOX')?.specialUse === undefined, 'INBOX has no specialUse')
    } finally { fixture.close() }
    listMode = false
  }

  Script.exit({ passed: checks.length, checks, virtualTime: true, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, realWrites: 0 })
}
main().catch(error => Script.exit({ error: error instanceof Error ? error.message : 'imap_incremental_offline_failed', passedBeforeFailure: checks.length, lastPassed: checks[checks.length - 1], liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, realWrites: 0 }))
