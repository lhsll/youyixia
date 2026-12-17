// One-shot Gmail IMAP verification only. No storage, folder listing, mail reads,
// SMTP, mutation, or retry port is present by design.
import { ExternalAdapter, ExternalErrorCode, ExternalMailError, ProviderSession } from './external-types'
import { newAccountId, normalizeAddress, normalizeExternalImapPassword, validateAccount } from './external-validation'

export type GmailVerifyOnceResult = {
  outcome: 'not_run' | 'verified' | 'failed' | 'blocked'
  stage: 'validation' | 'connection' | 'complete'
  errorCode?: ExternalErrorCode | 'already_attempted'
  imapConnectionsAttempted: 0 | 1
  accountSaved: false
  mailContentReads: 0
  smtpConnections: 0
  mutations: 0
}

const emptyResult = (): GmailVerifyOnceResult => ({ outcome: 'failed', stage: 'validation', imapConnectionsAttempted: 0, accountSaved: false, mailContentReads: 0, smtpConnections: 0, mutations: 0 })

export class GmailVerifyOnce {
  private attempted = false

  async run(addressInput: string, passwordInput: string, adapter: Pick<ExternalAdapter, 'verify'>): Promise<GmailVerifyOnceResult> {
    if (this.attempted) return { ...emptyResult(), outcome: 'blocked', errorCode: 'already_attempted' }
    this.attempted = true
    const result = emptyResult()
    let password = ''
    let temporary: ProviderSession | undefined
    try {
      const address = normalizeAddress(addressInput)
      password = normalizeExternalImapPassword('gmail', passwordInput)
      const account = validateAccount({ id: newAccountId(), provider: 'gmail', address, name: 'Gmail one-time verification', readOnly: true, createdAt: Date.now() })
      temporary = {
        account,
        secret: { password },
        saveSecret: () => { throw new ExternalMailError('auth', '本次只验证连接，不支持保存或刷新凭据。') },
      }
      password = ''
      result.stage = 'connection'
      result.imapConnectionsAttempted = 1
      const verified = await adapter.verify(temporary)
      if (normalizeAddress(verified.address) !== address) throw new ExternalMailError('protocol', '服务器返回的账户无法核对。')
      result.outcome = 'verified'
      result.stage = 'complete'
    } catch (error) {
      result.outcome = 'failed'
      const codes: ExternalErrorCode[] = ['validation', 'auth', 'network', 'protocol', 'too-large', 'permission', 'cancelled', 'storage', 'unknown']
      result.errorCode = error instanceof ExternalMailError && codes.includes(error.code) ? error.code : 'unknown'
      if (result.imapConnectionsAttempted === 0) result.stage = 'validation'
    } finally {
      if (temporary) temporary.secret = {}
      password = ''
    }
    return result
  }
}
