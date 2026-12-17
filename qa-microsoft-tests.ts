// Microsoft-specific offline regression. Only fake responses and memory storage;
// never opens the authorization page, uses real credentials or contacts Microsoft.
import { Script } from 'scripting'
import { Buffer } from 'node:buffer'
import { ExternalAccount, ExternalMailError, ExternalSecret, ProviderSession } from './external-types'
import { ExternalAccountStore } from './external-store'
import { ExternalMailService } from './external-service'
import { imapAdapter } from './external-imap'
import { __setMicrosoftTestHooks, beginMicrosoftAuthorization, completeMicrosoftAuthorization, listMicrosoftFolders, microsoftAdapter, MicrosoftDeviceAuthorization } from './external-microsoft'

const checks: string[] = []
let mockRequests = 0
function check(value: unknown, label: string) { if (!value) throw new Error('failed: ' + label); checks.push(label) }
async function rejects(action: () => Promise<unknown>, predicate: (error: unknown) => boolean, label: string) {
  let error: unknown
  try { await action() } catch (caught) { error = caught }
  check(error !== undefined && predicate(error), label)
}
const account: ExternalAccount = { id: '4'.repeat(32), provider: 'microsoft', address: 'owner@example.com', name: 'Offline Microsoft', clientId: '12345678-1234-1234-1234-123456789abc', tenant: 'common', readOnly: false, createdAt: 1 }
const draft = { to: ['recipient@example.net'], cc: [], bcc: [], subject: 'Offline', body: 'This request is simulated.' }
function storeWithSecret(secret: ExternalSecret = { accessToken: 'fake-access-token' }) {
  let raw: string | null = null
  const store = new ExternalAccountStore({ get: () => raw, set: (_key, value) => { raw = value; return true } })
  const saved = store.save(account, secret)
  return { store, saved }
}
function response(status: number, data: any) { return { status, ok: status >= 200 && status < 300, headers: { get: (_key: string) => null }, json: async () => data } }
function mock(hook: (url: string, init: any) => Promise<any> | any) {
  return __setMicrosoftTestHooks({ fetch: (async (url: any, init: any) => { mockRequests++; return hook(String(url), init) }) as any })
}
function session(secret: ExternalSecret = { accessToken: 'fake-access-token' }): ProviderSession { return { account, secret, saveSecret: next => { Object.assign(secret, next) } } }
// Outer OData quotes plus an inner KQL phrase quote. This is the exact value
// Graph must receive so operator-looking words stay literal.
function graphSearch(term: string) { return '"\\"' + term + '\\""' }

async function main() {
  for (const test of [
    { status: 202, uncertain: false, accepted: true, label: 'accept only documented Graph 202' },
    { status: 200, uncertain: true, accepted: false, label: 'lock Graph 200 instead of claiming mail sent' },
    { status: 204, uncertain: true, accepted: false, label: 'lock unexpected Graph 204 send success' },
    { status: 400, uncertain: false, accepted: false, label: 'unlock definitive Graph 400 rejection' },
    { status: 401, uncertain: false, accepted: false, label: 'do not refresh or retry write after Graph 401' },
    { status: 403, uncertain: false, accepted: false, label: 'unlock definitive Graph 403 permission rejection' },
    { status: 408, uncertain: true, accepted: false, label: 'preserve pending state after Graph request timeout' },
    { status: 500, uncertain: true, accepted: false, label: 'preserve pending state after Graph 500' },
  ]) {
    const { store, saved } = storeWithSecret()
    const service = new ExternalMailService(store, { imap: imapAdapter, microsoft: microsoftAdapter })
    let calls = 0
    const restore = mock((url, init) => { calls++; check(url === 'https://graph.microsoft.com/v1.0/me/sendMail' && init.redirect === 'error' && init.method === 'POST', `fixed origin no redirects ${test.status}`); return response(test.status, { error: { message: 'must not be displayed' } }) })
    try {
      if (test.accepted) check((await service.send(saved.id, draft)).accepted && !store.pending(saved), test.label)
      else {
        await rejects(() => service.send(saved.id, draft), error => error instanceof ExternalMailError && error.uncertain === test.uncertain, test.label)
        check(store.pending(saved) === test.uncertain, `persisted send-lock matches ${test.status} certainty`)
      }
      check(calls === 1, `send ${test.status} has no automatic retry`)
    } finally { restore() }
  }

  for (const scenario of ['network', 'redirect'] as const) {
    const { store, saved } = storeWithSecret()
    const service = new ExternalMailService(store, { imap: imapAdapter, microsoft: microsoftAdapter })
    const restore = mock(() => { if (scenario === 'network') throw new Error('raw secret-bearing fake socket text'); return { ...response(202, null), redirected: true } })
    try { await rejects(() => service.send(saved.id, draft), error => error instanceof ExternalMailError && error.uncertain && !error.message.includes('secret-bearing'), `redact and lock ${scenario} send outcome`); check(store.pending(saved), `persist ${scenario} send lock`) }
    finally { restore() }
  }

  const { store, saved } = storeWithSecret({ accessToken: 'expired-token', refreshToken: 'same-refresh-token', expiresAt: 1 })
  const first = store.session(saved.id), second = store.session(saved.id)
  let refreshCalls = 0; let freshBearerRequests = 0
  const restoreRefresh = mock(async (url, init) => {
    if (url.endsWith('/token')) { refreshCalls++; await new Promise<void>(resolve => setTimeout(resolve, 10)); return response(200, { access_token: 'refreshed-token', refresh_token: 'rotated-refresh-token', expires_in: 3600, scope: 'Mail.ReadWrite Mail.Send User.Read' }) }
    if (init.headers.Authorization === 'Bearer refreshed-token') freshBearerRequests++
    return response(200, { id: 'account-id', mail: account.address, displayName: 'Offline mailbox' })
  })
  try {
    await Promise.all([microsoftAdapter.verify(first), microsoftAdapter.verify(second)])
    check(refreshCalls === 1 && freshBearerRequests === 2, 'share one refresh request but update both concurrent ProviderSession tokens')
    check(first.secret.accessToken === 'refreshed-token' && second.secret.accessToken === 'refreshed-token', 'both waiting sessions retain refreshed token')
    check(store.session(saved.id).secret.refreshToken === 'rotated-refresh-token', 'persist rotated refresh token using injected storage')
  } finally { restoreRefresh() }

  const restoreIdentity = mock(() => response(200, { id: 'other-message', parentFolderId: 'other-folder', body: { contentType: 'text', content: 'not displayed' } }))
  try { await rejects(() => microsoftAdapter.get(session(), 'inbox', 'wanted-message'), error => error instanceof ExternalMailError && error.code === 'protocol', 'reject Graph message identity or parent-folder mismatch') }
  finally { restoreIdentity() }

  const graphFolder = 'AAMkAGVkLTRlYWwtZm9sZGVy'
  const testflightSearch = graphSearch('TestFlight')
  const testflightEncoded = encodeURIComponent(testflightSearch)
  let queryUrl = ''
  const restoreSearch = mock(url => { queryUrl = url; return response(200, { value: [] }) })
  try {
    await microsoftAdapter.list(session(), { folderId: graphFolder, query: "can't" })
    const params = new URL(queryUrl).searchParams
    check(params.get('$search') === graphSearch("can't") && !params.has('$filter') && !params.has('$orderby'), 'send one double-quoted full-text Graph search without filter/order-by')
  } finally { restoreSearch() }
  let operatorUrl = ''
  const restoreOperator = mock(url => { operatorUrl = url; return response(200, { value: [] }) })
  try {
    await microsoftAdapter.list(session(), { folderId: graphFolder, query: 'TestFlight OR subject:anything' })
    const params = new URL(operatorUrl).searchParams
    check(params.get('$search') === '"\\"TestFlight OR subject:anything\\""' && !params.has('$filter'), 'keep KQL operator words inside one escaped KQL phrase literal')
  } finally { restoreOperator() }

  for (const term of ['TestFlight" OR subject:"anything', 'back\\slash', 'line\nbreak', 'x'.repeat(201)]) {
    let calls = 0
    const restoreBad = mock(() => { calls++; return response(200, { value: [] }) })
    try {
      await rejects(() => microsoftAdapter.list(session(), { folderId: graphFolder, query: term }), error => error instanceof ExternalMailError && error.code === 'validation', 'reject unsafe or oversized search term ' + JSON.stringify(term).slice(0, 16))
      check(calls === 0, 'reject unsafe search term before any network request')
    } finally { restoreBad() }
  }

  const searchNext = `https://graph.microsoft.com/v1.0/me/mailFolders/${graphFolder}/messages?$top=20&$search=${testflightEncoded}&$skip=20`
  const searchCalls: string[] = []
  const restoreSearchPages = mock(url => {
    searchCalls.push(url)
    if (searchCalls.length === 1) return response(200, {
      value: [{ id: 'search-1', parentFolderId: graphFolder, subject: 'TestFlight', from: { emailAddress: { address: 'no-reply@testflight.apple.com' } }, receivedDateTime: '2026-01-02T00:00:00Z', isRead: false, flag: { flagStatus: 'notFlagged' }, hasAttachments: false }],
      '@odata.nextLink': searchNext,
    })
    return response(200, { value: [{ id: 'search-2', parentFolderId: graphFolder, subject: 'TestFlight 2', from: { emailAddress: { address: 'no-reply@testflight.apple.com' } }, receivedDateTime: '2026-01-01T00:00:00Z', isRead: true, flag: { flagStatus: 'notFlagged' }, hasAttachments: false }] })
  })
  try {
    const first = await microsoftAdapter.list(session(), { folderId: graphFolder, query: 'TestFlight' })
    check(first.items.length === 1 && first.items[0].folderId === graphFolder && first.nextCursor === searchNext, 'return a folder-bound full-text search page with a cursor')
    const second = await microsoftAdapter.list(session(), { folderId: graphFolder, query: 'TestFlight', cursor: first.nextCursor })
    check(second.items.length === 1 && second.items[0].id === 'search-2' && second.nextCursor === undefined, 'follow Microsoft search pagination inside the same folder')
    check(searchCalls.length === 2 && new URL(searchCalls[1]).searchParams.get('$search') === testflightSearch, 'carry the exact escaped KQL phrase literal to the next page')
  } finally { restoreSearchPages() }

  const tampered: Array<[string, string]> = [
    ['another folder', `https://graph.microsoft.com/v1.0/me/mailFolders/other-folder/messages?$search=${testflightEncoded}&$skip=20`],
    ['changed search', `https://graph.microsoft.com/v1.0/me/mailFolders/${graphFolder}/messages?$search=${encodeURIComponent(graphSearch('Other'))}&$skip=20`],
    ['dropped search', `https://graph.microsoft.com/v1.0/me/mailFolders/${graphFolder}/messages?$skip=20`],
    ['extra filter', `https://graph.microsoft.com/v1.0/me/mailFolders/${graphFolder}/messages?$search=${testflightEncoded}&$filter=isRead%20eq%20false`],
    ['duplicate search', `https://graph.microsoft.com/v1.0/me/mailFolders/${graphFolder}/messages?$search=${testflightEncoded}&$search=${testflightEncoded}`],
    ['oversized page', `https://graph.microsoft.com/v1.0/me/mailFolders/${graphFolder}/messages?$search=${testflightEncoded}&$top=21`],
    ['foreign origin', `https://attacker.example/v1.0/me/mailFolders/x/messages?$search=${testflightEncoded}`],
    ['userinfo', `https://user:pass@graph.microsoft.com/v1.0/me/mailFolders/${graphFolder}/messages?$search=${testflightEncoded}`],
  ]
  for (const [label, link] of tampered) {
    let calls = 0
    const restoreTampered = mock(() => { calls++; return response(200, { value: [], '@odata.nextLink': link }) })
    try {
      await rejects(() => microsoftAdapter.list(session(), { folderId: graphFolder, query: 'TestFlight' }), error => error instanceof ExternalMailError && error.code === 'protocol', `reject tampered Graph search pagination (${label})`)
      check(calls === 1, `do not fetch tampered search page (${label})`)
    } finally { restoreTampered() }
  }

  for (const [label, options] of [
    ['different query', { folderId: graphFolder, query: 'Other', cursor: searchNext }],
    ['omitted query', { folderId: graphFolder, cursor: searchNext }],
  ] as const) {
    let mismatchCalls = 0
    const restoreMismatch = mock(() => { mismatchCalls++; return response(200, { value: [] }) })
    try {
      await rejects(() => microsoftAdapter.list(session(), options), error => error instanceof ExternalMailError && error.code === 'protocol', `refuse a search cursor with ${label}`)
      check(mismatchCalls === 0, `reject search cursor with ${label} before any request`)
    } finally { restoreMismatch() }
  }

  const baseSearchRow = { id: 'foreign-1', parentFolderId: 'other-folder', subject: 'TestFlight', from: { emailAddress: { address: 'x@example.test' } }, receivedDateTime: '2026-01-01T00:00:00Z', isRead: false, flag: { flagStatus: 'notFlagged' }, hasAttachments: false }
  for (const label of ['another folder', 'missing parent']) {
    const row = label === 'another folder' ? baseSearchRow : { ...baseSearchRow, parentFolderId: undefined }
    const restoreRow = mock(() => response(200, { value: [row] }))
    try { await rejects(() => microsoftAdapter.list(session(), { folderId: graphFolder, query: 'TestFlight' }), error => error instanceof ExternalMailError && error.code === 'protocol', `reject search result with ${label}`) }
    finally { restoreRow() }
  }
  const restoreLegacyRow = mock(() => response(200, { value: [{ id: 'legacy-row' }] }))
  try { const page = await microsoftAdapter.list(session(), { folderId: graphFolder }); check(page.items[0]?.folderId === graphFolder, 'keep legacy list rows bound to the requested folder when parentFolderId is absent') }
  finally { restoreLegacyRow() }

  let pageCalls = 0
  const restoreFolders = mock(() => { pageCalls++; return response(200, pageCalls === 1 ? { value: [{ id: 'one', displayName: 'One', childFolderCount: 0 }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders?$top=100&$select=id,displayName,childFolderCount&$skip=100' } : { value: [{ id: 'two', displayName: 'Two', childFolderCount: 0 }] }) })
  try { const folders = await microsoftAdapter.folders(session()); check(folders.length === 2 && folders[1].id === 'two' && pageCalls === 2, 'follow bounded same-origin Graph folder pagination') }
  finally { restoreFolders() }
  const restoreLoop = mock(() => response(200, { value: [], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders?$skip=100' }))
  try { await rejects(() => microsoftAdapter.folders(session()), error => error instanceof ExternalMailError && error.code === 'protocol', 'stop repeated Microsoft folder pagination') }
  finally { restoreLoop() }

  const treeCalls: string[] = []
  const restoreTree = mock(url => {
    treeCalls.push(url)
    const parsed = new URL(url)
    if (parsed.pathname === '/v1.0/me/mailFolders') return response(200, { value: [
      { id: 'root-a', displayName: 'Projects', childFolderCount: 2 },
      { id: 'root-leaf', displayName: 'Inbox', childFolderCount: 0 },
    ] })
    if (parsed.pathname === '/v1.0/me/mailFolders/root-a/childFolders') {
      if (!parsed.searchParams.has('$skip')) return response(200, { value: [{ id: 'child-a', displayName: 'TestFlight', childFolderCount: 1 }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/root-a/childFolders?$top=100&$select=id,displayName,childFolderCount&$skip=1' })
      return response(200, { value: [{ id: 'child-b', displayName: 'Receipts', childFolderCount: 0 }] })
    }
    if (parsed.pathname === '/v1.0/me/mailFolders/child-a/childFolders') return response(200, { value: [{ id: 'grandchild', displayName: '2026', childFolderCount: 0 }] })
    return response(200, { value: [] })
  })
  try {
    const folders = await listMicrosoftFolders(session())
    check(folders.map(folder => folder.id).join(',') === 'root-a,child-a,grandchild,child-b,root-leaf', 'recursively list every Microsoft subfolder without dropping children')
    const child = folders.find(folder => folder.id === 'child-a')
    const grandchild = folders.find(folder => folder.id === 'grandchild')
    check(child?.parentId === 'root-a' && child?.depth === 1 && grandchild?.parentId === 'child-a' && grandchild?.depth === 2, 'expose runtime parent/depth hierarchy metadata')
    check(treeCalls.some(url => url.includes('/root-a/childFolders')) && treeCalls.some(url => url.includes('/child-a/childFolders')), 'request declared child folder collections by real id')
  } finally { restoreTree() }

  const nonRecursiveCalls: string[] = []
  const restoreNonRecursive = mock(url => { nonRecursiveCalls.push(url); return response(200, { value: [{ id: 'only-root', displayName: 'Inbox', childFolderCount: 3 }] }) })
  try { const folders = await listMicrosoftFolders(session(), { recursive: false }); check(folders.length === 1 && folders[0].id === 'only-root' && nonRecursiveCalls.every(url => !url.includes('/childFolders')), 'support explicit root-only folder discovery without hidden child requests') }
  finally { restoreNonRecursive() }

  const restoreMismatchCount = mock(url => new URL(url).pathname === '/v1.0/me/mailFolders' ? response(200, { value: [{ id: 'parent', displayName: 'P', childFolderCount: 2 }] }) : response(200, { value: [{ id: 'only-child', displayName: 'C', childFolderCount: 0 }] }))
  try { await rejects(() => listMicrosoftFolders(session()), error => error instanceof ExternalMailError && error.code === 'protocol' && error.message.includes('数量'), 'fail explicitly when a folder returns fewer children than declared') }
  finally { restoreMismatchCount() }

  const restoreMissingCount = mock(() => response(200, { value: [{ id: 'unknown', displayName: 'U' }] }))
  try { await rejects(() => listMicrosoftFolders(session()), error => error instanceof ExternalMailError && error.code === 'protocol', 'fail closed when Microsoft omits childFolderCount during recursion') }
  finally { restoreMissingCount() }

  const restoreChildForeign = mock(url => new URL(url).pathname === '/v1.0/me/mailFolders' ? response(200, { value: [{ id: 'p', displayName: 'P', childFolderCount: 1 }] }) : response(200, { value: [], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/other/childFolders?$skip=1' }))
  try { await rejects(() => listMicrosoftFolders(session()), error => error instanceof ExternalMailError && error.code === 'protocol', 'reject a child-folder page that escapes to another parent') }
  finally { restoreChildForeign() }

  const rootItems = Array.from({ length: 70 }, (_, index) => ({ id: `p-${index}`, displayName: `P${index}`, childFolderCount: 1 }))
  const restoreBudget = mock(url => {
    const path = new URL(url).pathname
    if (path === '/v1.0/me/mailFolders') return response(200, { value: rootItems })
    const parent = path.split('/')[4]
    return response(200, { value: [{ id: `child-${parent}`, displayName: 'Child', childFolderCount: 0 }] })
  })
  try { await rejects(() => listMicrosoftFolders(session()), error => error instanceof ExternalMailError && error.code === 'too-large' && error.message.includes('安全请求上限'), 'stop with an explicit truncation error when the folder request budget is exhausted') }
  finally { restoreBudget() }

  let inboxUrl = ''
  const restoreInbox = mock(url => { inboxUrl = url; return response(200, { id: 'AAMkAGVkLTRlYWwtZm9sZGVy', displayName: 'Inbox' }) })
  try {
    const folder = await microsoftAdapter.inbox!(session())
    check(folder.id === 'AAMkAGVkLTRlYWwtZm9sZGVy' && folder.name === 'Inbox', 'resolve microsoft inbox from the real opaque folder id')
    const parsed = new URL(inboxUrl)
    check(parsed.origin === 'https://graph.microsoft.com' && parsed.pathname === '/v1.0/me/mailFolders/inbox' && parsed.searchParams.get('$select') === 'id,displayName', 'request well-known inbox with bounded field selection')
  } finally { restoreInbox() }

  let boundListUrl = ''
  const restoreBoundList = mock(url => { boundListUrl = url; return response(200, { value: [] }) })
  try {
    await microsoftAdapter.list(session(), { folderId: 'AAMkAGVkLTRlYWwtZm9sZGVy' })
    const parsed = new URL(boundListUrl)
    check(parsed.pathname === '/v1.0/me/mailFolders/AAMkAGVkLTRlYWwtZm9sZGVy/messages', 'list messages bound to the real inbox folder id')
  } finally { restoreBoundList() }

  for (const malformed of [
    { data: { displayName: 'Inbox' }, label: 'missing id' },
    { data: { id: 'inbox', displayName: 'Inbox' }, label: 'well-known alias instead of opaque id' },
    { data: { id: 'Inbox', displayName: 'Inbox' }, label: 'case-varied alias' },
    { data: { id: 'SentItems', displayName: 'Sent' }, label: 'another folder alias' },
    { data: { id: 'AAMk\r\ninjected: header', displayName: 'Inbox' }, label: 'id containing CRLF' },
    { data: { id: 987654, displayName: 'Inbox' }, label: 'non-string id' },
  ]) {
    const restoreBad = mock(() => response(200, malformed.data))
    try { await rejects(() => microsoftAdapter.inbox!(session()), error => error instanceof ExternalMailError, `reject malformed microsoft inbox (${malformed.label})`) }
    finally { restoreBad() }
  }

  let cancelledOversize = false
  const restoreBody = mock(() => ({ status: 200, ok: true, headers: { get: () => null }, body: { getReader: () => ({ read: async () => ({ done: false, value: new Uint8Array(9 * 1024 * 1024 + 1) }), cancel: async () => { cancelledOversize = true } }) } }))
  try { await rejects(() => microsoftAdapter.verify(session()), error => error instanceof ExternalMailError && error.code === 'too-large', 'bound actual streamed Graph body without Content-Length'); check(cancelledOversize, 'cancel oversized Graph reader') }
  finally { restoreBody() }
  const bytes = Buffer.from(JSON.stringify({ id: 'user-id', mail: account.address }))
  let readOnce = false
  const restoreStream = mock(() => ({ status: 200, ok: true, headers: { get: () => null }, body: { getReader: () => ({ read: async () => readOnce ? { done: true } : (readOnce = true, { done: false, value: new Uint8Array(bytes) }), cancel: async () => {} }) } }))
  try { check((await microsoftAdapter.verify(session())).address === account.address, 'read bounded native-style JSON body stream') }
  finally { restoreStream() }

  const restoreDeviceURL = mock(() => response(200, { device_code: 'fake-device-code', user_code: 'FAKE-CODE', verification_uri: 'https://unexpected-user@microsoft.com/devicelogin', expires_in: 900, interval: 5 }))
  try { await rejects(() => beginMicrosoftAuthorization(account.clientId!, true), error => error instanceof ExternalMailError && error.code === 'protocol', 'reject OAuth verification URL with embedded username') }
  finally { restoreDeviceURL() }
  const restoreValidFlow = mock((_url, init) => { check(String(init.body).includes('Mail.Read') && !String(init.body).includes('Mail.Send'), 'request only read scopes in read-only device authorization'); return response(200, { device_code: 'fake-device-code', user_code: 'FAKE-CODE', verification_uri: 'https://microsoft.com/devicelogin', expires_in: 900, interval: 5 }) })
  let flow: MicrosoftDeviceAuthorization
  try { flow = await beginMicrosoftAuthorization(account.clientId!, true); check(flow.intervalMs === 5000 && flow.userCode === 'FAKE-CODE', 'validate device authorization response without opening Safari') }
  finally { restoreValidFlow() }
  let cancelled = false
  const restoreCancel = mock(() => { cancelled = true; return response(200, { access_token: 'must-not-be-saved', expires_in: 3600 }) })
  try { await rejects(() => completeMicrosoftAuthorization({ ...flow!, intervalMs: 0 }, { isCancelled: () => cancelled }), error => error instanceof ExternalMailError && error.code === 'cancelled', 'do not complete authorization if cancelled during final poll') }
  finally { restoreCancel() }
  let polls = 0
  const restorePolling = mock(() => { polls++; return response(polls === 1 ? 400 : 200, polls === 1 ? { error: 'authorization_pending' } : { access_token: 'offline-authorized', refresh_token: 'offline-refresh', expires_in: 3600, scope: 'User.Read Mail.Read' }) })
  try { const secret = await completeMicrosoftAuthorization({ ...flow!, intervalMs: 0 }); check(polls === 2 && secret.accessToken === 'offline-authorized', 'poll pending device authorization until mocked success') }
  finally { restorePolling() }

  Script.exit({ passed: checks.length, checks, mockRequests, liveNetworkRequests: 0, keychainAccesses: 0, nativeStorageAccesses: 0 })
}
main().catch(error => Script.exit({ error: error instanceof Error ? error.message : 'offline Microsoft test failed', checksPassed: checks.length, liveNetworkRequests: 0, keychainAccesses: 0 }))
