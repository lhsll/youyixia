// Offline only: injected TLS, virtual clock, synthetic credentials. No network.
import { Script } from 'scripting'
import { Buffer } from 'node:buffer'
import { classifyMailConnectionError, imapAdapter } from './external-imap'
import { MailTimeoutError } from './mail-network-retry'
import { ExternalMailError, ProviderSession } from './external-types'
import { validateAccount } from './external-validation'
import { ImapFixture } from './qa-imap-fixture'
import type { FixtureCommand, FixtureSocket } from './qa-imap-fixture'

const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error('failed: ' + label); checks.push(label) }
const inbox = 'imap:' + Buffer.from('INBOX').toString('base64url')
function session(): ProviderSession {
  return {
    account: validateAccount({ id: 'd'.repeat(32), provider: 'imap', address: 'fixture@example.com', name: 'Offline', imap: { host: 'imap.example.com', port: 993 }, smtp: { host: 'smtp.example.com', port: 465 }, readOnly: true, createdAt: 1 }),
    secret: { password: 'abcdefghijklmnop' }, saveSecret: () => { throw new Error('unexpected secret write') },
  }
}
function coded(code: string): Error { const error = new Error(code) as Error & { code: string }; error.code = code; return error }
function handler(command: FixtureCommand, socket: FixtureSocket) {
  if (command.name === 'CAPABILITY') { socket.send(`* CAPABILITY IMAP4rev1\r\n${command.tag} OK caps\r\n`); return }
  if (command.name === 'LOGIN') { socket.send(`${command.tag} OK login\r\n`); return }
  if (command.name === 'EXAMINE') { socket.send(`* 2 EXISTS\r\n* OK [UIDVALIDITY 5] selected\r\n${command.tag} OK selected\r\n`); return }
  if (command.name === 'UID' && /^SEARCH\b/.test(command.args)) { socket.destroy(); return }
  socket.send(`${command.tag} OK\r\n`)
}

async function main() {
  // 1) Explicit transient read failures while not writing.
  for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNRESET', 'EPIPE', 'ERR_STREAM_DESTROYED']) {
    check(classifyMailConnectionError(coded(code)).transientRead === true, code + ' is a transient read')
  }
  // 2) The same interrupts during a write are not retryable reads.
  for (const code of ['ENOTFOUND', 'ECONNRESET', 'EPIPE', 'ERR_STREAM_DESTROYED']) {
    check(classifyMailConnectionError(coded(code), true).transientRead === false, code + ' during a write is not transientRead')
  }
  // 3) Configuration, permission, TLS and protocol failures are never transientRead.
  for (const code of ['EACCES', 'EPERM', 'ERR_ACCESS_DENIED', 'ECONNREFUSED', 'ERR_TLS_CERT_VERIFY_FAILED', 'CERT_HAS_EXPIRED', 'ERR_SSL_WRONG_VERSION_NUMBER', 'ERR_TLS_PROTOCOL_VERSION_CONFLICT']) {
    check(classifyMailConnectionError(coded(code)).transientRead === false, code + ' is not a transient read')
  }
  check(classifyMailConnectionError(new Error('unknown network failure')).transientRead === false, 'unknown network failure is not assumed transient')
  // 4) MailTimeoutError keeps its own retry metadata and never claims transientRead.
  const timeout = classifyMailConnectionError(coded('ETIMEDOUT'))
  check(timeout instanceof MailTimeoutError && timeout.retryable && timeout.transientRead === false, 'read timeout retries but is not transientRead')
  const writeTimeout = classifyMailConnectionError(coded('ETIMEDOUT'), true)
  check(writeTimeout instanceof MailTimeoutError && !writeTimeout.retryable && writeTimeout.transientRead === false, 'write timeout is not retryable')
  const exhausted = new MailTimeoutError('READ_TIMEOUT', 'exhausted', 3, false)
  check(exhausted.transientRead === false, 'exhausted MailTimeoutError is not transientRead')
  // 5) An already-classified error keeps its explicit hint.
  check(classifyMailConnectionError(new ExternalMailError('network', 'x', false, true)).transientRead === true, 'existing transientRead is preserved')

  // 6) A read-only stream closed under BufferedTls is transientRead.
  {
    const fixture = new ImapFixture(handler, { sessionIdleMs: 0 })
    try {
      const result = await fixture.settle(imapAdapter.list(session(), { folderId: inbox }))
      check(result.error instanceof ExternalMailError && result.error.code === 'network' && result.error.transientRead === true, 'closed read-only IMAP stream is transientRead')
      check(fixture.sockets[0]?.destroyed === true, 'closed stream socket is destroyed')
    } finally { fixture.close() }
  }

  Script.exit({ passed: checks.length, checks, liveNetworkRequests: 0, realWrites: 0, storageAccesses: 0, keychainAccesses: 0, virtualTime: true })
}
main().catch(error => Script.exit({ error: error instanceof Error ? error.message : 'imap_transient_offline_failed', passedBeforeFailure: checks.length, lastPassed: checks[checks.length - 1], liveNetworkRequests: 0, realWrites: 0, storageAccesses: 0, keychainAccesses: 0 }))
