/** Image permission policy. Imports have no IO; test store accepts synthetic IO. */
export interface ImageTrustIO { read(key: string): string | null | undefined; write(key: string, value: string): boolean; hash(value: string): string }
const PREFIX = 'seek-mail.image-trust.v1.'
const MAX_SENDERS = 128
/** Preserve local-part case; trust an exact mailbox, never a domain or display name. */
export function imageSender(value: string): string {
  const address = typeof value === 'string' ? value.trim() : ''
  if (address.length > 320 || !/^[a-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,63}$/i.test(address)) return ''
  const at = address.lastIndexOf('@')
  return address.slice(0, at) + '@' + address.slice(at + 1).toLowerCase()
}
export class SenderImageTrust {
  constructor(private io: ImageTrustIO) {}
  private key(scope: string) { return scope && scope.length <= 32768 ? PREFIX + this.io.hash('image-account:' + scope) : '' }
  private sender(value: string) { const sender = imageSender(value); return sender ? this.io.hash('image-sender:' + sender) : '' }
  private read(key: string): string[] {
    const raw = this.io.read(key)
    if (raw == null) return []
    if (typeof raw !== 'string' || (raw?.length ?? 0) > 16384) throw new Error('图片许可记录异常；未自动加载远程图片。')
    let parsed: unknown
    try { parsed = JSON.parse(raw) } catch { throw new Error('图片许可记录无法读取；未自动加载远程图片。') }
    if (!Array.isArray(parsed) || parsed.length > MAX_SENDERS || !parsed.every(x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x))) throw new Error('图片许可记录无效；未自动加载远程图片。')
    return [...new Set(parsed)]
  }
  allows(scope: string, address: string): boolean {
    try { const key = this.key(scope), sender = this.sender(address); return !!key && !!sender && this.read(key).includes(sender) } catch { return false }
  }
  set(scope: string, address: string, allowed: boolean): void {
    const key = this.key(scope), sender = this.sender(address)
    if (!key || !sender) throw new Error('无法确认账户与发件人地址，未保存图片许可。')
    const previous = this.read(key)
    const next = previous.filter(item => item !== sender)
    if (allowed) { if (next.length >= MAX_SENDERS) throw new Error('图片许可已达 128 个发件人上限，请先清除不需要的许可。'); next.push(sender) }
    const raw = JSON.stringify(next)
    if (!this.io.write(key, raw) || this.io.read(key) !== raw) throw new Error('图片许可未能确认保存；请重试。')
  }
}
function digest(value: string): string { const data = Data.fromRawString(value); if (!data) throw new Error('图片许可编码失败。'); return Crypto.sha256(data).toHexString() }
export const senderImageTrust = new SenderImageTrust({
  hash: digest,
  read: key => {
    const raw = Keychain.get(key, { synchronizable: false })
    if (raw == null && Keychain.contains(key, { synchronizable: false }) !== false) throw new Error('图片许可暂不可用。')
    return raw ?? null
  },
  write: (key, value) => Keychain.set(key, value, { synchronizable: false, accessibility: 'first_unlock_this_device' }),
})
/** Only permission hashes, no message or sender plaintext, live in these dedicated keys. */
export function clearSenderImageTrust(): void {
  for (const key of Keychain.keys({ synchronizable: false }).filter(key => key.startsWith(PREFIX))) {
    if (!Keychain.remove(key, { synchronizable: false }) || Keychain.contains(key, { synchronizable: false }) !== false) throw new Error('部分发件人图片许可未能清除，请重试。')
  }
}
export function remoteImagePermission(input: { preview: boolean; network: 'checking' | 'normal' | 'limited' | 'unknown'; global: boolean; trusted: boolean; override?: boolean }): boolean {
  if (input.preview) return false
  if (typeof input.override === 'boolean') return input.override
  return input.network === 'normal' && (input.global || input.trusted)
}
export const IMAGE_PRIVACY_WARNING = '图片服务器可能获知你的网络地址和阅读时间。发件人地址可能被伪造；许可不代表身份验证。不会向图片服务器附带邮箱密钥。'
