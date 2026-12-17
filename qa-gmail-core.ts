// Explicit opt-in Gmail login checks. No default execution and no native IO.
// Ports deliberately omit SMTP, message-body reads, attachment exports and flags.
import { ExternalAccount, ExternalAdapter, ExternalMailError, ExternalErrorCode, ExternalSecret, ProviderSession } from './external-types'
import { newAccountId, validateAccount, normalizeAddress, normalizeExternalImapPassword } from './external-validation'

export type GmailCheckStage = 'validation' | 'authentication' | 'save' | 'folders' | 'headers' | 'finished'
export interface GmailCheckReport {
  outcome: 'passed' | 'partial' | 'failed' | 'cancelled'
  stage: GmailCheckStage
  authenticationPassed: boolean
  savedReadOnly: boolean
  foldersPassed: boolean
  headersPassed: boolean
  folderCount: number
  messageHeaderCount: number
  hasMoreHeaders: boolean
  imapConnectionsAttempted: number
  errorCode?: ExternalErrorCode
  mailBodyRequests: 0
  smtpConnections: 0
  mailMutations: 0
  attachmentExports: 0
  remoteImageRequests: 0
}
export interface GmailCheckStore {
  list(): ExternalAccount[]
  save(account: ExternalAccount, secret: ExternalSecret): ExternalAccount
  session(id: string): ProviderSession
  assertCurrent(session: ProviderSession): void
}
export interface GmailCheckPorts {
  store: GmailCheckStore
  adapter: Pick<ExternalAdapter, 'verify' | 'folders' | 'list'>
}
export function emptyGmailReport(): GmailCheckReport {
  return { outcome: 'cancelled', stage: 'validation', authenticationPassed: false, savedReadOnly: false, foldersPassed: false, headersPassed: false, folderCount: 0, messageHeaderCount: 0, hasMoreHeaders: false, imapConnectionsAttempted: 0, mailBodyRequests: 0, smtpConnections: 0, mailMutations: 0, attachmentExports: 0, remoteImageRequests: 0 }
}
export async function checkGmailReadOnly(addressInput: string, passwordInput: string, ports: GmailCheckPorts, options: { cancelled?: () => boolean; onStage?: (stage: GmailCheckStage) => void } = {}): Promise<GmailCheckReport> {
  const report = emptyGmailReport()
  const cancelled = () => options.cancelled?.() === true
  const stop = () => { if (cancelled()) throw new ExternalMailError('cancelled', '已取消测试。') }
  const stage = (value: GmailCheckStage) => { report.stage = value; options.onStage?.(value); stop() }
  let temporary: ProviderSession | undefined
  try {
    stage('validation')
    const address = normalizeAddress(addressInput)
    // Keep validation identical to the production add form; never log input.
    const password = normalizeExternalImapPassword('gmail', passwordInput)
    const account = validateAccount({ id: newAccountId(), provider: 'gmail', address, name: 'Gmail', readOnly: true, createdAt: Date.now() })
    const assertNew = () => {
      if (ports.store.list().some(item => item.provider === 'gmail' && item.address === address)) throw new ExternalMailError('validation', '此Gmail账户已存在；测试不会覆盖现有凭据或权限。')
    }
    assertNew()
    temporary = { account, secret: { password }, saveSecret: () => { throw new ExternalMailError('auth', '本次连接不支持刷新凭据。') } }
    stage('authentication'); report.imapConnectionsAttempted++
    const verified = await ports.adapter.verify(temporary)
    stop()
    if (normalizeAddress(verified.address) !== address) throw new ExternalMailError('protocol', '认证账户无法核对。')
    report.authenticationPassed = true
    stage('save'); assertNew(); stop()
    const saved = ports.store.save(account, temporary.secret)
    report.savedReadOnly = true
    if (!saved.readOnly || saved.provider !== 'gmail' || saved.address !== address) throw new ExternalMailError('storage', '保存的只读账户无法核对。')
    temporary.secret = {}
    const session = ports.store.session(saved.id)
    try {
      ports.store.assertCurrent(session)
      if (!session.account.readOnly || session.account.provider !== 'gmail' || session.account.address !== address) throw new ExternalMailError('auth', '已保存账户配置变化。')
      stage('folders'); report.imapConnectionsAttempted++
      const folders = await ports.adapter.folders(session)
      stop(); ports.store.assertCurrent(session)
      if (!Array.isArray(folders) || folders.length > 200) throw new ExternalMailError('protocol', '文件夹列表无法核对。')
      report.folderCount = folders.length; report.foldersPassed = true
      const inbox = folders.find(folder => folder.name.toUpperCase() === 'INBOX')
      if (!inbox) throw new ExternalMailError('protocol', '收件箱标识无法核对。')
      stage('headers'); ports.store.assertCurrent(session); report.imapConnectionsAttempted++
      const page = await ports.adapter.list(session, { folderId: inbox.id })
      stop(); ports.store.assertCurrent(session)
      if (!page || !Array.isArray(page.items) || page.items.length > 20 || page.items.some(mail => mail.folderId !== inbox.id || typeof mail.id !== 'string' || !mail.id || mail.bodyText !== undefined || mail.bodyHtml !== undefined || mail.attachments !== undefined)) throw new ExternalMailError('protocol', '邮件头结果不符合只读测试范围。')
      report.messageHeaderCount = page.items.length; report.hasMoreHeaders = Boolean(page.nextCursor); report.headersPassed = true
      stage('finished'); report.outcome = 'passed'
    } finally { session.secret = {} }
  } catch (error) {
    const codes: ExternalErrorCode[] = ['validation', 'auth', 'network', 'protocol', 'too-large', 'permission', 'cancelled', 'storage', 'unknown']
    report.errorCode = error instanceof ExternalMailError && codes.includes(error.code) ? error.code : 'unknown'
    report.outcome = report.errorCode === 'cancelled' ? 'cancelled' : report.authenticationPassed ? 'partial' : 'failed'
  } finally { if (temporary) temporary.secret = {} }
  return report
}
