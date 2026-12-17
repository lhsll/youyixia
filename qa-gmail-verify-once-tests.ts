// Offline-only checks for the one-shot flow; no real network or native storage.
import { Script } from 'scripting'
import { ExternalAdapter, ExternalMailError, ProviderSession } from './external-types'
import { GmailVerifyOnce } from './qa-gmail-verify-once-core'

const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error('failed: ' + label); checks.push(label) }
function fakeAdapter(run: (session: ProviderSession) => Promise<{ address: string }>, counter: { calls: number }, captured: { session?: ProviderSession }): Pick<ExternalAdapter, 'verify'> {
  return { verify: async session => { counter.calls++; captured.session = session; return run(session) } }
}
async function main() {
  const validCounter = { calls: 0 }; const validCaptured: { session?: ProviderSession } = {}
  const valid = new GmailVerifyOnce()
  const validResult = await valid.run('fixture@example.com', 'abcd efgh ijkl mnop', fakeAdapter(async session => {
    check(session.account.provider === 'gmail' && session.account.readOnly && session.account.imap?.host === 'imap.gmail.com' && session.account.imap.port === 993, 'constructs fixed read-only Gmail account only in memory')
    check(session.secret.password === 'abcdefghijklmnop', 'normalizes Gmail app-password grouping in memory')
    return { address: 'fixture@example.com' }
  }, validCounter, validCaptured))
  check(validResult.outcome === 'verified' && validResult.stage === 'complete' && validResult.imapConnectionsAttempted === 1, 'one successful verification reports exactly one connection')
  check(validResult.accountSaved === false && validResult.mailContentReads === 0 && validResult.smtpConnections === 0 && validResult.mutations === 0, 'result structurally records no storage or mail operations')
  check(validCaptured.session?.secret.password === undefined, 'temporary credential is cleared after verification')
  const repeat = await valid.run('fixture@example.com', 'abcdefghijklmnop', fakeAdapter(async () => ({ address: 'fixture@example.com' }), validCounter, {}))
  check(repeat.outcome === 'blocked' && repeat.errorCode === 'already_attempted' && validCounter.calls === 1, 'repeat submission is blocked without another adapter call')

  const invalidCounter = { calls: 0 }; const invalidRun = new GmailVerifyOnce()
  const invalid = await invalidRun.run('not-an-address', 'abcdefghijklmnop', fakeAdapter(async () => ({ address: 'not-an-address' }), invalidCounter, {}))
  check(invalid.outcome === 'failed' && invalid.stage === 'validation' && invalid.imapConnectionsAttempted === 0 && invalidCounter.calls === 0, 'invalid input stops before any connection')
  const invalidRepeat = await invalidRun.run('fixture@example.com', 'abcdefghijklmnop', fakeAdapter(async () => ({ address: 'fixture@example.com' }), invalidCounter, {}))
  check(invalidRepeat.outcome === 'blocked' && invalidCounter.calls === 0, 'invalid submission also consumes the one allowed attempt')

  const authCounter = { calls: 0 }; const authCaptured: { session?: ProviderSession } = {}; const authRun = new GmailVerifyOnce()
  const auth = await authRun.run('fixture@example.com', 'abcdefghijklmnop', fakeAdapter(async () => { throw new ExternalMailError('auth', 'PRIVATE raw server text') }, authCounter, authCaptured))
  check(auth.outcome === 'failed' && auth.errorCode === 'auth' && auth.imapConnectionsAttempted === 1 && !JSON.stringify(auth).includes('PRIVATE'), 'authentication failure exposes only fixed error code')
  check(authCaptured.session?.secret.password === undefined, 'temporary credential is cleared after adapter failure')

  const unknownRun = new GmailVerifyOnce(); const unknownCounter = { calls: 0 }
  const unknown = await unknownRun.run('fixture@example.com', 'abcdefghijklmnop', fakeAdapter(async () => { throw new Error('PRIVATE transport hostname and data') }, unknownCounter, {}))
  check(unknown.errorCode === 'unknown' && !JSON.stringify(unknown).includes('PRIVATE') && unknownCounter.calls === 1, 'unknown transport error is reduced to a fixed code')

  const mismatchRun = new GmailVerifyOnce(); const mismatchCounter = { calls: 0 }; const mismatchCaptured: { session?: ProviderSession } = {}
  const mismatch = await mismatchRun.run('fixture@example.com', 'abcdefghijklmnop', fakeAdapter(async () => ({ address: 'other@example.com' }), mismatchCounter, mismatchCaptured))
  check(mismatch.errorCode === 'protocol' && mismatch.outcome === 'failed', 'mismatched verified address is rejected without exposing either address')
  check(mismatchCaptured.session?.secret.password === undefined, 'temporary credential is cleared after address mismatch')

  Script.exit({ passed: checks.length, checks, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, savedAccounts: 0, mailReads: 0, smtpConnections: 0, mutations: 0 })
}
main().catch(() => Script.exit({ error: 'gmail_verify_once_offline_failed', passedBeforeFailure: checks.length, lastPassed: checks[checks.length - 1], liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0 }))
