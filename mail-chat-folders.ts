import type { Folder } from './api'
import type { ExternalFolder, ExternalProvider } from './external-types'

/** Exact, provider-declared or unambiguous names only. No prefix/substring matching. */
export const MAIL_CHAT_ARCHIVE_FOLDER_NAMES = ['archive', 'archives', '归档', '存档'] as const
export const MAIL_CHAT_TRASH_FOLDER_NAMES = ['trash', 'deleted items', 'deleted messages', 'bin', '回收箱', '回收站', '已删除邮件', '已删除'] as const
/** Gmail documents \\All as All Mail; it is a search scope, never a pure archive promise. */
export const GMAIL_ALL_MAIL_NAMES = ['[gmail]/all mail', 'all mail'] as const
/** Seek's documented list filter. There is no documented drafts enum, so none is invented. */
export const SEEK_LIST_FOLDERS = ['inbox', 'sent', 'trash', 'spam'] as const
export const SEEK_ARCHIVE_FOLDER_NAME = '归档'

function fail(message: string): never { throw new Error(message) }
function leaf(name: string): string {
  // IMAP hierarchy separators vary. Split only hierarchy separators, never
  // arbitrary text, so "my archive notes" can never become an archive match.
  return name.trim().split(/[\\/.]/).pop()?.trim() || ''
}
function validIdentity(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\r\n\x00]/.test(value)
}
function nameMatches(folder: ExternalFolder, names: readonly string[]): boolean {
  const full = folder.name.trim().toLowerCase()
  const base = leaf(folder.name).toLowerCase()
  return names.includes(full) || names.includes(base)
}
function one(candidates: ExternalFolder[], label: string): ExternalFolder | null {
  if (candidates.length > 1) fail(`存在多个${label}候选文件夹，无法安全选择。请先在服务商整理名称。`)
  return candidates[0] ? { ...candidates[0] } : null
}
/** Shared fail-closed directory validation. Never trust a duplicate identity. */
function validatedExternalDirectory(folders: ExternalFolder[]): ExternalFolder[] {
  if (!Array.isArray(folders)) fail('外部文件夹列表无效，无法安全选择。')
  const ids = new Set<string>()
  for (const folder of folders) {
    if (!folder || typeof folder !== 'object' || !validIdentity(folder.id, 8192) || !validIdentity(folder.name, 4096) || !folder.id.trim() || !folder.name.trim()) fail('外部文件夹身份无效，无法安全选择。')
    if (ids.has(folder.id)) fail('外部文件夹标识重复，无法安全选择。')
    ids.add(folder.id)
    if (folder.selectable !== undefined && typeof folder.selectable !== 'boolean') fail('外部文件夹可选状态无效，无法安全选择。')
    if (folder.searchUse !== undefined && !['archive', 'trash', 'all'].includes(folder.searchUse)) fail('外部文件夹用途无效，无法安全选择。')
    if (folder.specialUse !== undefined && folder.specialUse !== 'junk') fail('外部文件夹特殊用途无效，无法安全选择。')
  }
  return folders
}

/**
 * Pure read-only discovery for the mail-chat retrieval extension.
 * Never accepts a model-supplied folder id; it only examines a fresh directory.
 * Invalid or duplicate identities fail closed. Junk and non-selectable folders
 * are never candidates. Gmail's \\All may stand in for archive only for Gmail,
 * and the caller must disclose that it is not a pure archive.
 */
export function selectMailChatExternalFolder(folders: ExternalFolder[], kind: 'archive' | 'trash', provider: ExternalProvider): ExternalFolder | null {
  validatedExternalDirectory(folders)
  if (kind !== 'archive' && kind !== 'trash') fail('目标文件夹类型无效。')
  const usable = folders.filter(folder => folder.selectable !== false && folder.specialUse !== 'junk')

  // 1) A unique server-declared role always wins, regardless of display name.
  const declared = usable.filter(folder => folder.searchUse === kind)
  if (declared.length) return one(declared, kind === 'archive' ? '归档文件夹' : '回收箱')

  // 2) Gmail-only fallback: All Mail contains everything, not just archived mail.
  if (kind === 'archive' && provider === 'gmail') {
    const declaredAll = usable.filter(folder => folder.searchUse === 'all')
    if (declaredAll.length) return one(declaredAll, 'Gmail 全部邮件文件夹')
    const knownAll = usable.filter(folder => folder.searchUse === undefined && nameMatches(folder, GMAIL_ALL_MAIL_NAMES))
    if (knownAll.length) {
      const found = one(knownAll, 'Gmail 全部邮件文件夹')
      // The caller must be able to disclose that this is All Mail, not a pure
      // archive, so the returned clone carries the effective role explicitly.
      return found ? { ...found, searchUse: 'all' } : null
    }
  }

  // 3) Exact basename fallback only for folders with no declared role. A
  // declared trash/all/archive folder must never be reused under another name.
  const names = kind === 'archive' ? MAIL_CHAT_ARCHIVE_FOLDER_NAMES : MAIL_CHAT_TRASH_FOLDER_NAMES
  return one(usable.filter(folder => folder.searchUse === undefined && nameMatches(folder, names)), kind === 'archive' ? '归档文件夹' : '回收箱')
}

export type MailChatExternalFolderEntry = { folder: ExternalFolder; label: string; priority: number }
export type MailChatExternalFolderPlan = {
  entries: MailChatExternalFolderEntry[]
  /** One server-declared/known All Mail folder covers every label folder. */
  coversAllMail: boolean
  /** Locations intentionally skipped because All Mail already contains them. */
  coveredByAll: number
  /** Multiple All Mail roles exist; all folders are searched instead of guessing. */
  ambiguousAll: boolean
}

function externalPriority(folder: ExternalFolder, provider: ExternalProvider): number {
  if (folder.specialUse === 'junk') return 4
  if (folder.searchUse === 'all') return 1
  if (folder.searchUse === 'archive') return 2
  if (folder.searchUse === 'trash') return 3
  if (leaf(folder.name).toLowerCase() === 'inbox') return 0
  if (provider === 'gmail' && folder.searchUse === undefined && nameMatches(folder, GMAIL_ALL_MAIL_NAMES)) return 1
  if (folder.searchUse === undefined && nameMatches(folder, MAIL_CHAT_ARCHIVE_FOLDER_NAMES)) return 2
  if (folder.searchUse === undefined && nameMatches(folder, MAIL_CHAT_TRASH_FOLDER_NAMES)) return 3
  return 5
}
function displayName(name: string): string { return name.trim().slice(0, 160) }
function externalLabel(folder: ExternalFolder, priority: number): string {
  const name = displayName(folder.name)
  if (priority === 0) return leaf(folder.name).toLowerCase() === 'inbox' ? '收件箱' : `收件箱：${name}`
  if (priority === 1) return `全部邮件：${name}`
  if (priority === 2) return `归档：${name}`
  if (priority === 3) return `回收箱：${name}`
  if (priority === 4) return `垃圾邮件：${name}`
  return name
}

/**
 * Default all-mail scope for one provider directory. Every selectable folder is
 * included, including junk and custom/label folders. An All Mail role is only
 * a priority hint: it is never assumed to contain drafts, sent mail, custom
 * folders or every label, so nothing is skipped. Duplicate hits across All Mail
 * and a label are accepted and disclosed instead of risking an omission.
 */
export function planMailChatExternalFolders(folders: ExternalFolder[], provider: ExternalProvider): MailChatExternalFolderPlan {
  validatedExternalDirectory(folders)
  if (provider !== 'qq' && provider !== 'gmail' && provider !== 'microsoft' && provider !== 'imap') fail('外部邮箱服务类型无效。')
  const usable = folders.filter(folder => folder.selectable !== false)
  const declaredAll = usable.filter(folder => folder.searchUse === 'all')
  const knownAll = provider === 'gmail'
    ? usable.filter(folder => folder.searchUse === undefined && nameMatches(folder, GMAIL_ALL_MAIL_NAMES))
    : []
  const allCandidates = declaredAll.length ? declaredAll : knownAll
  const entries = usable
    .map(folder => ({ folder: { ...folder }, priority: externalPriority(folder, provider) }))
    .map(entry => ({ ...entry, label: externalLabel(entry.folder, entry.priority) }))
    .sort((a, b) => a.priority - b.priority || a.folder.name.localeCompare(b.folder.name))
  return {
    entries,
    coversAllMail: allCandidates.length === 1,
    // Nothing is skipped for coverage. Non-zero would mean an actual omission.
    coveredByAll: 0,
    ambiguousAll: allCandidates.length > 1,
  }
}

export type MailChatSeekFolderEntry = {
  /** Documented built-in list filter; mutually exclusive with folderId. */
  folder?: typeof SEEK_LIST_FOLDERS[number]
  /** Custom folder id from GET /folders. */
  folderId?: number
  label: string
  priority: number
}
export type MailChatSeekFolderPlan = { entries: MailChatSeekFolderEntry[]; customCount: number }

/**
 * Seek has documented inbox/sent/trash/spam filters plus custom folders. There
 * is no documented drafts filter, so it is not invented. Archive is the app's
 * custom "归档" folder, which is searched like any other custom folder.
 */
export function planMailChatSeekFolders(folders: Folder[]): MailChatSeekFolderPlan {
  if (!Array.isArray(folders)) fail('Seek 文件夹列表无效，无法安全检索。')
  const ids = new Set<number>()
  for (const folder of folders) {
    if (!folder || typeof folder !== 'object' || !Number.isSafeInteger(folder.id) || folder.id <= 0 || typeof folder.name !== 'string' || !folder.name.trim() || folder.name.length > 4096 || /[\r\n\x00]/.test(folder.name) || ids.has(folder.id)) fail('Seek 文件夹身份无效或重复，无法安全检索。')
    ids.add(folder.id)
  }
  const entries: MailChatSeekFolderEntry[] = [
    { folder: 'inbox', label: '收件箱', priority: 0 },
    { folder: 'sent', label: '已发送', priority: 2 },
    { folder: 'trash', label: '回收箱', priority: 3 },
    { folder: 'spam', label: '垃圾邮件', priority: 4 },
  ]
  for (const folder of folders) {
    const name = displayName(folder.name)
    const archive = folder.name.trim() === SEEK_ARCHIVE_FOLDER_NAME
    entries.push({ folderId: folder.id, label: archive ? `归档：${name}` : name, priority: archive ? 1 : 5 })
  }
  entries.sort((a, b) => a.priority - b.priority || a.label.localeCompare(b.label))
  return { entries, customCount: folders.length }
}
