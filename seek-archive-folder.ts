import { SeekMailError } from './api'
import type { Folder } from './api'

export const SEEK_ARCHIVE_FOLDER_NAME = '归档'
export class SeekArchiveFolderError extends Error {
  constructor(message: string, public uncertain = false) { super(message); this.name = 'SeekArchiveFolderError' }
}
export type SeekArchiveFolderPorts = {
  listSeekFolders: () => Promise<Folder[]>
  createSeekFolder: (name: string) => Promise<Folder>
}
/** Fail closed on malformed or ambiguous directories. Never infer from icon/order. */
export function selectSeekArchiveFolder(folders: Folder[]): Folder | null {
  if (!Array.isArray(folders)) throw new SeekArchiveFolderError('文件夹列表无效，未归档邮件。')
  const ids = new Set<number>()
  for (const folder of folders) {
    if (!folder || !Number.isSafeInteger(folder.id) || folder.id <= 0 || typeof folder.name !== 'string' || !folder.name.trim() || ids.has(folder.id)) throw new SeekArchiveFolderError('文件夹身份无效或重复，请在网页核对后重试。')
    ids.add(folder.id)
  }
  const matches = folders.filter(folder => folder.name.trim() === SEEK_ARCHIVE_FOLDER_NAME)
  if (matches.length > 1) throw new SeekArchiveFolderError('存在多个同名“归档”文件夹，无法安全选择。请先在网页整理名称。')
  return matches[0] || null
}
function unknownCreate(error: unknown) {
  if (error instanceof SeekMailError) return ['network', 'timeout', 'server', 'unknown', 'redirect'].includes(error.code)
  return true
}
/** One instance per credential-scoped gate, shared by all its Seek mailboxes.
 * No durable queue or remembered folder ID. Every attempt reads current folders.
 * An ambiguous create may be reconciled by a unique read, never silently replayed.
 */
export class SeekArchiveFolderResolver {
  private resolving = false
  private uncertainCreation = false
  acknowledge() {
    if (this.resolving) return false
    this.uncertainCreation = false; return true
  }
  async resolve(ports: SeekArchiveFolderPorts, confirmCreate: (() => Promise<boolean>) | undefined, assertCurrent: () => void, beforeCreate?: () => Promise<void>): Promise<Folder | null> {
    if (this.resolving) throw new SeekArchiveFolderError('正在准备归档文件夹，请稍后再试。')
    this.resolving = true
    try {
      assertCurrent()
      let folder = selectSeekArchiveFolder(await ports.listSeekFolders())
      assertCurrent()
      if (folder) { this.uncertainCreation = false; return folder }
      if (this.uncertainCreation) throw new SeekArchiveFolderError('上次创建“归档”文件夹的结果待核对，不会再次创建。请先在网页检查，或从原邮件详情核对并解锁。')
      if (!confirmCreate || !await confirmCreate()) return null
      assertCurrent()
      // Another client may have created it while the confirmation was visible.
      folder = selectSeekArchiveFolder(await ports.listSeekFolders())
      assertCurrent()
      if (folder) return folder
      // The source may have moved/deleted while the confirmation was open.
      // Revalidate it before even the folder-creation write, not only before MOVE.
      await beforeCreate?.()
      assertCurrent()
      let created: Folder
      try { created = await ports.createSeekFolder(SEEK_ARCHIVE_FOLDER_NAME) }
      catch (error) {
        if (unknownCreate(error)) { this.uncertainCreation = true; throw new SeekArchiveFolderError('“归档”文件夹创建结果待核对；尚未移动这封邮件。请先检查网页，不要重复创建。', true) }
        throw error
      }
      // A successful create still needs a canonical ID and a unique fresh listing.
      try {
        assertCurrent()
        if (!created || !Number.isSafeInteger(created.id) || created.id <= 0 || created.name?.trim() !== SEEK_ARCHIVE_FOLDER_NAME) throw new Error('invalid created folder')
        const verified = selectSeekArchiveFolder(await ports.listSeekFolders())
        assertCurrent()
        if (!verified || verified.id !== created.id) throw new Error('unverified created folder')
        return verified
      } catch {
        this.uncertainCreation = true
        throw new SeekArchiveFolderError('已提交创建“归档”文件夹，但无法核对唯一目标；尚未移动邮件。请在网页核对后再解锁。', true)
      }
    } finally { this.resolving = false }
  }
}
