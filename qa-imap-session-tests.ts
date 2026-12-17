// Offline only: virtual clock, injected TLS, synthetic credentials. No network.
import { Script } from 'scripting'
import { Buffer } from 'node:buffer'
import { closeImapSessions, imapAdapter } from './external-imap'
import { ExternalAccountStore } from './external-store'
import { ExternalMailError, ProviderSession } from './external-types'
import { validateAccount } from './external-validation'
import { MailTimeoutError } from './mail-network-retry'
import { encode, ImapFixture } from './qa-imap-fixture'
import type { FixtureCommand, FixtureSocket } from './qa-imap-fixture'

const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error('failed: ' + label); checks.push(label) }
const inbox = 'imap:' + Buffer.from('INBOX').toString('base64url')
function makeSession(password = 'abcdefghijklmnop'): ProviderSession {
  return {
    account: validateAccount({ id: 'a'.repeat(32), provider: 'imap', address: 'fixture@example.com', name: 'Offline', imap: { host: 'imap.example.com', port: 993 }, smtp: { host: 'smtp.example.com', port: 465 }, readOnly: true, createdAt: 1 }),
    secret: { password },
    saveSecret: () => { throw new Error('unexpected secret write') },
  }
}
type Mode = 'normal' | 'drop-search' | 'fail-noop' | 'login-hang' | 'login-no' | 'slow-fetch' | 'invalidate-before-login'
let mode: Mode = 'normal'
let currentIdentity = true
let unsolicitedHeaders = false
function headerBytes(id: number): Uint8Array {
  return encode(`From: sender@example.net\r\nTo: fixture@example.com\r\nSubject: message ${id}\r\nDate: Fri, 28 Nov 2026 10:00:00 +0000\r\n\r\n`)
}
function handler(command: FixtureCommand, socket: FixtureSocket) {
  if (command.name === 'CAPABILITY') { if (mode === 'invalidate-before-login') currentIdentity = false; socket.send(`* CAPABILITY IMAP4rev1 UIDPLUS CONDSTORE\r\n${command.tag} OK caps\r\n`); return }
  if (command.name === 'LOGIN') {
    if (mode === 'login-hang') return
    socket.send(mode === 'login-no' ? `${command.tag} NO auth\r\n` : `${command.tag} OK login\r\n`)
    return
  }
  if (command.name === 'NOOP') { if (mode === 'fail-noop') { socket.destroy(); return } socket.send(`${command.tag} OK noop\r\n`); return }
  if (command.name === 'EXAMINE') { socket.send(`* 2 EXISTS\r\n* OK [UIDVALIDITY 7] selected\r\n${command.tag} OK selected\r\n`); return }
  if (command.name === 'UID' && /^SEARCH\b/.test(command.args)) {
    if (mode === 'drop-search') { socket.destroy(); return }
    socket.send(`* SEARCH 2 3\r\n${command.tag} OK search\r\n`); return
  }
  if (command.name === 'UID' && /^FETCH\b/.test(command.args)) {
    if (unsolicitedHeaders) {
      socket.send('* 9 FETCH (UID 99 FLAGS (\\Seen))\r\n* 2 FETCH (UID 2 FLAGS (\\Flagged))\r\n')
      const foreign = headerBytes(98)
      socket.send(`* 8 FETCH (UID 98 BODY[HEADER.FIELDS (SUBJECT)] {${foreign.byteLength}}\r\n`)
      socket.send(foreign); socket.send(')\r\n')
    }
    const ids = /FETCH ([\d,]+)/.exec(command.args)?.[1]?.split(',').map(Number) || []
    const respond = () => {
      for (const id of ids) {
        const header = headerBytes(id)
        socket.send(encode(`* ${id} FETCH (UID ${id} BODY[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID CONTENT-TYPE CONTENT-DISPOSITION)] {${header.byteLength}}\r\n`))
        socket.send(header)
        socket.send(encode(')\r\n'))
      }
      socket.send(`${command.tag} OK fetch\r\n`)
    }
    if (mode === 'slow-fetch') socket.later(5_000, respond)
    else respond()
    return
  }
  socket.send(`${command.tag} OK\r\n`)
}
function logins(socket: FixtureSocket | undefined): number { return socket ? socket.writes.filter(value => / LOGIN /.test(value)).length : 0 }
async function main() {
  // 1) Reuse, NOOP probe, idle expiry, timer cleanup.
  {
    mode = 'normal'
    const fixture = new ImapFixture(handler)
    try {
      const first = await fixture.settle(imapAdapter.list(makeSession(), { folderId: inbox }))
      check(!first.error && first.result?.items.length === 2, 'first list succeeds over one pooled TLS session')
      check(fixture.sockets.length === 1 && logins(fixture.sockets[0]) === 1, 'first operation logs in exactly once')
      const second = await fixture.settle(imapAdapter.list(makeSession(), { folderId: inbox }))
      check(!second.error && fixture.sockets.length === 1 && logins(fixture.sockets[0]) === 1, 'second operation reuses the session without replaying LOGIN')
      check(fixture.clock.pendingCount === 1, 'idle session holds exactly one bounded expiry timer')
      check(fixture.sockets[0].timeoutValues.includes(0), 'parked session disables the 25 second native inactivity timeout')
      await fixture.advance(31_000)
      const probed = await fixture.settle(imapAdapter.list(makeSession(), { folderId: inbox }))
      check(!probed.error && fixture.sockets.length === 1, 'long-idle session is reused after a successful NOOP probe')
      check(fixture.sockets[0].writes.some(value => / NOOP\r\n$/.test(value)), 'NOOP is sent before the next command on a long-idle session')
      check(fixture.sockets[0].timeoutValues.filter(value => value === 25_000).length >= 2, 'borrowed session re-arms the native timeout before commands')
      await fixture.advance(90_000)
      check(fixture.sockets[0].destroyed, 'idle expiry closes the socket without an explicit LOGOUT')
      const fresh = await fixture.settle(imapAdapter.list(makeSession(), { folderId: inbox }))
      check(!fresh.error && fixture.sockets.length === 2 && logins(fixture.sockets[1]) === 1, 'operation after expiry opens a fresh TLS session and logs in once')
    } finally { fixture.close() }
    check(fixture.clock.pendingCount === 0, 'closing pooled sessions clears every virtual idle timer')
  }

  // 2) Concurrent readers serialize on one account session.
  {
    mode = 'normal'
    const fixture = new ImapFixture(handler)
    try {
      const both = await fixture.settle(Promise.all([imapAdapter.list(makeSession(), { folderId: inbox }), imapAdapter.list(makeSession(), { folderId: inbox })]))
      check(!both.error, 'two concurrent list calls both complete')
      const socket = fixture.sockets[0]
      check(fixture.sockets.length === 1 && logins(socket) === 1, 'concurrent calls share one authenticated socket')
      const shape = socket.writes.map(value => / CAPABILITY/.test(value) ? 'C' : / LOGIN /.test(value) ? 'L' : / EXAMINE /.test(value) ? 'E' : / UID SEARCH/.test(value) ? 'S' : / UID FETCH/.test(value) ? 'F' : '?').join('')
      check(shape === 'CLESEFESEF', 'commands are serialized instead of interleaving on one IMAP session')
    } finally { fixture.close() }
  }

  // 3) Credential replacement evicts the old session instead of reusing it.
  {
    mode = 'normal'
    const fixture = new ImapFixture(handler)
    try {
      await fixture.settle(imapAdapter.list(makeSession('abcdefghijklmnop'), { folderId: inbox }))
      const old = fixture.sockets[0]
      const replaced = await fixture.settle(imapAdapter.list(makeSession('zzzzzzzzzzzzzzzz'), { folderId: inbox }))
      check(!replaced.error && fixture.sockets.length === 2 && old.destroyed, 'credential change closes the previous idle session')
      check(fixture.sockets[1].writes.some(value => / LOGIN /.test(value) && value.includes('"zzzzzzzzzzzzzzzz"')), 'new session logs in with the replacement credential only')
      check(!old.writes.some(value => value.includes('zzzzzzzzzzzzzzzz')), 'old session never sees the replacement credential')
    } finally { fixture.close() }
  }

  // 3b) connectionEpoch changes evict even when the password is unchanged.
  {
    mode = 'normal'
    const fixture = new ImapFixture(handler)
    try {
      await fixture.settle(imapAdapter.list({ ...makeSession(), connectionEpoch: 'epoch-one' }, { folderId: inbox }))
      const old = fixture.sockets[0]
      const next = await fixture.settle(imapAdapter.list({ ...makeSession(), connectionEpoch: 'epoch-two' }, { folderId: inbox }))
      check(!next.error && fixture.sockets.length === 2 && old.destroyed, 'credential epoch change evicts the previous authenticated session')
      check(logins(fixture.sockets[1]) === 1, 'epoch change requires exactly one new LOGIN')
    } finally { fixture.close() }
  }

  // 4) A dropped command is not replayed automatically.
  {
    mode = 'normal'
    const fixture = new ImapFixture(handler)
    try {
      await fixture.settle(imapAdapter.list(makeSession(), { folderId: inbox }))
      mode = 'drop-search'
      const dropped = await fixture.settle(imapAdapter.list(makeSession(), { folderId: inbox }))
      check(dropped.error instanceof ExternalMailError && dropped.error.code === 'network', 'mid-command disconnect rejects instead of returning partial headers')
      check(fixture.sockets.length === 1 && fixture.sockets[0].writes.filter(value => /UID SEARCH/.test(value)).length === 2, 'failed command is written once and never replayed on the old session')
      mode = 'normal'
      const recovered = await fixture.settle(imapAdapter.list(makeSession(), { folderId: inbox }))
      check(!recovered.error && fixture.sockets.length === 2 && logins(fixture.sockets[1]) === 1, 'next operation opens a fresh session and performs a new LOGIN')
    } finally { fixture.close() }
  }

  // 5) Ambiguous LOGIN timeout is single-shot and closes.
  {
    mode = 'login-hang'
    const fixture = new ImapFixture(handler)
    try {
      const hang = await fixture.settle(imapAdapter.list(makeSession(), { folderId: inbox }), 30_000)
      check(hang.error instanceof MailTimeoutError && hang.error.reason === 'READ_TIMEOUT' && !hang.error.retryable, 'ambiguous LOGIN timeout is not marked retryable')
      check(fixture.sockets.length === 1 && fixture.sockets[0].writes.filter(value => / LOGIN /.test(value)).length === 1, 'timed-out LOGIN is written exactly once with no automatic replay')
      check(fixture.sockets[0].destroyed && fixture.clock.pendingCount === 0, 'timed-out LOGIN closes its socket and leaves no timer')
    } finally { mode = 'normal'; fixture.close() }
  }

  // 6) A failed NOOP probe reconnects before writing any user command.
  {
    mode = 'normal'
    const fixture = new ImapFixture(handler)
    try {
      await fixture.settle(imapAdapter.list(makeSession(), { folderId: inbox }))
      await fixture.advance(31_000)
      const beforeReconnect = fixture.sockets[0].writes.length
      mode = 'fail-noop'
      const reconnected = await fixture.settle(imapAdapter.list(makeSession(), { folderId: inbox }))
      check(!reconnected.error && fixture.sockets.length === 2 && logins(fixture.sockets[1]) === 1, 'failed NOOP probe opens a fresh authenticated session')
      check(!fixture.sockets[0].writes.slice(beforeReconnect).some(value => / EXAMINE /.test(value)) && fixture.sockets[0].writes.slice(beforeReconnect).some(value => / NOOP\b/.test(value)) && fixture.sockets[1].writes.some(value => / EXAMINE /.test(value)), 'user command runs only after the safe reconnect, never on the dead session')
    } finally { mode = 'normal'; fixture.close() }
  }

  // 7) A waiting lease re-checks account identity before sending any command.
  {
    mode = 'slow-fetch'
    const fixture = new ImapFixture(handler)
    try {
      const first = imapAdapter.list(makeSession(), { folderId: inbox })
      const sentinel = new ExternalMailError('auth', 'account removed while waiting')
      let assertCalls = 0
      const second = imapAdapter.list({ ...makeSession(), assertCurrent: () => { assertCalls++; throw sentinel } }, { folderId: inbox })
      const both = await fixture.settle(Promise.allSettled([first, second]), 120_000)
      const results = both.result as Array<PromiseSettledResult<unknown>> | undefined
      check(results?.[0].status === 'fulfilled', 'first lease completes while the second waits')
      check(results?.[1].status === 'rejected' && (results[1] as PromiseRejectedResult).reason === sentinel && assertCalls >= 1, 'waiting lease re-checks the account and rejects removal before any new command')
      check(fixture.sockets.length === 1 && fixture.sockets[0].writes.length === 6, 'rejected waiting lease sends no LOGIN, EXAMINE or fetch on the pooled session')
    } finally { mode = 'normal'; fixture.close() }
  }

  // 8) A failed lease (LOGIN NO) releases the account gate and leaves no pool entry.
  {
    mode = 'login-no'
    const fixture = new ImapFixture(handler)
    try {
      const failed = await fixture.settle(imapAdapter.list(makeSession(), { folderId: inbox }))
      check(failed.error instanceof ExternalMailError && failed.error.code === 'auth', 'failed LOGIN is reported without retry')
      check(fixture.sockets.length === 1 && !fixture.sockets[0].writes.some(value => / EXAMINE /.test(value)), 'failed lease sends no user command')
      mode = 'normal'
      const recovered = await fixture.settle(imapAdapter.list(makeSession(), { folderId: inbox }))
      check(!recovered.error && fixture.sockets.length === 2 && fixture.sockets[1].writes.some(value => / EXAMINE /.test(value)), 'next lease acquires the gate and completes after a failed lease')
    } finally { mode = 'normal'; fixture.close() }
  }

  // 9) assertCurrent is invoked on a successful lease too.
  {
    mode = 'normal'
    const fixture = new ImapFixture(handler)
    try {
      let calls = 0
      const guarded = { ...makeSession(), assertCurrent: () => { calls++ } }
      const result = await fixture.settle(imapAdapter.list(guarded, { folderId: inbox }))
      check(!result.error && calls >= 1, 'successful lease checks account identity before commands')
    } finally { fixture.close() }
  }

  // 10) Background cleanup closes idle sockets, never an in-progress command.
  {
    mode = 'slow-fetch'
    const fixture = new ImapFixture(handler)
    try {
      const pending = imapAdapter.list(makeSession(), { folderId: inbox })
      await fixture.advance(100)
      check(fixture.sockets.length === 1 && fixture.sockets[0].writes.some(value => /UID FETCH/.test(value)), 'background fixture reaches an active fetch')
      closeImapSessions(undefined, true)
      check(!fixture.sockets[0].destroyed, 'background cleanup does not interrupt an active command')
      const result = await fixture.settle(pending)
      check(!result.error, 'active command completes after idle-only cleanup')
      closeImapSessions(undefined, true)
      check(fixture.sockets[0].destroyed && fixture.clock.pendingCount === 0, 'background cleanup closes the parked session and clears its timer')
    } finally { mode = 'normal'; fixture.close() }
  }

  // 11) Credential invalidation during a lease cannot re-park a detached socket.
  {
    mode = 'slow-fetch'
    const fixture = new ImapFixture(handler)
    try {
      const pending = imapAdapter.list(makeSession(), { folderId: inbox })
      await fixture.advance(100)
      closeImapSessions(makeSession().account.id)
      const result = await fixture.settle(pending)
      check(result.error instanceof ExternalMailError && fixture.sockets[0].destroyed, 'credential cleanup closes a busy lease and rejects its read')
      check(fixture.clock.pendingCount === 0, 'a detached busy lease leaves no stray parking timer')
    } finally { mode = 'normal'; fixture.close() }
  }

  // 12) Removal during the handshake/CAPABILITY phase stops before LOGIN.
  {
    mode = 'invalidate-before-login'; currentIdentity = true
    const fixture = new ImapFixture(handler)
    try {
      const guarded = { ...makeSession(), assertCurrent: () => { if (!currentIdentity) throw new ExternalMailError('auth', 'synthetic epoch changed') } }
      const result = await fixture.settle(imapAdapter.list(guarded, { folderId: inbox }))
      check(result.error instanceof ExternalMailError && result.error.code === 'auth', 'epoch change before LOGIN aborts authentication')
      check(logins(fixture.sockets[0]) === 0 && fixture.sockets[0].destroyed, 'invalidated connection writes no LOGIN and is destroyed')
    } finally { mode = 'normal'; currentIdentity = true; fixture.close() }
  }

  // 13) Five concurrent accounts drain to at most four idle sessions.
  {
    mode = 'slow-fetch'
    const fixture = new ImapFixture(handler)
    try {
      const calls = Array.from({ length: 5 }, (_, index) => {
        const session = makeSession(); session.account = { ...session.account, id: String(index + 1).repeat(32) }
        return imapAdapter.list(session, { folderId: inbox })
      })
      const result = await fixture.settle(Promise.all(calls))
      check(!result.error && fixture.sockets.length === 5, 'five concurrent account leases all complete without cross-account sharing')
      check(fixture.sockets.filter(socket => !socket.destroyed).length === 4 && fixture.clock.pendingCount === 4, 'pool enforces the four-idle-session limit after concurrent leases finish')
    } finally { mode = 'normal'; fixture.close() }
  }

  // 14) Account-store edits use injected memory only; rename keeps the lease.
  {
    mode = 'normal'
    const fixture = new ImapFixture(handler)
    const memory = new Map<string, string>()
    const store = new ExternalAccountStore({ get: key => memory.get(key) ?? null, set: (key, value) => { memory.set(key, value); return true } })
    try {
      const input = makeSession()
      const account = store.save(input.account, input.secret)
      await fixture.settle(imapAdapter.list(store.session(account.id), { folderId: inbox }))
      store.rename(account.id, 'Renamed offline')
      check(!fixture.sockets[0].destroyed, 'local rename keeps the authenticated session')
      store.save(account, { password: 'replacement-synthetic-password' })
      check(fixture.sockets[0].destroyed && fixture.clock.pendingCount === 0, 'credential replacement immediately closes the old idle session')
      const next = await fixture.settle(imapAdapter.list(store.session(account.id), { folderId: inbox }))
      check(!next.error && fixture.sockets.length === 2, 'replacement credential opens a separate authenticated session')
      store.remove(account.id)
      check(fixture.sockets[1].destroyed && fixture.clock.pendingCount === 0, 'account removal immediately closes its idle session')
    } finally { fixture.close() }
  }

  // 15) Reused sessions may receive unsolicited FLAGS; never fabricate mail rows.
  {
    mode = 'normal'
    const fixture = new ImapFixture(handler)
    try {
      await fixture.settle(imapAdapter.list(makeSession(), { folderId: inbox }))
      unsolicitedHeaders = true
      const result = await fixture.settle(imapAdapter.list(makeSession(), { folderId: inbox }))
      check(!result.error && JSON.stringify(result.result?.items.map(item => item.id)) === JSON.stringify(['7:3', '7:2']), 'unsolicited FLAGS and foreign headers never create phantom or duplicate mail rows')
      check(fixture.sockets.length === 1 && logins(fixture.sockets[0]) === 1, 'unsolicited FETCH handling keeps the valid authenticated session reusable')
    } finally { unsolicitedHeaders = false; fixture.close() }
  }

  Script.exit({ passed: checks.length, checks, virtualTime: true, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, realWrites: 0 })
}
main().catch(error => Script.exit({ error: error instanceof Error ? error.message : 'imap_session_offline_failed', passedBeforeFailure: checks.length, lastPassed: checks[checks.length - 1], liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, realWrites: 0 }))
