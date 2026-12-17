import { ExternalAttachment, ExternalMailError, EXTERNAL_MAIL_LIMIT } from './external-types'
import { safeFilename } from './preferences'

export type AttachmentExportResult = 'saved' | 'cancelled' | 'inactive' | 'busy'
export interface AttachmentExportIO<T extends { size: number }> {
  createData(bytes: Uint8Array): T | null
  // Only the native Files panel saves data; no cache or automatic open is used.
  save(data: T, name: string): Promise<string[]>
}

// fromUint8Array may return null for empty input; genuine empty attachments
// still need a zero-byte Data object for the native export panel.
export function createAttachmentExportData(bytes: Uint8Array): Data | null {
  return bytes.byteLength === 0 ? Data.fromIntArray([]) : Data.fromUint8Array(bytes)
}

// One session belongs to one mounted detail screen. It retains no mail/bytes.
// Disposal cannot revoke an already open Files panel, but prevents a late read
// from presenting a new one after navigation and suppresses late UI results.
export class AttachmentExportSession<T extends { size: number }> {
  private disposed = false
  private running = false
  constructor(private io: AttachmentExportIO<T>) {}
  get active(): boolean { return !this.disposed }
  get busy(): boolean { return this.running }
  dispose(): void { this.disposed = true }
  async run(attachment: ExternalAttachment, read: () => Promise<Uint8Array>): Promise<AttachmentExportResult> {
    if (this.disposed) return 'inactive'
    if (this.running) return 'busy'
    this.running = true
    try {
      const size = attachment.size
      const name = safeFilename(attachment.filename)
      if (!Number.isSafeInteger(size) || size < 0) throw new ExternalMailError('protocol', '附件大小无效，请重新打开邮件。')
      if (size > EXTERNAL_MAIL_LIMIT) throw new ExternalMailError('too-large', '附件超过 8 MiB 的安全上限，请使用官方客户端下载。')
      const bytes = await read()
      if (this.disposed) return 'inactive'
      if (!(bytes instanceof Uint8Array) || bytes.byteLength !== size || bytes.byteLength > EXTERNAL_MAIL_LIMIT) throw new ExternalMailError('protocol', '附件内容或大小无法核对，已停止导出。')
      const data = this.io.createData(bytes)
      if (!data || data.size !== size) throw new ExternalMailError('protocol', '附件数据转换后大小不符，已停止导出。')
      if (this.disposed) return 'inactive'
      const paths = await this.io.save(data, name)
      if (this.disposed) return 'inactive'
      if (!Array.isArray(paths) || paths.some(path => typeof path !== 'string' || !path)) throw new ExternalMailError('protocol', '系统保存结果无法确认，请先检查“文件”App。')
      return paths.length ? 'saved' : 'cancelled'
    } finally { this.running = false }
  }
}
