// Pure configuration builder. Never reads Keychain, files, Storage or the network.
// This is a sensitive IN-MEMORY payload: never log/return it to Agent/chat.
import type { ExternalAccount, ExternalSecret } from './external-types'

export type BackgroundAccount = {
  id: string; provider: ExternalAccount['provider']; address: string; generation: string
  imap?: { host: string; port: number }; password?: string
  clientId?: string; accessToken?: string; refreshToken?: string; expiresAt?: number
}
export type MailBackgroundConfiguration = {
  version: 1; enabled: true; intervalSeconds: 120
  push: { key: string; deviceIds: string[] }
  seek?: { apiKey: string }; accounts: BackgroundAccount[]
}
export type BackgroundExportEntry = { account: ExternalAccount; secret: ExternalSecret; generation: string }
export class MailBackgroundInputError extends Error {
  constructor(message: string) { super(message); this.name = 'MailBackgroundInputError' }
}
function text(value: unknown, max: number, label: string): string {
  if (typeof value !== 'string' || !value || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw new MailBackgroundInputError(label)
  return value
}
export function parseBackgroundDeviceIds(value: string): string[] {
  if (typeof value !== 'string' || value.length > 8192) throw new MailBackgroundInputError('设备 ID 无效。')
  const ids = value.trim() ? value.trim().split(/[\s,，]+/).filter(Boolean) : []
  if (value.trim() && !ids.length || ids.length > 64 || ids.some(id => !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id))) throw new MailBackgroundInputError('设备 ID 应为 UUID，可用逗号分隔。')
  return [...new Set(ids.map(id => id.toLowerCase()))]
}
export function buildMailBackgroundConfiguration(input: { pushKey: string; deviceIds: string[]; seekApiKey: string | null; entries: BackgroundExportEntry[] }): MailBackgroundConfiguration {
  const key = text(input.pushKey.trim(), 4096, '请在本机安全输入 send-only 订阅 Key。')
  if (key.length < 16 || !/^[\x21-\x7e]+$/.test(key)) throw new MailBackgroundInputError('订阅 Key 必须是完整的可打印 ASCII send-only Key。')
  const deviceIds = parseBackgroundDeviceIds(input.deviceIds.join(','))
  if (!Array.isArray(input.entries) || input.entries.length > 30) throw new MailBackgroundInputError('已连接账户配置无效，未上传任何凭据。')
  const ids = new Set<string>()
  const accounts = input.entries.map(({ account, secret, generation }): BackgroundAccount => {
    const id = text(account.id, 256, '账户身份无效，请重新连接后再配置。')
    if (ids.has(id)) throw new MailBackgroundInputError('账户身份重复，未上传任何凭据。')
    ids.add(id)
    const address = text(account.address, 320, '账户地址无效。')
    if (!/^[^\s@]+@[^\s@]+$/.test(address) || !/^[a-f0-9]{32}$/i.test(generation)) throw new MailBackgroundInputError('账户配置不完整，请重新连接后再配置。')
    const base = { id, provider: account.provider, address, generation }
    if (account.provider === 'microsoft') {
      const clientId = text(account.clientId, 64, '微软账户缺少 Client ID。')
      if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(clientId)) throw new MailBackgroundInputError('微软 Client ID 无效。')
      const accessToken = text(secret.accessToken, 32768, '微软账户未授权。')
      const refreshToken = text(secret.refreshToken, 32768, '微软账户缺少续期凭据，请重新授权。')
      if (secret.expiresAt !== undefined && (!Number.isSafeInteger(secret.expiresAt) || secret.expiresAt < 0)) throw new MailBackgroundInputError('微软凭据有效期无效。')
      return { ...base, clientId, accessToken, refreshToken, ...(secret.expiresAt !== undefined ? { expiresAt: secret.expiresAt } : {}) }
    }
    if (!['imap', 'qq', 'gmail'].includes(account.provider)) throw new MailBackgroundInputError('存在暂不支持的账户，未上传任何凭据。')
    const host = text(account.imap?.host, 253, 'IMAP 主机未配置。')
    if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(host) || host.includes('..')) throw new MailBackgroundInputError('IMAP 主机无效。')
    const port = account.imap?.port
    if (!Number.isInteger(port) || !port || port < 1 || port > 65535) throw new MailBackgroundInputError('IMAP 端口无效。')
    return { ...base, imap: { host, port }, password: text(secret.password, 32768, 'IMAP 凭据不完整。') }
  })
  const seek = input.seekApiKey === null ? undefined : { apiKey: text(input.seekApiKey, 32768, 'Seek Mail API Key 无效。') }
  if (!seek && !accounts.length) throw new MailBackgroundInputError('尚未连接任何邮箱，未上传配置。')
  // Explicit allowlist: no SMTP settings, names, cache, mail content, AI keys, or pending-send state.
  return { version: 1, enabled: true, intervalSeconds: 120, push: { key, deviceIds }, ...(seek ? { seek } : {}), accounts }
}
