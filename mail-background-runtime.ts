// Nothing executes on import. No mail credentials are read until deployN1Background()
// is called AFTER the settings page's explicit consent. No plaintext local export.
import { Script } from 'scripting'
import { createHash, randomBytes } from 'node:crypto'
import { KEY } from './api'
import { externalAccountStore } from './external-store'
import { buildMailBackgroundConfiguration, MailBackgroundInputError } from './mail-background-core'
import { requireN1BackgroundConfig } from './mail-background-config'
import type { BackgroundExportEntry } from './mail-background-core'

const BASE = '/opt/seek-mail-notifier'
const ADMIN = BASE + '/manage.py'
const INIT = '/etc/init.d/seek-mail-notifier'
function secretFingerprint(secret: { password?: string; accessToken?: string; refreshToken?: string; expiresAt?: number }): string {
  return createHash('sha256').update(JSON.stringify([secret.password || '', secret.accessToken || '', secret.refreshToken || '', secret.expiresAt || 0])).digest('hex')
}
function sessionSnapshot(sessions: Array<{ account: { id: string }; secret: { password?: string; accessToken?: string; refreshToken?: string; expiresAt?: number } }>): string {
  return sessions.map(session => JSON.stringify([session.account, secretFingerprint(session.secret)])).sort().join('|')
}
export type N1BackgroundStatus = { installed: boolean; running: boolean; detail: string }

async function connectN1(): Promise<SSHClient> {
  // Values live in mail-background-config.ts so no host or key path is committed.
  const config = requireN1BackgroundConfig()
  // Native host-key pinning; never accept an arbitrary replacement host key.
  const auth = SSHAuthenticationMethod.ed25519(config.username || 'root', await FileManager.readAsData(config.keyPath))
  if (!auth) throw new Error('N1 连接密钥不可用。')
  return SSHClient.connect({ host: config.host, port: config.port, authenticationMethod: auth, trustedHostKeys: [config.hostKey], reconnect: 'never' })
}
function active(guard: () => boolean) { if (!guard()) throw new Error('页面已关闭，本次配置已停止。') }
async function command(ssh: SSHClient, value: string, marker?: string): Promise<string> {
  // N1's SSH exec channel already uses its login shell for this fixed command.
  // inShell:true opens an interactive shell on this host and pollutes JSON with
  // its welcome banner; the real read-only if/then probe verifies this path.
  const output = await ssh.executeCommand(value, { inShell: false, includeStderr: false, maxResponseSize: 8192 })
  if (typeof output !== 'string' || marker && !output.trim().endsWith(marker)) throw new Error('N1 操作未能确认；请先查询状态，不要重复提交。')
  return output
}
async function upload(sftp: SFTPClient, path: string, value: string) {
  const data = Data.fromString(value)
  if (!data) throw new Error('配置编码未完成。')
  const file = await sftp.openFile(path, ['write', 'create', 'truncate'])
  try { await file.write(data) } finally { await file.close() }
}
function readSeekStrict(): string | null {
  const exists = Keychain.contains(KEY, { synchronizable: false })
  const raw: unknown = Keychain.get(KEY, { synchronizable: false })
  if (!exists && (raw === null || raw === undefined || raw === '')) return null
  if (!exists || typeof raw !== 'string' || !/^sk_live_[\x21-\x7e]+$/.test(raw)) throw new MailBackgroundInputError('Seek 凭据未能安全读取；未上传任何账户。')
  return raw
}
export async function deployN1Background(options: { pushKey: string; deviceIds: string[]; isCurrent: () => boolean }): Promise<N1BackgroundStatus> {
  let ssh: SSHClient | undefined, sftp: SFTPClient | undefined, stage = ''
  try {
    active(options.isCurrent)
    // Existing stores are read only here, not on page appearance or preview.
    const seekApiKey = readSeekStrict()
    const sessions = externalAccountStore.list().map(account => externalAccountStore.session(account.id))
    const initialSessionSnapshot = sessionSnapshot(sessions)
    const entries: BackgroundExportEntry[] = sessions.map(session => ({ account: session.account, secret: session.secret, generation: session.connectionEpoch || '' }))
    const config = buildMailBackgroundConfiguration({ pushKey: options.pushKey, deviceIds: options.deviceIds, seekApiKey, entries })
    const sources = await Promise.all(['seek_mail_notifier.py', 'manage.py', 'seek-mail-notifier.init'].map(name => FileManager.readAsString(Script.directory + '/server/' + name)))
    active(options.isCurrent)
    ssh = await connectN1()
    // Refuse to touch an unrelated directory with the same name; no service is restarted here.
    await command(ssh, "umask 077; test ! -L " + BASE + " && if [ -e " + BASE + " ]; then test -f " + BASE + "/.seek-mail-managed-v1 && test \"$(cat " + BASE + "/.seek-mail-managed-v1)\" = seek-mail-managed-v1; else mkdir " + BASE + " && printf seek-mail-managed-v1 > " + BASE + "/.seek-mail-managed-v1; fi && chmod 700 " + BASE + " && printf READY", 'READY')
    const token = randomBytes(16).toString('hex')
    stage = BASE + '/.stage-' + token
    await command(ssh, 'umask 077; mkdir ' + stage + ' && chmod 700 ' + stage + ' && printf READY', 'READY')
    sftp = await ssh.openSFTP()
    for (let index = 0; index < sources.length; index++) await upload(sftp, stage + '/' + ['seek_mail_notifier.py', 'manage.py', 'seek-mail-notifier.init'][index], sources[index])
    active(options.isCurrent)
    sessions.forEach(session => session.assertCurrent?.())
    if (readSeekStrict() !== seekApiKey || externalAccountStore.list().map(account => account.id).sort().join('|') !== sessions.map(session => session.account.id).sort().join('|')) throw new Error('账户已变化，未上传凭据。')
    await upload(sftp, stage + '/config.json', JSON.stringify(config))
    active(options.isCurrent)
    // Re-read both identities and secret fingerprints after the SFTP upload.
    // A credential rotation/removal during the upload must not be installed remotely.
    sessions.forEach(session => session.assertCurrent?.())
    const currentSessions = externalAccountStore.list().map(account => externalAccountStore.session(account.id))
    currentSessions.forEach(session => session.assertCurrent?.())
    if (readSeekStrict() !== seekApiKey || sessionSnapshot(currentSessions) !== initialSessionSnapshot) throw new Error('账户已变化，未安装凭据。')
    // Secret JSON never enters a command, argument, env var, clipboard or tool result.
    await command(ssh, 'umask 077; python3 ' + stage + '/manage.py install ' + token + ' && printf INSTALLED', 'INSTALLED')
    stage = ''
    return { installed: true, running: true, detail: 'N1 后台进程已启动并设为开机启动；首次检查只建立基线。尚未确认真实邮箱覆盖或手机送达，请查询状态并按需测试。' }
  } catch (error) {
    if (error instanceof MailBackgroundInputError) throw error
    // Never echo native SSH/SFTP errors: they may carry paths or sensitive bytes.
    throw new Error('N1 配置未能确认。可能已保存部分配置或私有暂存，自有后台服务也可能已暂停；请先查询状态，必要时停用并清除，勿连续重复提交。未改动其他容器。')
  } finally {
    try { await sftp?.close() } catch {}
    if (stage && ssh) { try { await command(ssh, 'rm -f ' + stage + '/config.json ' + stage + '/seek_mail_notifier.py ' + stage + '/manage.py ' + stage + '/seek-mail-notifier.init; rmdir ' + stage + ' 2>/dev/null; true') } catch {} }
    try { await ssh?.close() } catch {}
  }
}
export async function queryN1BackgroundStatus(): Promise<N1BackgroundStatus> {
  let ssh: SSHClient | undefined
  try {
    ssh = await connectN1()
    const raw = await command(ssh, 'if [ -f ' + ADMIN + ' ]; then python3 ' + ADMIN + ' status; else printf \'{"installed":false,"running":false}\'; fi')
    const result = JSON.parse(raw)
    if (typeof result.installed !== 'boolean' || typeof result.running !== 'boolean') throw new Error()
    // Do not expose a remote-provided string; render only allowlisted scalar stats.
    const checked = typeof result.lastCycleAt === 'number' && Number.isFinite(result.lastCycleAt) && result.lastCycleAt > 0 ? '最近检查：' + new Date(result.lastCycleAt * 1000).toLocaleString() + '。' : '尚无已完成的检查记录。'
    const sources = Number.isInteger(result.sources) && result.sources >= 0 && result.sources <= 64 ? `来源数：${result.sources}。` : ''
    const errors = Number.isInteger(result.errors) && result.errors >= 0 && result.errors <= 64 ? `本轮异常：${result.errors}。` : ''
    return { installed: result.installed, running: result.running, detail: result.installed ? (result.running ? 'N1 进程正在运行。' : 'N1 进程未在运行。') + checked + sources + errors + '进程运行不代表通知已送达。' : 'N1 尚未安装本轮后台服务。' }
  } catch { throw new Error('未能核实 N1 状态；不会据此重装、启用或重试推送。请在同一局域网下重试。') }
  finally { try { await ssh?.close() } catch {} }
}
export async function removeN1Background(): Promise<void> {
  let ssh: SSHClient | undefined, sftp: SFTPClient | undefined, helper = ''
  try {
    ssh = await connectN1()
    const probe = await command(ssh, 'if [ ! -e ' + BASE + ' ] && [ ! -e ' + INIT + ' ]; then printf ABSENT; elif [ ! -L ' + BASE + ' ] && [ -d ' + BASE + ' ] && [ ! -L ' + BASE + '/.seek-mail-managed-v1 ] && [ "$(cat ' + BASE + '/.seek-mail-managed-v1)" = seek-mail-managed-v1 ]; then printf MANAGED; fi')
    if (probe.trim() === 'ABSENT') return
    if (probe.trim() !== 'MANAGED') throw new Error()
    // A failed first install might leave a private stage but no installed admin.
    // Upload only the trusted source helper (no credentials) so cleanup still works.
    helper = BASE + '/.remove-' + randomBytes(16).toString('hex') + '.py'
    sftp = await ssh.openSFTP()
    await upload(sftp, helper, await FileManager.readAsString(Script.directory + '/server/manage.py'))
    await command(ssh, 'python3 ' + helper + ' remove && printf REMOVED', 'REMOVED')
    helper = ''
  } catch { throw new Error('未能确认已停用，请先查询 N1 状态；不要把本机开关关闭视为服务器已停止。') }
  finally {
    try { await sftp?.close() } catch {}
    if (helper && ssh) { try { await command(ssh, 'rm -f ' + helper) } catch {} }
    try { await ssh?.close() } catch {}
  }
}
