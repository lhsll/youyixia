// Opt-in live integration checks. Run ONLY through this project's index with
// --queryparameters '{"qaLiveReadOnly":true}' so the normal Keychain scope is kept.
// Real native fetch + the production request() implementation. GET only, no retries.
// No raw headers, IDs, addresses, subjects, bodies, codes or filenames are returned.
import { fetch, Script } from 'scripting'
import type { RequestInit } from 'scripting'
import { API_BASE, getKey, request, SeekMailError, normalizeListResponse, normalizeMailResponse } from './api'

type Obj = Record<string, unknown>
type Metrics = Record<string, number | boolean>
type Row = { test: string; route: string; outcome: 'passed' | 'failed' | 'forbidden' | 'skipped'; status?: number; elapsedMs?: number; metrics?: Metrics; reason?: string; schema?: Record<string, string | number> }
const object = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const id = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
// Only fixed schema field names and type names are emitted; never dynamic keys or values.
function schemaOnly(value: unknown): Record<string, string | number> {
  const kind = (v: unknown) => v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v
  const result: Record<string, string | number> = { root: kind(value) }
  if (!object(value)) return result
  result.data = kind(value.data); result.pagination = kind(value.pagination)
  if (object(value.pagination)) {
    for (const field of ['total', 'limit', 'offset', 'page', 'pageSize', 'hasMore', 'nextCursor']) result[`pagination.${field}`] = kind(value.pagination[field])
    for (const field of ['total', 'limit', 'offset']) if (typeof value.pagination[field] === 'number') result[`pagination.${field}Numeric`] = value.pagination[field] as number
  }
  const d = value.data
  if (Array.isArray(d)) { result.itemCount = d.length; result.nonObjectItems = d.filter(v => !object(v)).length }
  const sample = Array.isArray(d) ? d.find(object) : d
  const fields = ['id', 'mailboxId', 'mailbox_id', 'mail', 'mails', 'body', 'folders', 'filters', 'items', 'rows', 'data', 'address', 'bodyText', 'bodyHtml', 'body_text', 'body_html', 'text', 'html', 'content', 'isRead', 'conditions', 'actions', 'attachments', 'tags']
  if (object(sample)) {
    for (const field of fields) result[`dataSample.${field}`] = kind(sample[field])
    for (const nested of ['mail', 'body', 'content']) if (object(sample[nested])) {
      const child = sample[nested] as Obj
      for (const field of fields) result[`dataSample.${nested}.${field}`] = kind(child[field])
    }
  }
  return result
}
function requireShape(ok: boolean): void { if (!ok) throw new Error('shape_check_failed') }
function data(value: unknown): unknown { requireShape(object(value) && 'data' in value); return (value as Obj).data }
function array(value: unknown): Obj[] { return normalizeListResponse<Obj>(value, 'live-list').data }
function entity(value: unknown): Obj { const item = data(value); requireShape(object(item)); return item as Obj }
function mailList(value: unknown): Obj[] {
  const items = array(value)
  requireShape(items.every(item => id(item.id) && id(item.mailboxId)))
  if (object(value) && value.pagination !== undefined) {
    const p = value.pagination
    requireShape(object(p) && typeof p.total === 'number' && typeof p.limit === 'number' && typeof p.offset === 'number')
  }
  return items
}

export async function runLiveReadOnlyChecks() {
  const startedAt = new Date().toISOString()
  if (Script.name !== 'Seek Mail') return { startedAt, outcome: 'blocked', reason: 'requires_Seek_Mail_project_scope', networkRequests: 0 }
  const key = getKey()
  if (!key) return { startedAt, outcome: 'blocked', reason: 'no_saved_key_in_current_project', networkRequests: 0 }
  const rows: Row[] = []
  let networkRequests = 0
  let stopReason = ''
  const schemaFocus = Script.queryParameters.qaLiveSchema === true
  const focusedTests = Script.queryParameters.qaLiveFocus === 'holds' ? ['release_holds'] : schemaFocus ? ['inbox', 'mail_detail', 'folders', 'filters'] : undefined
  async function read(test: string, path: string, route: string, inspect: (value: unknown) => Metrics): Promise<unknown | undefined> {
    if (focusedTests && !focusedTests.includes(test)) return
    if (stopReason) { rows.push({ test, route, outcome: 'skipped', reason: stopReason }); return }
    if (networkRequests >= 24) { rows.push({ test, route, outcome: 'skipped', reason: 'request_budget' }); return }
    const start = Date.now()
    let status: number | undefined
    let responseValue: unknown
    let used = false
    const observe: typeof fetch = (async (url: string, options?: RequestInit) => {
      if (used || url !== `${API_BASE}${path}` || options?.method !== 'GET' || options.body !== undefined) throw new Error('readonly_guard')
      used = true
      networkRequests++
      const response = await fetch(url, options)
      status = response.status
      return response
    }) as typeof fetch
    try {
      const value = await request<unknown>(path, 'GET', undefined, key, observe)
      responseValue = value
      const metrics = inspect(value)
      rows.push({ test, route, outcome: 'passed', status, elapsedMs: Date.now() - start, metrics })
      return value
    } catch (error) {
      const known = error instanceof SeekMailError
      const code = known ? error.code : 'shape_or_guard_check'
      const safeStatus = known ? error.status ?? status : status
      rows.push({ test, route, outcome: code === 'forbidden' ? 'forbidden' : 'failed', status: safeStatus, elapsedMs: Date.now() - start, reason: code, ...(!known || (safeStatus === 200 && code === 'unknown') ? { schema: schemaOnly(responseValue) } : {}) })
      if (known && (['auth', 'network', 'timeout', 'redirect', 'server'].includes(code) || safeStatus === 429 || safeStatus === 468)) stopReason = 'stopped_after_auth_network_or_gateway_error'
      return undefined
    }
  }
  function skip(test: string, route: string, reason: string) { if (!focusedTests || focusedTests.includes(test)) rows.push({ test, route, outcome: 'skipped', reason }) }

  const boxesValue = await read('mailboxes', '/mailboxes', '/mailboxes', value => {
    const boxes = array(value)
    requireShape(boxes.every(box => id(box.id) && typeof box.address === 'string'))
    return { count: boxes.length }
  })
  const boxes = boxesValue === undefined ? [] : array(boxesValue)
  const firstBox = boxes.find(box => id(box.id))
  if (firstBox) {
    await read('mailbox_detail', `/mailboxes/${firstBox.id}`, '/mailboxes/{id}', value => {
      const box = entity(value); requireShape(box.id === firstBox.id && typeof box.address === 'string')
      return { identityMatches: true }
    })
  } else skip('mailbox_detail', '/mailboxes/{id}', 'no_available_mailbox')

  const inboxValue = await read('inbox', '/mails?folder=inbox&limit=20&offset=0', '/mails (inbox)', value => {
    const items = mailList(value); return { count: items.length, paginationPresent: object(value) && object(value.pagination) }
  })
  const inbox = inboxValue === undefined ? [] : mailList(inboxValue)
  if (firstBox) {
    await read('mailbox_filter', `/mails?mailbox_id=${firstBox.id}&folder=inbox&limit=20&offset=0`, '/mails?mailbox_id={id}', value => {
      const items = mailList(value); requireShape(items.every(item => item.mailboxId === firstBox.id))
      return { count: items.length, allMatchRequestedMailbox: true }
    })
  } else skip('mailbox_filter', '/mails?mailbox_id={id}', 'no_available_mailbox')
  if (inbox.length > 1) {
    await read('offset_pagination', '/mails?folder=inbox&limit=20&offset=1', '/mails?offset=1', value => {
      const items = mailList(value); const p = object(value) && object(value.pagination) ? value.pagination : undefined
      requireShape(p?.offset === 1)
      return { count: items.length, reportedOffsetCorrect: true, firstItemMatchesInitialSecond: items[0]?.id === inbox[1]?.id }
    })
  } else skip('offset_pagination', '/mails?offset=1', 'requires_two_messages')
  const nonce = `seekmail_readonly_qa_${Date.now()}`
  await read('search', `/mails?folder=inbox&limit=20&offset=0&search=${nonce}`, '/mails?search={synthetic_nonce}', value => ({ count: mailList(value).length }))
  for (const folder of ['spam', 'trash']) {
    await read(`system_folder_${folder}`, `/mails?folder=${folder}&limit=20&offset=0`, `/mails?folder=${folder}`, value => ({ count: mailList(value).length }))
  }

  const firstMail = inbox.find(item => id(item.id))
  if (firstMail) {
    await read('mail_detail', `/mails/${firstMail.id}`, '/mails/{id}', value => {
      const mail = normalizeMailResponse(value, firstMail.id as number)
      requireShape(mail.id === firstMail.id && mail.mailboxId === firstMail.mailboxId)
      requireShape(mail.bodyText == null || typeof mail.bodyText === 'string')
      requireShape(mail.bodyHtml == null || typeof mail.bodyHtml === 'string')
      const comparable = typeof firstMail.isRead === 'boolean' && typeof mail.isRead === 'boolean'
      return { identityMatches: true, nestedMailNormalized: object(value) && object(value.data) && object(value.data.mail), textAvailable: typeof mail.bodyText === 'string', htmlAvailable: typeof mail.bodyHtml === 'string', tagsArrayAvailable: Array.isArray(mail.tags), readStateComparable: comparable, readStateUnchangedAtResponse: comparable && mail.isRead === firstMail.isRead }
    })
    await read('attachment_metadata', `/mails/${firstMail.id}/attachments`, '/mails/{id}/attachments', value => {
      const items = array(value)
      requireShape(items.every(a => typeof a.index === 'number' && Number.isSafeInteger(a.index) && a.index >= 0 && typeof a.filename === 'string' && typeof a.size === 'number' && a.size >= 0))
      return { count: items.length }
    })
  } else {
    skip('mail_detail', '/mails/{id}', 'no_available_message')
    skip('attachment_metadata', '/mails/{id}/attachments', 'no_available_message')
  }
  await read('unread_cursor_first_page', '/mails/unread?limit=50', '/mails/unread', value => {
    requireShape(object(value) && object(value.page))
    const v = value as Obj; const page = v.page as Obj
    requireShape(typeof page.hasMore === 'boolean' && (page.nextCursor == null || typeof page.nextCursor === 'string'))
    return { count: array(value).length, hasMore: page.hasMore as boolean, cursorTypeValid: true }
  })
  const foldersValue = await read('folders', '/folders', '/folders', value => ({ count: array(value).length }))
  const tagsValue = await read('tags', '/tags', '/tags', value => ({ count: array(value).length }))
  const firstFolder = foldersValue === undefined ? undefined : array(foldersValue).find(f => id(f.id))
  const firstTag = tagsValue === undefined ? undefined : array(tagsValue).find(t => id(t.id))
  if (firstFolder) await read('custom_folder_filter', `/mails?folder_id=${firstFolder.id}&limit=20&offset=0`, '/mails?folder_id={id}', value => ({ count: mailList(value).length }))
  else skip('custom_folder_filter', '/mails?folder_id={id}', 'no_available_custom_folder')
  if (firstTag) await read('tag_filter', `/mails?tag_id=${firstTag.id}&limit=20&offset=0`, '/mails?tag_id={id}', value => ({ count: mailList(value).length }))
  else skip('tag_filter', '/mails?tag_id={id}', 'no_available_tag')
  for (const [test, path] of [
    ['contacts', '/contacts?limit=50'], ['contact_search', `/contacts?limit=50&q=${nonce}`], ['filters', '/filters'],
    ['signatures', '/signatures'], ['release_holds', '/mailbox-release-holds']
  ]) await read(test, path, test === 'contact_search' ? '/contacts?q={synthetic_nonce}' : path, value => ({ count: array(value).length }))
  await read('storage', '/storage', '/storage', value => {
    const usage = entity(value)
    requireShape(typeof usage.storageUsed === 'number' && typeof usage.storageQuota === 'number')
    return { usageFieldsPresent: true }
  })
  await read('quotas', '/quotas', '/quotas', value => {
    const quota = entity(value); requireShape(object(quota.storage) && object(quota.mailboxes))
    return { storageSectionPresent: true, mailboxSectionPresent: true }
  })
  return {
    startedAt, completedAt: new Date().toISOString(), keySource: 'Seek_Mail_private_Keychain', keyPresent: true,
    networkRequests, writeRequests: 0, automaticRetries: 0, thirdPartyRequests: 0,
    attachmentDownloads: 0, privateDataWrittenToFiles: false,
    passed: rows.filter(r => r.outcome === 'passed').length,
    failed: rows.filter(r => r.outcome === 'failed').length,
    forbidden: rows.filter(r => r.outcome === 'forbidden').length,
    skipped: rows.filter(r => r.outcome === 'skipped').length, rows,
    limitations: ['No server writes, uploads, sends or deletions', 'No attachment binary downloads', 'No remote-image rendering', 'Empty collections do not validate populated-item schemas', 'Read-state equality at response is not independent server audit evidence']
  }
}
