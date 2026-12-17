import { ExternalMailError } from './external-types'
export interface HeaderSyncOptions {
  folderId: string
  checkpoint?: string
  cursor?: string
  knownIds?: string[]
  /** Load the lightweight local ID index only when a full reconciliation needs it. */
  loadKnownIds?: () => Promise<string[]>
  isCancelled?: () => boolean
}
export interface ImapSyncCheckpoint { v: 1; f: string; validity: string; modseq?: string; high: number }
/** Legacy continuation: an explicit, already-queued UID list. Still accepted. */
export interface ImapSyncCursor extends ImapSyncCheckpoint { pending: number[] }
/** Bounded sequence-window continuation. Sequence numbers shift only on EXPUNGE,
 *  so every page re-anchors on an already-delivered UID before going older. */
export interface ImapWindowCursor extends ImapSyncCheckpoint {
  /** Highest sequence still to scan; 0 means the pass is complete. */
  nextSequence: number
  /** UIDs >= this value were already delivered by this snapshot. */
  beforeUid: number
  /** Up to four smallest delivered UIDs, used to re-anchor after EXPUNGE. */
  anchorUids: number[]
  /** EXISTS when this window snapshot started; informational and bounded. */
  total: number
}
export type ImapCursor = ImapSyncCursor | ImapWindowCursor
export function isWindowCursor(cursor: ImapCursor): cursor is ImapWindowCursor {
  return typeof (cursor as ImapWindowCursor).nextSequence === 'number'
}
export function checkSyncCancelled(check?: () => boolean) { if (check?.()) throw new ExternalMailError('cancelled', '本次同步已停止。') }
export function parseImapCheckpoint(raw: string | undefined, folder: string): ImapSyncCheckpoint | undefined {
  if (!raw) return undefined
  try {
    const p = JSON.parse(raw)
    if (p.v !== 1 || p.f !== folder || !/^[1-9]\d{0,19}$/.test(p.validity) || !Number.isSafeInteger(p.high) || p.high < 0 || p.high > 4294967295 || (p.modseq !== undefined && !/^[1-9]\d{0,19}$/.test(p.modseq))) throw new Error()
    return { v: 1, f: folder, validity: p.validity, high: p.high, ...(p.modseq ? { modseq: p.modseq } : {}) }
  } catch { throw new ExternalMailError('protocol', '增量同步记录无效，请清除此账户的本地缓存后重试。') }
}
/** Accept both the legacy pending-UID cursor and the bounded window cursor. */
export function parseImapCursor(raw: string, folder: string): ImapCursor {
  if (raw.length > 700000) throw new ExternalMailError('too-large', '同步游标超过安全范围。')
  const cp = parseImapCheckpoint(raw, folder)!
  let input: any; try { input = JSON.parse(raw) } catch { throw new ExternalMailError('protocol', '同步游标无效。') }
  const window = input.nextSequence !== undefined || input.beforeUid !== undefined || input.anchorUids !== undefined || input.total !== undefined
  if (window) {
    // A snapshot is either a queued UID list or a bounded sequence window,
    // never a half-migrated mixture.
    if (input.pending !== undefined) throw new ExternalMailError('protocol', '同步 UID 范围无效。')
    if (!Number.isSafeInteger(input.nextSequence) || input.nextSequence < 0 || input.nextSequence > 4294967295) throw new ExternalMailError('protocol', '同步窗口位置无效。')
    if (!Number.isSafeInteger(input.beforeUid) || input.beforeUid < 1 || input.beforeUid > 4294967296) throw new ExternalMailError('protocol', '同步窗口边界无效。')
    if (!Array.isArray(input.anchorUids) || input.anchorUids.length > 4 || input.anchorUids.some((uid: unknown) => !Number.isSafeInteger(uid) || Number(uid) < 1 || Number(uid) > 4294967295)) throw new ExternalMailError('protocol', '同步窗口锚点无效。')
    const anchors: number[] = input.anchorUids
    // Anchors are the smallest delivered UIDs and are strictly ascending.
    if (anchors.some((uid, index) => index > 0 && uid <= anchors[index - 1])) throw new ExternalMailError('protocol', '同步窗口锚点无效。')
    if (anchors.some(uid => uid < input.beforeUid)) throw new ExternalMailError('protocol', '同步窗口锚点无效。')
    if (input.beforeUid === 4294967296 && anchors.length) throw new ExternalMailError('protocol', '同步窗口锚点无效。')
    if (!Number.isSafeInteger(input.total) || input.total < 0 || input.total > 4294967295) throw new ExternalMailError('protocol', '同步窗口计数无效。')
    return { ...cp, nextSequence: input.nextSequence, beforeUid: input.beforeUid, anchorUids: anchors, total: input.total }
  }
  if (!Array.isArray(input.pending) || input.pending.length > 50000 || input.pending.some((x: unknown) => !Number.isSafeInteger(x) || Number(x) < 1 || Number(x) > 4294967295) || new Set(input.pending).size !== input.pending.length) throw new ExternalMailError('protocol', '同步 UID 范围无效。')
  return { ...cp, pending: input.pending }
}
/** Legacy name retained for callers/tests that only understand queued UIDs. */
export function parseImapSyncCursor(raw: string, folder: string): ImapSyncCursor {
  const cursor = parseImapCursor(raw, folder)
  if (isWindowCursor(cursor)) throw new ExternalMailError('protocol', '同步游标无效。')
  return cursor
}
export function imapSinceDate(now = Date.now(), days = 30): string {
  const d = new Date(now - days * 86400000)
  return `${d.getUTCDate()}-${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][d.getUTCMonth()]}-${d.getUTCFullYear()}`
}
