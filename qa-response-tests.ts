// Pure synthetic-response regressions. No fetch, Keychain or Storage calls.
import { Script } from 'scripting'
import { normalizeListResponse, normalizeMailResponse, SeekMailError } from './api'

function main() {
  const checks: string[] = []
  function check(ok: boolean, label: string) { if (!ok) throw new Error(label); checks.push(label) }
  function rejects(action: () => unknown, label: string) {
    try { action() } catch (error) { check(error instanceof SeekMailError && error.code === 'unknown', label); return }
    throw new Error(`Expected rejection: ${label}`)
  }
  const pagination = { total: 0, limit: 20, offset: 0 }
  const raw = { data: null, pagination }
  const empty = normalizeListResponse<{ id: number }>(raw, 'test')
  check(Array.isArray(empty.data) && empty.data.length === 0, 'normalize explicit null to empty array')
  check(empty !== (raw as unknown) && raw.data === null, 'do not mutate raw response envelope')
  check(empty.pagination === pagination, 'preserve validated pagination')
  check(empty.data.filter(x => x.id > 0).length === 0, 'normalized data supports UI filter and length')
  check(normalizeListResponse({ data: null }, 'folders').data.length === 0, 'unpaginated null collection')
  check(normalizeListResponse({ data: [] }, 'tags').data.length === 0, 'keep existing empty array')
  check(normalizeListResponse<{ id: number }>({ data: [{ id: 7 }] }, 'contacts').data[0].id === 7, 'keep object items')
  check(normalizeListResponse({ data: null, pagination: { total: 3, limit: 20, offset: 3 } }, 'mails').data.length === 0, 'empty terminal offset at total')
  check(normalizeListResponse({ data: null, pagination: { total: 3, limit: 20, offset: 4 } }, 'mails').data.length === 0, 'empty offset beyond total')
  rejects(() => normalizeListResponse({ data: null, pagination: { total: 3, limit: 20, offset: 0 } }, 'mails'), 'reject null data contradicting remaining total')
  rejects(() => normalizeListResponse(undefined, 'test'), 'reject missing envelope')
  rejects(() => normalizeListResponse({}, 'test'), 'reject missing data')
  rejects(() => normalizeListResponse({ data: undefined }, 'test'), 'reject undefined data')
  rejects(() => normalizeListResponse({ data: {} }, 'test'), 'reject singleton as list')
  rejects(() => normalizeListResponse({ data: [null] }, 'test'), 'reject null list item')
  rejects(() => normalizeListResponse({ data: [1] }, 'test'), 'reject scalar list item')
  rejects(() => normalizeListResponse({ data: [[]] }, 'test'), 'reject array list item')
  rejects(() => normalizeListResponse({ data: [], pagination: {} }, 'test'), 'reject missing pagination fields')
  rejects(() => normalizeListResponse({ data: [], pagination: null }, 'test'), 'reject null pagination')
  rejects(() => normalizeListResponse({ data: [], pagination: { total: '0', limit: 20, offset: 0 } }, 'test'), 'reject string pagination')
  check(normalizeListResponse({ data: [], pagination: { total: 0, limit: 0, offset: 0 } }, 'holds').data.length === 0, 'accept live empty release-hold zero-limit pagination')
  rejects(() => normalizeListResponse({ data: [{ id: 7 }], pagination: { total: 1, limit: 0, offset: 0 } }, 'test'), 'reject zero page limit with actual records')
  check(normalizeListResponse({ data: null, page: { hasMore: false, nextCursor: '' } }, 'unread').data.length === 0, 'normalize nullable unread list without altering cursor contract')
  rejects(() => normalizeListResponse({ data: [], pagination: { total: 0, limit: 20, offset: -1 } }, 'test'), 'reject negative pagination')
  rejects(() => normalizeListResponse({ data: [], pagination: { total: Infinity, limit: 20, offset: 0 } }, 'test'), 'reject infinite pagination')

  const mail = { id: 7, mailboxId: 3, fromAddress: 'sender@example.com', bodyText: 'Synthetic text', bodyHtml: '<p>Synthetic HTML</p>', isRead: false, folderId: null, tags: null }
  const nested = normalizeMailResponse({ data: { mail, tags: null } }, 7)
  check(nested.id === 7 && nested.mailboxId === 3, 'unwrap live nested mail detail')
  check(nested.bodyText === mail.bodyText && nested.bodyHtml === mail.bodyHtml, 'preserve text and HTML body')
  check(nested.isRead === false && nested.folderId === null, 'preserve unread and inbox state')
  check(Array.isArray(nested.tags) && nested.tags.length === 0, 'normalize explicit empty nested tags for read-back')
  check(!('mail' in nested), 'never leak detail wrapper into Mail model')
  check(mail.tags === null, 'do not mutate source mail')
  const flat = normalizeMailResponse({ data: { ...mail, tags: [{ id: 2, name: 'Example' }] } }, 7)
  check(flat.tags?.[0].id === 2 && flat.id === 7, 'support documented flat detail')
  const wrapperTags = normalizeMailResponse({ data: { mail: { ...mail, tags: [{ id: 2, name: 'Inner' }] }, tags: [{ id: 9, name: 'Outer' }] } }, 7)
  check(wrapperTags.tags?.[0].id === 9, 'prefer explicit wrapper tags')
  const fallbackTags = normalizeMailResponse({ data: { mail: { ...mail, tags: [{ id: 2, name: 'Inner' }] }, tags: null } }, 7)
  check(fallbackTags.tags?.[0].id === 2, 'do not discard populated inner tags behind outer null')
  const noTags = normalizeMailResponse({ data: { mail: { id: 7, mailboxId: 3, fromAddress: 'sender@example.com' } } }, 7)
  check(noTags.tags === undefined, 'do not fabricate absent tag evidence')
  rejects(() => normalizeMailResponse({ data: null }, 7), 'entity null remains an error')
  rejects(() => normalizeMailResponse({ data: { mail: null } }, 7), 'reject null nested mail')
  rejects(() => normalizeMailResponse({ data: { mail: {} } }, 7), 'reject missing nested identity')
  rejects(() => normalizeMailResponse({ data: { ...mail, id: 8 } }, 7), 'reject different message identity')
  rejects(() => normalizeMailResponse({ data: { ...mail, mailboxId: 0 } }, 7), 'reject invalid mailbox identity')
  rejects(() => normalizeMailResponse({ data: { ...mail, fromAddress: undefined } }, 7), 'reject missing sender field')
  rejects(() => normalizeMailResponse({ data: [] }, 7), 'reject array mail entity')
  rejects(() => normalizeMailResponse({ data: { mail, tags: {} } }, 7), 'reject malformed wrapper tags')
  Script.exit({ passed: checks.length, checks, networkRequests: 0, keychainAccesses: 0, storageAccesses: 0 })
}
try { main() } catch { Script.exit({ outcome: 'failed', reason: 'offline_response_regression' }) }
