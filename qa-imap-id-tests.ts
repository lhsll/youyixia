// Offline only: virtual clock, injected TLS, synthetic credentials. No network.
import { Script } from 'scripting'
import { imapAdapter } from './external-imap'
import { MailTimeoutError, withImapReadRetry } from './mail-network-retry'
import { ExternalMailError, ProviderSession } from './external-types'
import { validateAccount } from './external-validation'
import { ImapFixture } from './qa-imap-fixture'
import type { FixtureCommand, FixtureSocket } from './qa-imap-fixture'

const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error('failed: ' + label); checks.push(label) }
function session(host = 'imap.example.com'): ProviderSession {
  return {
    account: validateAccount({ id: 'c'.repeat(32), provider: 'imap', address: 'fixture@example.com', name: 'Offline', imap: { host, port: 993 }, smtp: { host: 'smtp.example.com', port: 465 }, readOnly: true, createdAt: 1 }),
    secret: { password: 'abcdefghijklmnop' }, saveSecret: () => { throw new Error('unexpected secret write') },
  }
}
let caps: string[] = ['IMAP4rev1', 'UIDPLUS', 'ID']
let loginCapability: string | null = null
let loginMode: 'ok' | 'unsafe' = 'ok'
let examineMode: 'ok' | 'unsafe' = 'ok'
let idReplies: string[] = ['OK', 'OK']
let idIndex = 0
let idArgs: string[] = []
function handler(command: FixtureCommand, socket: FixtureSocket) {
  const send = (value: string) => socket.send(value)
  if (command.name === 'CAPABILITY') { send(`* CAPABILITY ${caps.join(' ')}\r\n${command.tag} OK caps\r\n`); return }
  if (command.name === 'ID') {
    idArgs.push(command.args)
    const reply = idReplies[idIndex++] || 'OK'
    if (reply === 'HANG') return
    if (reply === 'MALFORMED') { send(`${command.tag} WAT\r\n`); return }
    send(`${command.tag} ${reply} id\r\n`); return
  }
  if (command.name === 'LOGIN') {
    if (loginMode === 'unsafe') { send(`${command.tag} NO [AUTHENTICATIONFAILED] Unsafe Login. Please contact kefu@188.com for help\r\n`); return }
    const capability = loginCapability ? ` [CAPABILITY ${loginCapability}]` : ''
    send(`${command.tag} OK${capability} login\r\n`); return
  }
  if (command.name === 'EXAMINE') {
    if (examineMode === 'unsafe') { send(`${command.tag} NO [PRIVACYREQUIRED] Unsafe Login. Please contact kefu@188.com for help\r\n`); return }
    send(`* OK [UIDVALIDITY 5] selected\r\n* 0 EXISTS\r\n${command.tag} OK selected\r\n`); return
  }
  send(`${command.tag} OK\r\n`)
}
function reset(options: { caps?: string[]; loginCapability?: string | null; loginMode?: 'ok' | 'unsafe'; examineMode?: 'ok' | 'unsafe'; idReplies?: string[] } = {}) {
  caps = options.caps ?? ['IMAP4rev1', 'UIDPLUS', 'ID']
  loginCapability = options.loginCapability ?? null
  loginMode = options.loginMode ?? 'ok'
  examineMode = options.examineMode ?? 'ok'
  idReplies = options.idReplies ?? ['OK', 'OK']
  idIndex = 0
  idArgs = []
}
async function run(action: (value: ProviderSession) => Promise<unknown>, host = 'imap.example.com'): Promise<{ result?: unknown; error?: unknown; writes: string[]; sockets: FixtureSocket[] }> {
  const fixture = new ImapFixture(handler, { sessionIdleMs: 0 })
  try {
    const settled = await fixture.settle(action(session(host)))
    return { ...settled, writes: fixture.sockets.flatMap(socket => socket.writes), sockets: fixture.sockets }
  } finally { fixture.close() }
}
function indexOfCommand(writes: string[], pattern: RegExp): number { return writes.findIndex(value => pattern.test(value)) }
function idIndices(writes: string[]): number[] { return writes.map((value, index) => / ID /.test(value) ? index : -1).filter(index => index >= 0) }
const expectedId = '("name" "Seek Mail" "version" "1.0.0" "vendor" "Seek Mail")'

async function main() {
  // 1) ID before and after LOGIN when CAPABILITY advertises it.
  {
    reset()
    const result = await run(value => imapAdapter.verify(value))
    const ids = idIndices(result.writes)
    const login = indexOfCommand(result.writes, / LOGIN /)
    check(!result.error && ids.length === 2, 'ID is sent before and after LOGIN when supported')
    check(login > ids[0] && ids[1] > login, 'ID ordering brackets LOGIN')
    check(result.writes[ids[0]].includes(` ID ${expectedId}\r\n`), 'ID payload is fixed name/version/vendor')
    check(idArgs.length === 2 && idArgs.every(args => !args.includes('fixture@example.com') && !args.includes('imap.example.com') && !args.includes('/')), 'ID payload never contains the address, host or a path')
  }

  // 2) A post-auth CAPABILITY that omits ID is authoritative.
  {
    reset({ loginCapability: 'IMAP4rev1' })
    const result = await run(value => imapAdapter.verify(value))
    const ids = idIndices(result.writes)
    check(!result.error && ids.length === 1, 'post-auth capability can drop ID')
    check(ids[0] < indexOfCommand(result.writes, / LOGIN /), 'the remaining ID is the pre-login one')
  }

  // 3) A post-auth CAPABILITY that adds ID is authoritative.
  {
    reset({ caps: ['IMAP4rev1', 'UIDPLUS'], loginCapability: 'IMAP4rev1 ID' })
    const result = await run(value => imapAdapter.verify(value))
    const ids = idIndices(result.writes)
    check(!result.error && ids.length === 1, 'post-auth capability can add ID')
    check(ids[0] > indexOfCommand(result.writes, / LOGIN /), 'the ID is sent after LOGIN only')
  }

  // 4) No ID support: no ID command at all.
  {
    reset({ caps: ['IMAP4rev1', 'UIDPLUS'] })
    const result = await run(value => imapAdapter.verify(value))
    check(!result.error && idIndices(result.writes).length === 0 && idArgs.length === 0, 'unsupported ID is not sent')
  }

  // 5) NetEase compatibility: ID before LOGIN even without advertisement.
  {
    reset({ caps: ['IMAP4rev1', 'UIDPLUS'] })
    const result = await run(value => imapAdapter.verify(value), 'imap.163.com')
    const ids = idIndices(result.writes)
    check(!result.error && ids.length === 2, 'NetEase receives ID before and after LOGIN')
    check(ids[0] < indexOfCommand(result.writes, / LOGIN /), 'NetEase ID is sent before credentials')
  }

  // 6) Tagged NO/BAD for ID are ignored, not turned into a login failure.
  {
    reset({ idReplies: ['NO', 'BAD'] })
    const result = await run(value => imapAdapter.verify(value))
    check(!result.error && idIndices(result.writes).length === 2, 'ID NO/BAD replies are safely ignored')
  }

  // 7) A pre-login ID timeout is a transport failure and aborts before LOGIN.
  {
    reset({ idReplies: ['HANG', 'OK'] })
    const result = await run(value => imapAdapter.verify(value))
    check(result.error instanceof MailTimeoutError && result.error.reason === 'READ_TIMEOUT', 'pre-login ID timeout is not swallowed')
    check(!result.writes.some(value => / LOGIN /.test(value)), 'pre-login ID timeout sends no credentials')
    check(result.sockets[0]?.destroyed === true, 'pre-login ID timeout closes the socket')
  }

  // 8) A post-login ID timeout also propagates instead of pretending success.
  {
    reset({ idReplies: ['OK', 'HANG'] })
    const result = await run(value => imapAdapter.verify(value))
    check(result.error instanceof MailTimeoutError, 'post-login ID timeout is not swallowed')
    check(result.writes.some(value => / LOGIN /.test(value)), 'LOGIN did complete before the post-login ID timeout')
  }

  // 9) Unsafe Login is an auth outcome and is never retried in the background.
  for (const mode of ['login', 'examine'] as const) {
    reset(mode === 'login' ? { loginMode: 'unsafe' } : { examineMode: 'unsafe' })
    let attempts = 0
    const result = await run(value => withImapReadRetry(() => imapAdapter.verify(value), { onAttempt: () => { attempts++ } }))
    check(result.error instanceof ExternalMailError && result.error.code === 'auth', 'Unsafe Login on ' + mode + ' is classified as auth')
    check(attempts === 1, 'Unsafe Login on ' + mode + ' is not retried by the read retry layer')
  }

  // 10) A malformed tagged ID reply is not swallowed as an optional rejection.
  {
    reset({ idReplies: ['MALFORMED', 'OK'] })
    const result = await run(value => imapAdapter.verify(value))
    check(result.error instanceof ExternalMailError && result.error.code === 'protocol', 'malformed tagged ID reply propagates')
    check(!result.writes.some(value => / LOGIN /.test(value)), 'malformed pre-login ID reply sends no credentials')
  }

  Script.exit({ passed: checks.length, checks, virtualTime: true, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, realWrites: 0 })
}
main().catch(error => Script.exit({ error: error instanceof Error ? error.message : 'imap_id_offline_failed', passedBeforeFailure: checks.length, lastPassed: checks[checks.length - 1], liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, realWrites: 0 }))
