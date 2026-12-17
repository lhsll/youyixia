// Separate from NodeSeek's numeric IDs: provider IDs must stay opaque strings.
export type ExternalProvider = 'qq' | 'gmail' | 'microsoft' | 'imap'
export interface MailEndpoint { host: string; port: number }
export interface ExternalAccount {
  id: string
  provider: ExternalProvider
  address: string
  name: string
  imap?: MailEndpoint
  smtp?: MailEndpoint
  clientId?: string
  tenant?: string
  readOnly: boolean
  createdAt: number
}
export interface ExternalSecret {
  password?: string
  accessToken?: string
  refreshToken?: string
  expiresAt?: number
  scopes?: string[]
}
export interface ProviderSession {
  account: ExternalAccount
  secret: ExternalSecret
  /** Local credential generation, for in-process connection reuse only. */
  connectionEpoch?: string
  /** Re-check after waiting for an exclusive connection lease. No storage writes. */
  assertCurrent?: () => void
  // Must fail if the account was removed/replaced while refresh was in flight.
  saveSecret: (next: ExternalSecret) => void
}
export interface ExternalFolder {
  id: string
  name: string
  /** Only a server-declared RFC 6154 \\Junk maps here; Trash is never treated as Junk. */
  specialUse?: 'junk'
  /** RFC 6154 read-only role. Never infer from a guessed sheet or a model-supplied id. */
  searchUse?: 'archive' | 'trash' | 'all'
  /** False only for a server-declared \\Noselect/\\NonExistent folder. */
  selectable?: boolean
}
export interface ExternalAttachment {
  id: string
  filename: string
  contentType: string
  size: number
  // MIME bytes exist only in the open message. Persistent bodies strip them;
  // explicit attachment reads may store a separate encrypted, LRU-managed copy.
  content?: Uint8Array
  isInline?: boolean
  /** Content-ID from MIME; only related image parts may satisfy a cid: body reference. */
  contentId?: string
  related?: boolean
}
export interface ExternalMessage {
  /** Bound by ExternalMailService, not by provider adapters. Required for persistent caches. */
  accountId?: string
  id: string
  folderId: string
  fromAddress: string
  fromName?: string
  toAddress?: string
  subject: string
  receivedAt?: string
  snippet?: string
  bodyText?: string
  bodyHtml?: string
  isRead: boolean
  isFlagged: boolean
  hasAttachments: boolean
  attachments?: ExternalAttachment[]
}
export interface MessagePage { items: ExternalMessage[]; nextCursor?: string }
export interface HeaderSyncPage extends MessagePage { removedIds: string[]; checkpoint?: string; reset?: boolean }
export interface HeaderSyncOptions { folderId: string; checkpoint?: string; cursor?: string; knownIds?: string[]; loadKnownIds?: () => Promise<string[]>; isCancelled?: () => boolean }
// The inbox keeps only header metadata; never retain full bodies or MIME bytes
// in its parent list state after the detail screen is dismissed.
export function externalMessageSummary(mail: ExternalMessage): ExternalMessage {
  return { accountId: mail.accountId, id: mail.id, folderId: mail.folderId, fromAddress: mail.fromAddress, fromName: mail.fromName, toAddress: mail.toAddress, subject: mail.subject, receivedAt: mail.receivedAt, snippet: mail.snippet, isRead: mail.isRead, isFlagged: mail.isFlagged, hasAttachments: mail.hasAttachments }
}
export interface ListExternalOptions { folderId: string; query?: string; cursor?: string }
export interface ExternalDraft { to: string[]; cc: string[]; bcc: string[]; subject: string; body: string }
export interface AcceptedMessage { accepted: true; messageId?: string }
export interface ExternalAdapter {
  verify(session: ProviderSession): Promise<{ address: string; name?: string }>
  folders(session: ProviderSession): Promise<ExternalFolder[]>
  // Optional single-folder entry point for the unified inbox. Returning only the
  // provider's inbox avoids listing the whole directory; providers that cannot
  // resolve a real folder id leave this undefined so the service fails closed.
  inbox?(session: ProviderSession): Promise<ExternalFolder>
  /** Resolve provider-localized Junk through a well-known endpoint when available. */
  junk?(session: ProviderSession): Promise<ExternalFolder>
  /** Read-only discovery of one special folder. Implementations must return a
   *  real provider id bound to the requested role; they must not move mail. */
  specialFolder?(session: ProviderSession, target: 'archive' | 'trash'): Promise<ExternalFolder>
  /** Small text-only inspection. A null result is a safe skip, never full-MIME fallback. */
  getForJunk?(session: ProviderSession, folderId: string, id: string): Promise<ExternalMessage | null>
  sync?(session: ProviderSession, options: HeaderSyncOptions): Promise<HeaderSyncPage>
  list(session: ProviderSession, options: ListExternalOptions): Promise<MessagePage>
  get(session: ProviderSession, folderId: string, id: string): Promise<ExternalMessage>
  flags(session: ProviderSession, folderId: string, id: string, patch: { isRead?: boolean; isFlagged?: boolean }): Promise<void>
  send(session: ProviderSession, draft: ExternalDraft): Promise<AcceptedMessage>
  attachment?(session: ProviderSession, message: ExternalMessage, attachment: ExternalAttachment): Promise<Uint8Array>
  // Optional, explicit special-use move. Never emulate with global EXPUNGE.
  moveSpecial?(session: ProviderSession, folderId: string, id: string, target: 'archive' | 'trash', beforeWrite?: () => void): Promise<void>
}
export type ExternalErrorCode = 'validation' | 'auth' | 'network' | 'protocol' | 'too-large' | 'permission' | 'cancelled' | 'storage' | 'unknown'
export class ExternalMailError extends Error {
  /** transientRead is an explicit hint for a later foreground source read,
   *  never permission to replay a write or a fatal/ambiguous login outcome. */
  constructor(public code: ExternalErrorCode, message: string, public uncertain = false, public readonly transientRead = false) { super(message); this.name = 'ExternalMailError' }
}
export function externalErrorText(error: unknown): string {
  // Never display raw socket / OAuth / HTTP response errors (may contain secrets).
  return error instanceof ExternalMailError ? error.message : '操作未完成，请检查连接后重试。'
}
export const EXTERNAL_MAIL_LIMIT = 8 * 1024 * 1024
/** First visible batch. Kept small so the slowest provider cannot delay first paint. */
export const EXTERNAL_PAGE_SIZE = 30
/** Background/continuation batches. Adapters may use this for cursor-based backfill. */
export const EXTERNAL_BACKFILL_PAGE_SIZE = 150
