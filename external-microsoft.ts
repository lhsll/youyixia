import { AbortController, fetch } from 'scripting'
import { Buffer } from 'node:buffer'
import { ExternalAdapter, ExternalErrorCode, ExternalFolder, ExternalMailError, ExternalMessage, ExternalSecret, ListExternalOptions, ProviderSession } from './external-types'
import { opaqueId, validateDraft } from './external-validation'
import type { HeaderSyncOptions, HeaderSyncPage } from './external-types'
import { checkSyncCancelled } from './mail-sync-protocol'
import { JUNK_TEXT_BYTE_LIMIT } from './mail-junk-scan'
class GraphSyncExpired extends ExternalMailError { constructor(){super('protocol','微软增量记录已失效，需要重建本地邮件头。')} }
class GraphMissing extends ExternalMailError { constructor(){super('protocol','邮件或文件夹已不存在，请刷新列表。')} }

const GRAPH_ORIGIN = 'https://graph.microsoft.com'
const GRAPH_FOLDER_ALIASES = /^(?:inbox|drafts|sentitems|deleteditems|junkemail|archive|outbox|msgfolderroot|recoverableitemsdeletions|conversationhistory|syncissues|conflicts|localfailures|serverfailures)$/i
const GRAPH_BASE = `${GRAPH_ORIGIN}/v1.0`
const AUTH_BASE = 'https://login.microsoftonline.com/common/oauth2/v2.0'
const TIMEOUT_MS = 25_000
const GRAPH_HEADER_FIELDS = 'id,subject,from,toRecipients,receivedDateTime,bodyPreview,isRead,flag,hasAttachments,parentFolderId'
const GRAPH_HEADER_FIELD_SET = new Set(GRAPH_HEADER_FIELDS.split(','))
const GRAPH_FOLDER_FIELDS = 'id,displayName,childFolderCount'
const GRAPH_FOLDER_FIELD_SET = new Set(GRAPH_FOLDER_FIELDS.split(','))
const GRAPH_MESSAGE_PAGE_SIZE = 20
// Folder discovery is bounded by all four limits. Reaching any one of them with
// work left is an explicit error, never a silently truncated directory.
const MICROSOFT_FOLDER_LIMIT = 500
const MICROSOFT_FOLDER_REQUEST_LIMIT = 64
const MICROSOFT_FOLDER_PAGE_LIMIT = 5
const MICROSOFT_FOLDER_DEPTH_LIMIT = 12
const MICROSOFT_SEARCH_TERM_LIMIT = 200
export interface MicrosoftDeviceAuthorization { clientId: string; readOnly: boolean; userCode: string; deviceCode: string; verificationUri: string; expiresAt: number; intervalMs: number }
type Fetcher = typeof fetch
type Clock = () => number
let fetcher: Fetcher = fetch
let clock: Clock = () => Date.now()
const refreshFlights = new Map<string, Promise<ExternalSecret>>()
export function __setMicrosoftTestHooks(hooks: { fetch?: Fetcher; now?: Clock }): () => void { const oldFetch = fetcher, oldClock = clock; if (hooks.fetch) fetcher = hooks.fetch; if (hooks.now) clock = hooks.now; return () => { fetcher = oldFetch; clock = oldClock } }
function safe(value: unknown, limit = 2048): string { return typeof value === 'string' && value.length <= limit && !/[\x00]/.test(value) ? value : '' }
function guid(value: string): string { if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)) throw new ExternalMailError('validation', '微软应用 Client ID 无效。'); return value }
/** Only allow the fixed parameter vocabulary this adapter emits. Duplicates,
 *  unknown keys and control characters are rejected before a page is read. */
function graphParams(url: URL, allowed: Set<string>): Map<string, string> {
  const params = new Map<string, string>()
  url.searchParams.forEach((value, key) => {
    if (!allowed.has(key) || params.has(key) || !value || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value)) throw new ExternalMailError('protocol', '微软邮件服务返回了无效的分页参数，已停止请求。')
    params.set(key, value)
  })
  return params
}
function graphSelect(value: string, allowed: Set<string>, label: string): void {
  const fields = value.split(',')
  if (!fields.length || fields.length > allowed.size || new Set(fields).size !== fields.length || fields.some(field => field !== field.trim() || !allowed.has(field))) throw new ExternalMailError('protocol', `微软邮件服务返回了无效的${label}字段，已停止请求。`)
}
function graphInteger(value: string | undefined, min: number, max: number, label: string): void {
  if (value === undefined) return
  if (!/^\d{1,10}$/.test(value) || Number(value) < min || Number(value) > max) throw new ExternalMailError('protocol', `微软邮件服务返回了无效的${label}，已停止请求。`)
}
/** Build a Graph $search value with two layers: the outer OData string quotes
 *  Graph requires, and an inner KQL phrase quote. Only the inner quote makes
 *  model/user words such as OR, AND, NOT, NEAR or subject: literal text. */
function microsoftSearchTerm(input: string | undefined): string | null {
  if (typeof input !== 'string') return null
  const term = input.trim()
  if (!term) return null
  if (term.length > MICROSOFT_SEARCH_TERM_LIMIT) throw new ExternalMailError('validation', `搜索词最多 ${MICROSOFT_SEARCH_TERM_LIMIT} 个字符，请缩短后重试。`)
  if (/["\\\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(term)) throw new ExternalMailError('validation', '搜索词不能包含引号、反斜杠或控制字符，请修改后重试。')
  for (let index = 0; index < term.length; index++) {
    const code = term.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = term.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new ExternalMailError('validation', '搜索词包含无效字符，请修改后重试。')
      index++
    } else if (code >= 0xdc00 && code <= 0xdfff) throw new ExternalMailError('validation', '搜索词包含无效字符，请修改后重试。')
  }
  return '"\\"' + term + '\\""'
}
/** Validate a message page before following it. The page must stay in the same
 *  folder and, during a search, retain the exact same quoted search literal. */
function validateMicrosoftMessagePage(value: string, folder: string, expectedSearch: string | null): string {
  if (typeof value !== 'string' || !value || value.length > 16384 || /[\r\n\x00]/.test(value)) throw new ExternalMailError('protocol', '微软邮件分页链接无效，已停止请求。')
  const safeUrl = safeGraphUrl(value, folder)
  const url = new URL(safeUrl)
  const params = graphParams(url, new Set(['$top', '$select', '$orderby', '$skip', '$skiptoken', '$search', '$count']))
  graphInteger(params.get('$top'), 1, GRAPH_MESSAGE_PAGE_SIZE, '分页数量')
  graphInteger(params.get('$skip'), 0, 1_000_000, '分页偏移')
  const select = params.get('$select'); if (select !== undefined) graphSelect(select, GRAPH_HEADER_FIELD_SET, '邮件头')
  const order = params.get('$orderby'); if (order !== undefined && order !== 'receivedDateTime desc') throw new ExternalMailError('protocol', '微软邮件分页改变了排序条件，已停止请求。')
  const count = params.get('$count'); if (count !== undefined && count !== 'true' && count !== 'false') throw new ExternalMailError('protocol', '微软邮件分页返回了无效的计数参数，已停止请求。')
  const token = params.get('$skiptoken'); if (token !== undefined && (token.length > 2048 || token !== token.trim())) throw new ExternalMailError('protocol', '微软邮件分页令牌无效，已停止请求。')
  const search = params.get('$search')
  if (expectedSearch === null) { if (search !== undefined) throw new ExternalMailError('protocol', '微软邮件普通分页混入了搜索条件，已停止请求。') }
  else if (search !== expectedSearch) throw new ExternalMailError('protocol', '微软邮件分页未保留同一搜索条件，已停止请求。')
  return safeUrl
}
/** Validate a root or child-folder page against the exact parent being listed. */
function validateMicrosoftFolderPage(value: string, parent: string | null): string {
  if (typeof value !== 'string' || !value || value.length > 16384 || /[\r\n\x00]/.test(value)) throw new ExternalMailError('protocol', '微软文件夹分页链接无效，已停止请求。')
  let url: URL
  try { url = new URL(value) } catch { throw new ExternalMailError('protocol', '微软邮件服务返回了无效的文件夹分页链接，已停止请求。') }
  if (url.origin !== GRAPH_ORIGIN || url.username || url.password || url.hash) throw new ExternalMailError('protocol', '微软邮件服务返回了不安全的文件夹分页链接，已停止请求。')
  if (parent === null) {
    if (url.pathname !== '/v1.0/me/mailFolders') throw new ExternalMailError('protocol', '微软文件夹分页指向了其他资源。')
  } else {
    const match = /^\/v1\.0\/me\/mailFolders\/([^/]+)\/childFolders$/.exec(url.pathname)
    if (!match) throw new ExternalMailError('protocol', '微软子文件夹分页指向了其他资源。')
    let decoded: string
    try { decoded = decodeURIComponent(match[1]) } catch { throw new ExternalMailError('protocol', '微软子文件夹分页标识无效，已停止请求。') }
    if (decoded !== parent) throw new ExternalMailError('protocol', '微软子文件夹分页指向了其他父文件夹，已停止请求。')
  }
  const params = graphParams(url, new Set(['$top', '$select', '$skip', '$skiptoken', '$count']))
  graphInteger(params.get('$top'), 1, 100, '文件夹分页数量')
  graphInteger(params.get('$skip'), 0, 100_000, '文件夹分页偏移')
  const select = params.get('$select'); if (select !== undefined) graphSelect(select, GRAPH_FOLDER_FIELD_SET, '文件夹')
  const count = params.get('$count'); if (count !== undefined && count !== 'true' && count !== 'false') throw new ExternalMailError('protocol', '微软文件夹分页返回了无效的计数参数，已停止请求。')
  const token = params.get('$skiptoken'); if (token !== undefined && (token.length > 2048 || token !== token.trim())) throw new ExternalMailError('protocol', '微软文件夹分页令牌无效，已停止请求。')
  return url.toString()
}
function scopes(readOnly: boolean) { return readOnly ? 'offline_access User.Read Mail.Read' : 'offline_access User.Read Mail.ReadWrite Mail.Send' }
function sessionCheck(session: ProviderSession) { if (session.account.provider !== 'microsoft' || !session.account.clientId || !session.secret.accessToken) throw new ExternalMailError('auth', '微软账户尚未授权，请重新登录。'); guid(session.account.clientId) }
function safeGraphUrl(value: string, expectedFolder?: string, allowDelta = false): string {
  let url: URL
  try { url = new URL(value) } catch { throw new ExternalMailError('protocol', '微软邮件服务返回了无效链接，已停止请求。') }
  const messagesPath = /^\/v1\.0\/me\/mailFolders\/[^/]+\/messages$/.test(url.pathname) || (allowDelta && /^\/v1\.0\/me\/mailFolders\/[^/]+\/messages\/delta$/.test(url.pathname))
  const foldersPath = url.pathname === '/v1.0/me/mailFolders'
  if (url.origin !== GRAPH_ORIGIN || url.username || url.password || url.hash || (!messagesPath && !foldersPath) || (expectedFolder && !messagesPath)) throw new ExternalMailError('protocol', '微软邮件服务返回了不安全的分页链接，已停止请求。')
  if (expectedFolder) {
    let folder = ''
    try { folder = decodeURIComponent(url.pathname.split('/')[4] || '') } catch { throw new ExternalMailError('protocol', '微软邮件服务返回的文件夹分页标识无效，已停止请求。') }
    if (folder !== expectedFolder) throw new ExternalMailError('protocol', '微软邮件服务返回了其他文件夹的分页链接。')
  }
  return url.toString()
}
async function timedFetch(url: string, init: any = {}, responseLimit?: number): Promise<any> {
  const controller = new AbortController()
  let reader: any
  let timer: ReturnType<typeof setTimeout> | undefined
  const task = (async () => {
    const response: any = await fetcher(url, { ...init, signal: controller.signal, redirect: 'error' } as any)
    if (response.redirected === true || (response.status >= 300 && response.status < 400) || (typeof response.url === 'string' && response.url && response.url !== url)) throw new ExternalMailError('network', '微软服务返回了重定向，已停止请求。')
    const isGraph = url.startsWith(GRAPH_ORIGIN + '/')
    if ((isGraph && (!response.ok || response.status === 202 || response.status === 204))) return response
    const limit = Math.min(isGraph ? 9 * 1024 * 1024 : 256 * 1024, responseLimit ?? Number.POSITIVE_INFINITY)
    const declaredSize = Number(response.headers?.get?.('content-length') || 0)
    if (Number.isFinite(declaredSize) && declaredSize > limit) throw new ExternalMailError('too-large', '微软服务响应超过安全上限。')
    let data: any
    if (response.body?.getReader) {
      reader = response.body.getReader()
      const chunks: Uint8Array[] = []; let size = 0
      while (true) {
        const part = await reader.read()
        if (part.done) break
        if (!(part.value instanceof Uint8Array)) throw new ExternalMailError('protocol', '微软服务响应格式无效。')
        size += part.value.byteLength
        if (size > limit) throw new ExternalMailError('too-large', '微软服务响应超过安全上限。')
        chunks.push(part.value)
      }
      const bytes = new Uint8Array(size); let offset = 0
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
      try { data = JSON.parse(Buffer.from(bytes).toString('utf8')) } catch { throw new ExternalMailError('protocol', '微软服务返回了无法识别的数据。') }
    } else {
      // Only injected offline fixtures may omit the native streaming body.
      if (fetcher === fetch) throw new ExternalMailError('protocol', '微软服务响应缺少安全流式读取支持。')
      try { data = await response.json() } catch { throw new ExternalMailError('protocol', '微软服务返回了无法识别的数据。') }
      if (Buffer.byteLength(JSON.stringify(data) || '', 'utf8') > limit) throw new ExternalMailError('too-large', '微软服务响应超过安全上限。')
    }
    return { status: response.status, ok: response.ok, headers: response.headers, json: async () => data }
  })()
  const timeout = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { controller.abort(); try { void reader?.cancel?.().catch(() => {}) } catch {}; reject(new ExternalMailError('network', '微软服务操作超时，请稍后重试。', false, url.startsWith(GRAPH_ORIGIN + '/') && (!init.method || init.method === 'GET'))) }, TIMEOUT_MS) })
  try { return await Promise.race([task, timeout]) }
  catch (error) { if (error instanceof ExternalMailError) throw error; throw new ExternalMailError('network', '微软服务暂时不可用，请检查网络后重试。') }
  finally { if (timer !== undefined) clearTimeout(timer); try { void reader?.cancel?.().catch(() => {}) } catch {} }
}
async function responseData(response: any): Promise<any> {
  if (response.status === 401) return { unauthenticated: true }
  if (!response.ok) {
    if (response.status === 410) throw new GraphSyncExpired()
    if (response.status === 403) throw new ExternalMailError('permission', '微软账户未授予所需的邮件权限。')
    if (response.status === 404) throw new GraphMissing()
    if (response.status >= 500) throw new ExternalMailError('network', '微软邮件服务暂时不可用，请稍后重试。', false, true)
    throw new ExternalMailError('protocol', '微软邮件服务拒绝了此操作。')
  }
  if (response.status === 204 || response.status === 202) return null
  const size = Number(response.headers?.get?.('content-length') || 0)
  if (Number.isFinite(size) && size > 9 * 1024 * 1024) throw new ExternalMailError('too-large', '邮件响应超过安全大小限制。')
  try { return await response.json() } catch { throw new ExternalMailError('protocol', '微软邮件服务返回了无法识别的数据。') }
}
async function refresh(session: ProviderSession): Promise<ExternalSecret> {
  const refreshToken = session.secret.refreshToken
  if (!refreshToken || !session.account.clientId) throw new ExternalMailError('auth', '微软登录已过期，请重新授权。')
  const key = `${session.account.id}:${refreshToken}`
  const current = refreshFlights.get(key)
  if (current) {
    const next = await current
    // Each API operation gets a distinct ProviderSession. A shared refresh
    // flight must update every waiting session before its retry uses a token.
    if (session.secret.accessToken !== next.accessToken || session.secret.refreshToken !== next.refreshToken) session.saveSecret(next)
    return next
  }
  const pending = (async () => {
    const response = await timedFetch(`${AUTH_BASE}/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: guid(session.account.clientId!), grant_type: 'refresh_token', refresh_token: refreshToken, scope: scopes(session.account.readOnly) }).toString() })
    let data: any; try { data = await response.json() } catch { throw new ExternalMailError('auth', '微软授权已过期，请重新登录。') }
    if (!response.ok || typeof data.access_token !== 'string' || !data.access_token) throw new ExternalMailError('auth', '微软登录已过期，请重新授权。')
    const next: ExternalSecret = { ...session.secret, accessToken: data.access_token, refreshToken: typeof data.refresh_token === 'string' ? data.refresh_token : refreshToken, expiresAt: clock() + Math.max(60, Number(data.expires_in) || 3600) * 1000, scopes: typeof data.scope === 'string' ? data.scope.split(' ') : session.secret.scopes }
    session.saveSecret(next); return next
  })()
  refreshFlights.set(key, pending)
  try { return await pending } finally { if (refreshFlights.get(key) === pending) refreshFlights.delete(key) }
}
async function graph(session: ProviderSession, path: string, init: any = {}, write = false, expectedSuccessStatus?: number, responseLimit?: number, guard?: (value: string) => string): Promise<any> {
  sessionCheck(session)
  if (write && session.account.readOnly) throw new ExternalMailError('permission', '此账户以只读模式连接，不能修改或发送邮件。')
  const url = path.startsWith('https://') ? (guard ? guard(path) : safeGraphUrl(path, undefined, true)) : `${GRAPH_BASE}/${path.replace(/^\//, '')}`
  if (!path.startsWith('https://') && !/^https:\/\/graph\.microsoft\.com\/v1\.0\//.test(url)) throw new ExternalMailError('protocol', '微软请求地址无效。')
  if (session.secret.expiresAt && session.secret.expiresAt <= clock() + 60_000) await refresh(session)
  const perform = () => timedFetch(url, { ...init, headers: { Accept: 'application/json', Authorization: `Bearer ${session.secret.accessToken}`, ...(init.headers || {}) } }, responseLimit)
  let response = await perform()
  if (response.status === 401 && !write) { await refresh(session); response = await perform() }
  if (expectedSuccessStatus && response.status >= 200 && response.status < 300 && response.status !== expectedSuccessStatus) throw new ExternalMailError('unknown', '微软服务返回了非预期的发送状态，请核对“已发送邮件”，不要重试。', true)
  if (write && response.status === 408) throw new ExternalMailError('unknown', '微软服务处理超时，结果需先到网页核对。', true)
  const data = await responseData(response)
  if (data?.unauthenticated) throw new ExternalMailError('auth', '微软登录已过期，请重新授权。')
  if (data && typeof data === 'object' && data.error) throw new ExternalMailError(write ? 'unknown' : 'protocol', '微软服务返回了错误数据，请先核对操作结果。', write)
  return data
}
function decode(raw: any, folderId: string): ExternalMessage {
  if (!raw || typeof raw.id !== 'string') throw new ExternalMailError('protocol', '微软邮件服务返回了无法识别的数据。')
  const sender = raw.from?.emailAddress
  const recipients = Array.isArray(raw.toRecipients) ? raw.toRecipients.map((item: any) => item?.emailAddress?.address).filter((x: unknown) => typeof x === 'string').join(', ').slice(0, 2048) : ''
  const body = raw.body?.content; const html = raw.body?.contentType === 'html'
  if (body != null && (typeof body !== 'string' || body.length > 8 * 1024 * 1024)) throw new ExternalMailError('too-large', '邮件正文超过安全大小上限。')
  return { id: opaqueId(raw.id), folderId: opaqueId(folderId), fromAddress: safe(sender?.address, 320), fromName: safe(sender?.name, 256) || undefined, toAddress: recipients || undefined, subject: safe(raw.subject, 2048), receivedAt: safe(raw.receivedDateTime, 128) || undefined, snippet: safe(raw.bodyPreview, 4096) || undefined, bodyText: typeof body === 'string' && !html ? body : undefined, bodyHtml: typeof body === 'string' && html ? body : undefined, isRead: raw.isRead === true, isFlagged: raw.flag?.flagStatus === 'flagged', hasAttachments: raw.hasAttachments === true }
}
export interface MicrosoftExternalFolder extends ExternalFolder {
  /** Runtime hierarchy hints for folder pickers; optional and backward compatible. */
  parentId?: string
  depth?: number
  childFolderCount?: number
}
export interface MicrosoftFolderOptions {
  /** Defaults to true. False intentionally lists root folders only. */
  recursive?: boolean
}
/** Discover real Microsoft folder IDs depth-first. This never trusts a display
 *  name, never invents a child, and fails loudly (with an explicit message) if
 *  any item/request/page/depth/child-count budget is exhausted before the whole
 *  requested tree has been enumerated. */
export async function listMicrosoftFolders(session: ProviderSession, options: MicrosoftFolderOptions = {}): Promise<MicrosoftExternalFolder[]> {
  const recursive = options.recursive !== false
  const result: MicrosoftExternalFolder[] = []
  const seen = new Set<string>()
  const visited = new Set<string>()
  let requests = 0
  const budgetError = (reason: string): never => { throw new ExternalMailError('too-large', `微软文件夹目录${reason}，未能列出全部子文件夹；已停止加载，请使用官方客户端查看完整目录。`) }
  const visit = async (parent: string | null, depth: number, expectedCount?: number): Promise<void> => {
    let next = parent === null
      ? `me/mailFolders?$top=100&$select=${GRAPH_FOLDER_FIELDS}`
      : `me/mailFolders/${encodeURIComponent(parent)}/childFolders?$top=100&$select=${GRAPH_FOLDER_FIELDS}`
    let pages = 0
    let children = 0
    while (next) {
      if (visited.has(next)) throw new ExternalMailError('protocol', '微软文件夹分页出现重复链接，已停止加载。')
      visited.add(next)
      if (++requests > MICROSOFT_FOLDER_REQUEST_LIMIT) budgetError(`超过安全请求上限（${MICROSOFT_FOLDER_REQUEST_LIMIT} 次）`)
      if (++pages > MICROSOFT_FOLDER_PAGE_LIMIT) budgetError(`的单个目录超过 ${MICROSOFT_FOLDER_PAGE_LIMIT} 页`)
      const data = await graph(session, next, {}, false, undefined, undefined, value => validateMicrosoftFolderPage(value, parent))
      if (!Array.isArray(data?.value) || data.value.length > 100) throw new ExternalMailError('protocol', '微软邮件文件夹列表格式无效。')
      for (const item of data.value) {
        const id = safe(item?.id, 2048)
        if (!id) throw new ExternalMailError('protocol', '微软邮件文件夹缺少有效标识，已停止加载。')
        if (seen.has(id)) throw new ExternalMailError('protocol', '微软邮件文件夹目录出现重复标识，已停止加载。')
        const count = item?.childFolderCount
        // Without a trustworthy child count we cannot know whether recursion is
        // complete, so a recursive listing fails closed instead of skipping it.
        if (recursive && (!Number.isSafeInteger(count) || (count as number) < 0 || (count as number) > 1_000_000)) throw new ExternalMailError('protocol', '微软邮件文件夹缺少可核对的子文件夹数量，已停止加载。')
        if (result.length >= MICROSOFT_FOLDER_LIMIT) budgetError(`超过 ${MICROSOFT_FOLDER_LIMIT} 个`)
        seen.add(id); children++
        result.push({
          id: opaqueId(id),
          name: safe(item?.displayName, 256),
          depth,
          ...(parent === null ? {} : { parentId: parent }),
          ...(Number.isSafeInteger(count) ? { childFolderCount: count as number } : {}),
        })
        if (!recursive || count === 0) continue
        if (depth + 1 > MICROSOFT_FOLDER_DEPTH_LIMIT) budgetError(`超过 ${MICROSOFT_FOLDER_DEPTH_LIMIT} 层`)
        await visit(id, depth + 1, count as number)
      }
      const link = data['@odata.nextLink']
      if (link == null) next = ''
      else {
        if (typeof link !== 'string') throw new ExternalMailError('protocol', '微软文件夹分页链接格式无效。')
        next = validateMicrosoftFolderPage(safe(link, 16384), parent)
      }
    }
    // A declared count that disagrees with the actual listing means a child was
    // omitted (or duplicated) by the service; never present that as complete.
    if (expectedCount !== undefined && children !== expectedCount) throw new ExternalMailError('protocol', '微软文件夹返回的数量与声明的子文件夹数量不一致，未能列出全部子文件夹；已停止加载，请使用官方客户端查看。')
  }
  await visit(null, 0)
  return result
}
export const microsoftAdapter: ExternalAdapter = {
  async sync(session, options: HeaderSyncOptions): Promise<HeaderSyncPage> {
    const folder = opaqueId(options.folderId)
    const validateDelta = (value: string) => {
      if (typeof value !== 'string' || value.length > 16384 || /[\r\n\x00]/.test(value)) throw new ExternalMailError('protocol','微软增量链接无效。')
      const validated = safeGraphUrl(value, folder, true),parsed=new URL(validated)
      if (!parsed.pathname.endsWith('/messages/delta')) throw new ExternalMailError('protocol','微软增量链接指向其他资源。')
      const allowed=new Set(['$top','$select','$orderby','$filter','$skip','$skiptoken','$deltatoken']),seen=new Set<string>()
      const headerFields=new Set(['id','subject','from','toRecipients','receivedDateTime','bodyPreview','isRead','flag','hasAttachments','parentFolderId'])
      parsed.searchParams.forEach((entry,key)=>{
        if(!allowed.has(key)||seen.has(key)||seen.size>=12||!entry||/[\r\n\x00]/.test(entry)||(key==='$top'&&(!/^\d+$/.test(entry)||Number(entry)>20||Number(entry)<1))||(key==='$select'&&entry.split(',').some(field=>!headerFields.has(field.trim()))))throw new ExternalMailError('protocol','微软增量链接含有无效或非头部同步参数。')
        seen.add(key)
      })
      return validated
    }
    checkSyncCancelled(options.isCancelled)
    const params = new URLSearchParams({'$top':'20','$select':'id,subject,from,toRecipients,receivedDateTime,bodyPreview,isRead,flag,hasAttachments,parentFolderId','$orderby':'receivedDateTime desc'})
    const first = `${GRAPH_BASE}/me/mailFolders/${encodeURIComponent(folder)}/messages/delta?${params.toString()}`
    const input = options.cursor || options.checkpoint
    const url = input ? validateDelta(input) : first
    let data: any
    try { data = await graph(session,url,{headers:{Prefer:'odata.maxpagesize=20'}}) }
    catch(error) { if((error instanceof GraphSyncExpired || error instanceof GraphMissing) && input) return {items:[],removedIds:[],reset:true,nextCursor:first}; throw error }
    checkSyncCancelled(options.isCancelled)
    if (!Array.isArray(data?.value) || data.value.length > 20) throw new ExternalMailError('protocol','微软增量邮件列表格式无效。')
    const items: ExternalMessage[] = []; const removedIds: string[] = []
    for (const raw of data.value) {
      const id = opaqueId(raw?.id)
      if (raw['@removed']) { removedIds.push(id); continue }
      if (raw.parentFolderId !== undefined && raw.parentFolderId !== folder) throw new ExternalMailError('protocol','微软增量返回了其他文件夹邮件。')
      // Delta can send partial updates. Resolve only missing header properties, never the body.
      let header = raw
      if (typeof raw.subject !== 'string' || typeof raw.isRead !== 'boolean' || !raw.from || typeof raw.hasAttachments !== 'boolean' || !raw.flag || typeof raw.receivedDateTime !== 'string') {
        try{header = await graph(session,`me/messages/${encodeURIComponent(id)}?$select=id,subject,from,toRecipients,receivedDateTime,bodyPreview,isRead,flag,hasAttachments,parentFolderId`)}catch(error){if(error instanceof GraphMissing){removedIds.push(id);continue};throw error}
      }
      if (header.id !== id || (header.parentFolderId !== undefined && header.parentFolderId !== folder)) throw new ExternalMailError('protocol','微软增量邮件身份无法核对。')
      items.push(decode(header,folder)); checkSyncCancelled(options.isCancelled)
    }
    const next = data['@odata.nextLink'], checkpoint = data['@odata.deltaLink']
    if ((typeof next === 'string') === (typeof checkpoint === 'string')) throw new ExternalMailError('protocol','微软增量分页状态不完整。')
    const nextCursor = typeof next === 'string' ? validateDelta(next) : undefined
    if (nextCursor === url) throw new ExternalMailError('protocol','微软增量分页没有前进。')
    const liveItems=[...new Map(items.filter(item=>!removedIds.includes(item.id)).map(item=>[item.id,item])).values()]
    return {items:liveItems,removedIds:[...new Set(removedIds)],reset:!input,nextCursor,checkpoint:typeof checkpoint==='string'?validateDelta(checkpoint):undefined}
  },
  async verify(session) {
    const data = await graph(session, 'me?$select=id,displayName,mail,userPrincipalName')
    const address = typeof data?.mail === 'string' && data.mail.includes('@') ? data.mail : data?.userPrincipalName
    if (typeof address !== 'string' || !address.includes('@')) throw new ExternalMailError('protocol', '微软账号没有可用的邮箱地址。')
    return { address: safe(address, 320), name: safe(data.displayName, 256) || undefined }
  },
  async folders(session) {
    return listMicrosoftFolders(session)
  },
  async inbox(session) {
    // Query the well-known folder endpoint but require the real opaque folder id
    // it returns; the alias "inbox" must never leak into list()/get() folder checks.
    const data = await graph(session, 'me/mailFolders/inbox?$select=id,displayName')
    const id = safe(data?.id, 2048)
    if (!id) throw new ExternalMailError('protocol', '微软收件箱标识无效，请刷新后重试。')
    if (GRAPH_FOLDER_ALIASES.test(id)) throw new ExternalMailError('protocol', '微软服务返回了文件夹别名而非真实标识，已停止使用。')
    return { id: opaqueId(id), name: safe(data?.displayName, 256) || 'Inbox' }
  },
  async junk(session) {
    // A well-known folder alias is locale-independent; use only its real ID in
    // subsequent list/get identity checks (never guess a translated display name).
    const data = await graph(session, 'me/mailFolders/junkemail?$select=id,displayName')
    const id = safe(data?.id, 2048)
    if (!id || GRAPH_FOLDER_ALIASES.test(id)) throw new ExternalMailError('protocol', '微软垃圾邮件文件夹缺少真实标识，已停止巡检。')
    return { id: opaqueId(id), name: safe(data?.displayName, 256) || 'Junk Email', specialUse: 'junk' }
  },
  async specialFolder(session, target) {
    // Only well-known aliases are requested; the returned opaque id, never the
    // alias, is what the caller may use for a later read. This is discovery only.
    if (target !== 'archive' && target !== 'trash') throw new ExternalMailError('validation', '目标文件夹类型无效。')
    const wellKnown = target === 'archive' ? 'archive' : 'deleteditems'
    const data = await graph(session, `me/mailFolders/${wellKnown}?$select=id,displayName`)
    const id = safe(data?.id, 2048)
    if (!id || GRAPH_FOLDER_ALIASES.test(id)) throw new ExternalMailError('protocol', target === 'archive' ? '微软归档文件夹缺少真实标识，已停止发现。' : '微软回收箱缺少真实标识，已停止发现。')
    return { id: opaqueId(id), name: safe(data?.displayName, 256) || (target === 'archive' ? 'Archive' : 'Deleted Items'), searchUse: target }
  },
  async getForJunk(session, folderId, id) {
    const expectedId = opaqueId(id), expectedFolder = opaqueId(folderId)
    let data: any
    try {
      data = await graph(session, `me/messages/${encodeURIComponent(expectedId)}?$select=id,subject,from,toRecipients,receivedDateTime,isRead,flag,hasAttachments,parentFolderId,body`, { headers: { Prefer: 'outlook.body-content-type="text"' } }, false, undefined, JUNK_TEXT_BYTE_LIMIT)
    } catch (error) { if (error instanceof GraphMissing) return null; throw error }
    if (data?.id !== expectedId || data.parentFolderId !== expectedFolder) throw new ExternalMailError('protocol', '微软垃圾邮件身份无法核对，已停止巡检。')
    if (data.body?.contentType !== 'text' || typeof data.body.content !== 'string' || Buffer.byteLength(data.body.content, 'utf8') > JUNK_TEXT_BYTE_LIMIT) return null
    return decode(data, expectedFolder)
  },
  async list(session, options: ListExternalOptions) {
    const folder = opaqueId(options.folderId)
    if (options.query !== undefined && typeof options.query !== 'string') throw new ExternalMailError('validation', '搜索词无效，请重新输入。')
    const search = microsoftSearchTerm(options.query)
    let url: string
    if (options.cursor) {
      // A cursor is bound to the folder and to the exact quoted search literal.
      // It can never switch folders, drop the search, or introduce new params.
      url = validateMicrosoftMessagePage(options.cursor, folder, search)
    } else {
      const params = new URLSearchParams({ '$top': String(GRAPH_MESSAGE_PAGE_SIZE), '$select': GRAPH_HEADER_FIELDS })
      if (search) params.set('$search', search)
      else params.set('$orderby', 'receivedDateTime desc')
      url = `${GRAPH_BASE}/me/mailFolders/${encodeURIComponent(folder)}/messages?${params.toString()}`
    }
    const data = await graph(session, url, {}, false, undefined, undefined, value => validateMicrosoftMessagePage(value, folder, search))
    if (!Array.isArray(data?.value) || data.value.length > GRAPH_MESSAGE_PAGE_SIZE) throw new ExternalMailError('protocol', '微软邮件列表格式无效。')
    const items = data.value.map((item: any) => {
      // Graph search is folder-scoped. If a result claims another parent folder,
      // fail closed instead of mislabeling it as mail from the selected folder.
      if (search !== null) { if (item?.parentFolderId !== folder) throw new ExternalMailError('protocol', '微软搜索返回了其他文件夹的邮件，已停止显示。') }
      else if (item?.parentFolderId !== undefined && item.parentFolderId !== folder) throw new ExternalMailError('protocol', '微软邮件列表返回了其他文件夹的邮件，已停止显示。')
      return decode(item, folder)
    })
    const rawNext = data['@odata.nextLink']
    if (rawNext != null && typeof rawNext !== 'string') throw new ExternalMailError('protocol', '微软邮件分页链接格式无效。')
    const next = rawNext == null ? undefined : validateMicrosoftMessagePage(safe(rawNext, 16384), folder, search)
    if (next !== undefined && next === url) throw new ExternalMailError('protocol', '微软邮件分页没有前进。')
    return { items, nextCursor: next }
  },
  async get(session, folderId, id) {
    const expectedId = opaqueId(id); const expectedFolder = opaqueId(folderId)
    const data = await graph(session, `me/messages/${encodeURIComponent(expectedId)}?$select=id,subject,from,toRecipients,receivedDateTime,bodyPreview,body,isRead,flag,hasAttachments,parentFolderId`)
    if (data?.id !== expectedId || (typeof data.parentFolderId === 'string' && data.parentFolderId !== expectedFolder)) throw new ExternalMailError('protocol', '微软服务返回了其他邮件或文件夹的数据。')
    return decode(data, expectedFolder)
  },
  async flags(session, _folderId, id, patch) {
    const body: any = {}; if (patch.isRead !== undefined) body.isRead = patch.isRead; if (patch.isFlagged !== undefined) body.flag = { flagStatus: patch.isFlagged ? 'flagged' : 'notFlagged' }
    if (Object.keys(body).length) await graph(session, `me/messages/${encodeURIComponent(opaqueId(id))}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, true)
  },
  async moveSpecial(session, folderId, id, target, beforeWrite) {
    if (session.account.readOnly) throw new ExternalMailError('permission', '此账户以只读模式连接，不能移动邮件。')
    const source = opaqueId(folderId), messageId = opaqueId(id)
    const destination = target === 'archive' ? 'archive' : 'deleteditems'
    // Independent read-only preflights share one latency window. Both must pass
    // before the account guard or the single non-retried move may run.
    const [folderResult, currentResult] = await Promise.allSettled([
      graph(session, `me/mailFolders/${destination}?$select=id`),
      graph(session, `me/messages/${encodeURIComponent(messageId)}?$select=id,parentFolderId`),
    ])
    // Keep the scheduler slot until both read requests settle, including failure.
    if (folderResult.status === 'rejected') throw folderResult.reason
    if (currentResult.status === 'rejected') throw currentResult.reason
    const folder = folderResult.value, current = currentResult.value
    const destinationId = opaqueId(safe(folder?.id, 2048))
    if (/^(?:archive|deleteditems|inbox)$/i.test(destinationId)) throw new ExternalMailError('protocol', '微软服务未返回真实目标文件夹标识，未移动邮件。')
    if (destinationId === source) throw new ExternalMailError('validation', '邮件已经位于目标文件夹。')
    if (current?.id !== messageId || current?.parentFolderId !== source) throw new ExternalMailError('protocol', '邮件已移动或不属于当前文件夹，未继续操作。')
    beforeWrite?.()
    // Microsoft Graph message:move returns 201 and a new message identity.
    // https://learn.microsoft.com/graph/api/message-move?view=graph-rest-1.0
    let moved: any
    try {
      moved = await graph(session, `me/messages/${encodeURIComponent(messageId)}/move`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ destinationId }) }, true, 201)
      if (!moved || typeof moved.id !== 'string' || !moved.id || moved.parentFolderId !== destinationId) throw new ExternalMailError('unknown', '移动后的邮件位置无法核对。', true)
    } catch (error) {
      if (error instanceof ExternalMailError && ['auth', 'permission', 'validation'].includes(error.code) && !error.uncertain) throw error
      throw new ExternalMailError('unknown', '邮件移动结果待核对，请先在服务商查看源文件夹与目标文件夹，不要重复操作。', true)
    }
  },
  async send(session, input) {
    const draft = validateDraft(input)
    const body = { message: { subject: draft.subject, body: { contentType: 'Text', content: draft.body }, toRecipients: draft.to.map(address => ({ emailAddress: { address } })), ccRecipients: draft.cc.map(address => ({ emailAddress: { address } })), bccRecipients: draft.bcc.map(address => ({ emailAddress: { address } })) }, saveToSentItems: true }
    try { await graph(session, 'me/sendMail', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, true, 202); return { accepted: true } }
    catch (error) {
      if (error instanceof ExternalMailError && ['permission', 'auth', 'protocol', 'validation'].includes(error.code)) throw error
      throw new ExternalMailError('unknown', '微软服务器的发送结果不明，请先检查“已发送邮件”，不要直接重试。', true)
    }
  },
}
export async function beginMicrosoftAuthorization(clientIdInput: string, readOnly: boolean): Promise<MicrosoftDeviceAuthorization> {
  const clientId = guid(clientIdInput.trim())
  const response = await timedFetch(`${AUTH_BASE}/devicecode`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: clientId, scope: scopes(readOnly) }).toString() })
  let data: any; try { data = await response.json() } catch { throw new ExternalMailError('auth', '无法启动微软授权，请检查 Client ID 和网络。') }
  if (!response.ok || typeof data.device_code !== 'string' || typeof data.user_code !== 'string') throw new ExternalMailError('auth', '无法启动微软授权，请检查应用注册配置。')
  let verification: URL; try { verification = new URL(data.verification_uri || data.verification_url) } catch { throw new ExternalMailError('protocol', '微软授权返回了无效验证地址。') }
  if (verification.protocol !== 'https:' || verification.username || verification.password || (verification.port && verification.port !== '443') || verification.hash || !['microsoft.com', 'microsoftonline.com'].some(domain => verification.hostname === domain || verification.hostname.endsWith('.' + domain))) throw new ExternalMailError('protocol', '微软授权返回了非官方验证地址。')
  const userCode = safe(data.user_code, 64), deviceCode = safe(data.device_code, 8192)
  const expiresIn = Number(data.expires_in), interval = Number(data.interval || 5)
  if (!userCode || !deviceCode || !Number.isFinite(expiresIn) || expiresIn < 1 || expiresIn > 3600 || !Number.isFinite(interval) || interval < 1 || interval > 60) throw new ExternalMailError('protocol', '微软设备授权响应缺少有效代码或时间限制。')
  return { clientId, readOnly, userCode, deviceCode, verificationUri: verification.toString(), expiresAt: clock() + expiresIn * 1000, intervalMs: Math.max(5, interval) * 1000 }
}
export async function completeMicrosoftAuthorization(flow: MicrosoftDeviceAuthorization, options: { isCancelled?: () => boolean; onPending?: () => void } = {}): Promise<ExternalSecret> {
  let interval = flow.intervalMs
  while (clock() < flow.expiresAt) {
    if (options.isCancelled?.()) throw new ExternalMailError('cancelled', '已取消微软授权。')
    await new Promise<void>(resolve => setTimeout(resolve, interval))
    if (options.isCancelled?.()) throw new ExternalMailError('cancelled', '已取消微软授权。')
    if (clock() >= flow.expiresAt) break
    const response = await timedFetch(`${AUTH_BASE}/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: guid(flow.clientId), grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: flow.deviceCode }).toString() })
    if (options.isCancelled?.()) throw new ExternalMailError('cancelled', '已取消微软授权。')
    let data: any; try { data = await response.json() } catch { throw new ExternalMailError('auth', '微软授权响应无效，请重新开始。') }
    if (response.ok && typeof data.access_token === 'string' && data.access_token) return { accessToken: data.access_token, refreshToken: typeof data.refresh_token === 'string' ? data.refresh_token : undefined, expiresAt: clock() + Math.max(60, Number(data.expires_in) || 3600) * 1000, scopes: typeof data.scope === 'string' ? data.scope.split(' ').slice(0, 20) : [] }
    if (data.error === 'authorization_pending') { options.onPending?.(); continue }
    if (data.error === 'slow_down') { interval += 5000; continue }
    if (data.error === 'authorization_declined' || data.error === 'access_denied') throw new ExternalMailError('cancelled', '你已取消微软账户授权。')
    if (data.error === 'expired_token') break
    throw new ExternalMailError('auth', '微软授权失败，请检查应用注册和邮箱权限。')
  }
  throw new ExternalMailError('auth', '微软授权已超时，请重新开始。')
}
