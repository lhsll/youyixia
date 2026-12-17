// Fully synthetic HTTP contract regression for the Seek archive folder endpoints.
// Only in-memory Response objects, a fake bearer key, and the public
// request(path, method, body, keyOverride, transport) seam are used.
//
// Isolation boundary: listFolders/createFolder/moveMailToFolder hardwire
// getKey() and the module-level default fetch. api.ts exposes no transport/key
// parameter or test hook for those wrappers, so their request branches cannot
// be executed offline without widening production code. This file therefore:
//   1) executes the real wrappers' local input guards (which run before IO),
//   2) executes the exact public request() wire contract the wrappers use,
//   3) feeds the resulting wire data through the real list/mail normalizers and
//      the real archive-folder selector.
// It does not claim wrapper-level HTTP coverage, and it does not invent
// compatibility for undocumented response wrappers.
import { Script, Response, fetch } from 'scripting'
import { request, normalizeListResponse, normalizeMailResponse, SeekMailError, createFolder, moveMailToFolder, API_BASE } from './api'
import type { Envelope, Folder } from './api'
import { SEEK_ARCHIVE_FOLDER_NAME, selectSeekArchiveFolder, SeekArchiveFolderError } from './seek-archive-folder'

const KEY = 'sk_live_OFFLINE_ARCHIVE_HTTP_NOT_A_REAL_KEY'

type WireCall = {
  url: string
  method: string
  body: string | undefined
  authorization: string | undefined
  accept: string | undefined
  contentType: string | undefined
  redirectCancelled: boolean
}

const checks: string[] = []
let totalCalls = 0
function check(value: boolean, label: string) { if (!value) throw new Error('failed: ' + label); checks.push(label) }

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
}
function text(value: string, status = 200) {
  return new Response(value, { status })
}
function wire(responses: Array<() => Response>, records: WireCall[]): typeof fetch {
  let index = 0
  return (async (url: string, options?: any) => {
    totalCalls++
    const redirectCancelled = await options!.handleRedirect!({} as any) === null
    if (!redirectCancelled) throw new Error('redirect handler was not cancelled')
    records.push({
      url: String(url),
      method: String(options?.method),
      body: typeof options?.body === 'string' ? options.body : options?.body === undefined ? undefined : '<non-string>',
      authorization: options?.headers?.Authorization,
      accept: options?.headers?.Accept,
      contentType: options?.headers?.['Content-Type'],
      redirectCancelled,
    })
    const next = responses[index++]
    if (!next) throw new Error('unexpected extra injected HTTP call')
    return next()
  }) as typeof fetch
}
async function rejects(action: () => Promise<unknown>, code: string, label: string) {
  try { await action() } catch (error) {
    check(error instanceof SeekMailError && error.code === code, label)
    check(!String(error).includes(KEY) && !String(error).includes('RESPONSE_SECRET'), 'redacted: ' + label)
    return
  }
  throw new Error('expected rejection: ' + label)
}
function rejectsSync(action: () => unknown, label: string) {
  try { action() } catch (error) { check(error instanceof SeekMailError && error.code === 'unknown', label); return }
  throw new Error('expected rejection: ' + label)
}
function selectorRejects(value: Folder[], label: string) {
  try { selectSeekArchiveFolder(value) } catch (error) {
    check(error instanceof SeekArchiveFolderError && !error.uncertain, label)
    return
  }
  throw new Error('expected selector rejection: ' + label)
}

async function main() {
  check(SEEK_ARCHIVE_FOLDER_NAME === '归档', 'archive folder contract name is the exact Chinese 归档')

  /* ---------------- GET /folders: spec-shaped directory ---------------- */
  const listRecords: WireCall[] = []
  const listWire = wire([
    () => json({ data: [{ id: 42, name: '归档' }] }),
    () => json({ data: null }),
    () => json({ data: [{ id: '42', name: '归档' }] }),
    () => json({ data: { id: 42, name: '归档' } }),
    () => json({ data: [null] }),
  ], listRecords)
  const listRaw = await request<Envelope<Folder[]>>('/folders', 'GET', undefined, KEY, listWire)
  const folders = normalizeListResponse<Folder>(listRaw, 'listFolders').data
  check(folders.length === 1 && folders[0].id === 42 && typeof folders[0].id === 'number', 'spec directory keeps the numeric Folder id')
  check(selectSeekArchiveFolder(folders)?.id === 42, 'spec directory is accepted by the real selector')

  const emptyList = normalizeListResponse<Folder>(await request<Envelope<Folder[]>>('/folders', 'GET', undefined, KEY, listWire), 'listFolders')
  check(emptyList.data.length === 0, 'documented { data: null } directory is normalized to an empty list')

  const stringIdRaw = await request<Envelope<Folder[]>>('/folders', 'GET', undefined, KEY, listWire)
  const stringIdFolders = normalizeListResponse<Folder>(stringIdRaw, 'listFolders').data
  selectorRejects(stringIdFolders, 'string folder id is not coerced into a numeric identity')

  const singletonRaw = await request<Envelope<unknown>>('/folders', 'GET', undefined, KEY, listWire)
  rejectsSync(() => normalizeListResponse<Folder>(singletonRaw, 'listFolders'), 'single-object directory is rejected as a malformed list')

  const nullItemRaw = await request<Envelope<unknown>>('/folders', 'GET', undefined, KEY, listWire)
  rejectsSync(() => normalizeListResponse<Folder>(nullItemRaw, 'listFolders'), 'null directory item is rejected')

  check(listRecords.length === 5, 'GET /folders performs exactly one request per invocation')
  check(listRecords.every(call => call.method === 'GET'), 'GET /folders uses GET only')
  check(listRecords.every(call => call.url === API_BASE + '/folders'), 'GET /folders keeps the fixed API path')
  check(listRecords.every(call => call.body === undefined && call.contentType === undefined), 'GET /folders sends no body or content type')
  check(listRecords.every(call => call.authorization === 'Bearer ' + KEY && call.accept === 'application/json'), 'GET /folders sends only the injected bearer and JSON accept header')
  check(listRecords.every(call => call.redirectCancelled), 'GET /folders rejects redirects before reading a response')

  /* ---------------- POST /folders: spec, wrapper, string, empty, bad ---------------- */
  const postRecords: WireCall[] = []
  const postPayload = { name: SEEK_ARCHIVE_FOLDER_NAME }
  const postWire = wire([
    () => json({ data: { id: 43, name: '归档' } }),
    () => json({ data: { folder: { id: 44, name: '归档' } } }),
    () => json({ data: { id: '45', name: '归档' } }),
    () => text('', 200),
    () => text('RESPONSE_SECRET', 200),
    () => json({ error: 'RESPONSE_SECRET' }, 500),
  ], postRecords)

  const createdRaw = await request<Envelope<Folder>>('/folders', 'POST', postPayload, KEY, postWire)
  const created = (createdRaw as Envelope<Folder>).data
  check(created.id === 43 && typeof created.id === 'number' && created.name === '归档', 'spec POST creates a direct numeric Folder')
  check(selectSeekArchiveFolder([created])?.id === 43, 'spec POST result is accepted by the real selector')

  const wrappedRaw = await request<Envelope<any>>('/folders', 'POST', postPayload, KEY, postWire)
  const wrappedFolder = wrappedRaw?.data
  check(wrappedFolder?.folder?.id === 44 && wrappedFolder.id === undefined, 'undocumented { folder } wrapper is not unwrapped by the transport')
  selectorRejects([wrappedFolder as Folder], 'wrapped POST data cannot pass the real canonical-folder check')

  const stringCreatedRaw = await request<Envelope<Folder>>('/folders', 'POST', postPayload, KEY, postWire)
  selectorRejects([(stringCreatedRaw as Envelope<Folder>).data], 'string POST id cannot pass the real canonical-folder check')

  const emptyCreate = await request<Envelope<Folder>>('/folders', 'POST', postPayload, KEY, postWire)
  check(emptyCreate === undefined, 'documented empty 200 write returns undefined without inventing a Folder')

  await rejects(() => request<Envelope<Folder>>('/folders', 'POST', postPayload, KEY, postWire), 'unknown', 'malformed successful POST is uncertain, never a synthetic success')
  await rejects(() => request<Envelope<Folder>>('/folders', 'POST', postPayload, KEY, postWire), 'server', '5xx POST is an uncertain server result')

  check(postRecords.length === 6, 'POST /folders performs exactly one request per invocation')
  check(postRecords.every(call => call.method === 'POST'), 'POST /folders uses POST only')
  check(postRecords.every(call => call.url === API_BASE + '/folders'), 'POST /folders keeps the fixed API path')
  check(postRecords.every(call => call.body === JSON.stringify(postPayload)), 'POST /folders sends exactly { name: 归档 }')
  check(postRecords.every(call => call.contentType === 'application/json' && call.authorization === 'Bearer ' + KEY), 'POST /folders sends JSON with only the injected bearer')
  check(postRecords.every(call => call.redirectCancelled), 'POST /folders rejects redirects')

  /* ---------------- PUT /mails/{id}/folder: move contract ---------------- */
  const moveRecords: WireCall[] = []
  const moveWire = wire([() => text('', 200), () => text('', 200)], moveRecords)
  const moved = await request<unknown>('/mails/7/folder', 'PUT', { folderId: 42 }, KEY, moveWire)
  check(moved === undefined, 'documented empty 200 MOVE is treated as submitted')
  const movedToInbox = await request<unknown>('/mails/7/folder', 'PUT', { folderId: null }, KEY, moveWire)
  check(movedToInbox === undefined, 'documented nullable folderId MOVE is accepted by the transport')

  check(moveRecords.length === 2, 'MOVE performs exactly one request per invocation')
  check(moveRecords.every(call => call.method === 'PUT'), 'MOVE uses PUT only')
  check(moveRecords[0].url === API_BASE + '/mails/7/folder' && moveRecords[1].url === API_BASE + '/mails/7/folder', 'MOVE keeps the exact message path')
  check(moveRecords[0].body === '{"folderId":42}', 'MOVE sends the exact numeric folderId payload')
  check(moveRecords[1].body === '{"folderId":null}', 'MOVE keeps the nullable payload unchanged')
  check(moveRecords.every(call => call.contentType === 'application/json' && call.authorization === 'Bearer ' + KEY), 'MOVE sends JSON with only the injected bearer')

  /* ---------------- real wrapper local guards: no IO ---------------- */
  const callsBeforeGuards = totalCalls
  await rejects(() => createFolder({ name: '' }), 'validation', 'createFolder refuses a blank name before request')
  await rejects(() => createFolder({ name: '   ' }), 'validation', 'createFolder refuses whitespace-only names before request')
  await rejects(() => createFolder({ name: '归档', color: 7 as any }), 'validation', 'createFolder refuses a non-string color before request')
  await rejects(() => moveMailToFolder(0, 42), 'validation', 'moveMailToFolder refuses an invalid message id before request')
  await rejects(() => moveMailToFolder(7, 0), 'validation', 'moveMailToFolder refuses a zero folder id before request')
  await rejects(() => moveMailToFolder(7, 1.5), 'validation', 'moveMailToFolder refuses a fractional folder id before request')
  check(totalCalls === callsBeforeGuards, 'real wrapper input guards perform no injected or live HTTP call')

  /* ---------------- Mail read-back shapes ---------------- */
  const specMail = { id: 7, mailboxId: 1, folderId: 42, fromAddress: 'sender@example.com', subject: 'synthetic' }
  const flat = normalizeMailResponse({ data: specMail }, 7)
  check(flat.folderId === 42 && typeof flat.folderId === 'number', 'flat Mail read-back keeps a numeric folderId')
  const nested = normalizeMailResponse({ data: { mail: specMail, tags: null } }, 7)
  check(nested.folderId === 42 && Array.isArray(nested.tags) && nested.tags.length === 0, 'nested Mail read-back keeps the numeric folderId and explicit empty tags')
  const stringFolder = normalizeMailResponse({ data: { ...specMail, folderId: '42' as any } }, 7)
  check((stringFolder.folderId as unknown) === '42' && typeof stringFolder.folderId === 'string', 'string folderId is preserved, not silently coerced')
  check((stringFolder.folderId as any) !== 42, 'strict numeric read-back equality would not match a string folderId (unverified boundary, no coercion invented)')
  rejectsSync(() => normalizeMailResponse({ data: { ...specMail, id: 8 } }, 7), 'Mail read-back rejects a different message id')
  rejectsSync(() => normalizeMailResponse({ data: { ...specMail, mailboxId: 0 } }, 7), 'Mail read-back rejects an invalid mailbox id')

  check(totalCalls === 13, 'all injected HTTP calls are accounted for exactly once')
  Script.exit({
    suite: 'seek-archive-http-contract-offline',
    passed: checks.length,
    checks,
    injectedHttpCalls: totalCalls,
    networkRequests: 0,
    keychainAccesses: 0,
    persistentStorageAccesses: 0,
    fakeKeyUsed: true,
    wrappersExecuted: {
      listFolders: 'not-executed: hardwired getKey()+default fetch, no local guard',
      createFolder: 'local input guards only',
      moveMailToFolder: 'local input guards only',
    },
    isolationGap: 'api.ts exposes no transport/key parameter or test hook for the three folder wrappers; executing their request branches offline would require a production seam, which was not added. Wrapper-level HTTP coverage is therefore NOT claimed.',
    wrapperEvidence: 'none; no live response sample. Spec-shaped { data: Folder } only; undocumented { folder } wrapping is rejected, never compatibly guessed.',
  })
}

main().catch(error => Script.exit({
  suite: 'seek-archive-http-contract-offline',
  passed: checks.length,
  failed: error instanceof Error ? error.message : String(error),
  stack: error instanceof Error ? error.stack : undefined,
  checks,
  injectedHttpCalls: totalCalls,
  networkRequests: 0,
  keychainAccesses: 0,
  persistentStorageAccesses: 0,
}))
