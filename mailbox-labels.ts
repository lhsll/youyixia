// Local-only display names for Seek Mail mailboxes. These friendly labels are
// never sent to the server: the official OpenAPI does not define the
// Mailbox settings request body, so we never guess alias write semantics.
// Stored in the app Storage (a display preference, not a credential).
const MAILBOX_LABELS_KEY = 'seek-mail.mailbox-labels.v1'
export type MailboxLabelMap = Record<string, string>
export interface LabeledMailbox { id: number; address: string; alias?: string | null }

function cleanLabel(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.replace(/[\r\n\x00]/g, ' ').trim().slice(0, 100)
}

export function parseMailboxLabels(value: unknown): MailboxLabelMap {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const source = value as Record<string, unknown>
  const keys = Object.keys(source)
  if (keys.length > 200) return {}
  const out: MailboxLabelMap = {}
  for (const key of keys) {
    if (!/^\d+$/.test(key)) continue
    const label = cleanLabel(source[key])
    if (label) out[key] = label
  }
  return out
}

export function withMailboxLabel(map: MailboxLabelMap, id: number | string, label: string): MailboxLabelMap {
  const next: MailboxLabelMap = { ...map }
  const key = String(id)
  const clean = cleanLabel(label)
  if (clean) next[key] = clean
  else delete next[key]
  return next
}

export function mailboxNameFromLabels(map: MailboxLabelMap, box: { id: number; alias?: string | null }): string {
  const local = map[String(box.id)]
  return local || box.alias || ''
}

let cache: MailboxLabelMap | null = null

export function getMailboxLabels(): MailboxLabelMap {
  if (cache) return cache
  try { cache = parseMailboxLabels(Storage.get<unknown>(MAILBOX_LABELS_KEY)) }
  catch { cache = {} }
  return cache
}

export function saveMailboxLabels(map: MailboxLabelMap): void {
  const clean = parseMailboxLabels(map)
  const ok = Storage.set(MAILBOX_LABELS_KEY, clean)
  if (!ok) throw new Error('无法保存本机显示名，请稍后重试。')
  cache = clean
}

/** Local label if set, otherwise the server alias (may be empty string). */
export function getMailboxName(box: { id: number; alias?: string | null }): string {
  return mailboxNameFromLabels(getMailboxLabels(), box)
}

/** Friendly name for display: local label, then server alias, then address. */
export function mailboxDisplayName(box: LabeledMailbox): string {
  return getMailboxName(box) || box.address
}

export function setMailboxLabel(id: number, label: string): MailboxLabelMap {
  const next = withMailboxLabel(getMailboxLabels(), id, label)
  saveMailboxLabels(next)
  return next
}
