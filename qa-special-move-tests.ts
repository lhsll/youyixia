// Offline protocol regression for explicit archive/trash moves. No live sockets,
// credentials, Keychain, Storage, SMTP, filesystem export or user mail mutation.
import { Script } from 'scripting'
import { Buffer } from 'node:buffer'
import { imapAdapter, __setImapTestHooks } from './external-imap'
import { microsoftAdapter, __setMicrosoftTestHooks } from './external-microsoft'
import { ExternalMailError, ExternalAccount, ProviderSession } from './external-types'
import { validateAccount } from './external-validation'
import { ExternalAccountStore } from './external-store'
import { ExternalMailService } from './external-service'
const checks: string[] = []
function check(value: unknown, name: string) { if (!value) throw new Error('failed: ' + name); checks.push(name) }
function isUnknown(error: unknown) { return error instanceof ExternalMailError && error.uncertain }
function isDefinite(error: unknown) { return error instanceof ExternalMailError && !error.uncertain }
type Scenario = 'ok' | 'gmail-all' | 'generic-all' | 'gmail-no-ext' | 'x-move' | 'plain-list' | 'no-move' | 'no-special' | 'duplicate' | 'noselect' | 'stale' | 'missing-uid' | 'same-folder' | 'guard' | 'move-no' | 'login-caps' | 'login-no-move' | 'login-caps-prose'
class Socket {
  authorized = true; destroyed = false; destroyCalls = 0; writes: string[] = []
  listeners = new Map<string, Array<(...args: any[]) => void>>()
  timers: Array<ReturnType<typeof setTimeout>> = []
  constructor(readonly scenario: Scenario, readonly target: 'archive' | 'trash') {}
  on(name: string, fn: (...args: any[]) => void) { this.listeners.set(name, [...(this.listeners.get(name) || []), fn]); return this }
  emit(name: string, ...args: any[]) { for (const fn of this.listeners.get(name) || []) fn(...args) }
  setTimeout(_ms: number, _fn?: () => void) { return this }
  defer(fn: () => void) { this.timers.push(setTimeout(() => { if (!this.destroyed) fn() }, 0)) }
  send(value: string) { this.emit('data', Buffer.from(value)) }
  write(input: string | Uint8Array, callback?: (error?: Error | null) => void) {
    const value = typeof input === 'string' ? input : Buffer.from(input).toString('utf8'); this.writes.push(value)
    this.defer(() => {
      callback?.(null)
      const tag = /^S\d+/.exec(value)?.[0] || 'S0000'
      if (/ CAPABILITY/.test(value)) this.send(`* CAPABILITY IMAP4rev1${this.scenario === 'gmail-all' ? ' X-GM-EXT-1' : ''}${this.scenario === 'plain-list' ? '' : ' SPECIAL-USE'}${this.scenario === 'no-move' ? '' : this.scenario === 'x-move' ? ' X-MOVE' : ' MOVE'}\r\n${tag} OK capability\r\n`)
      else if (/ LOGIN /.test(value)) this.send(this.scenario === 'login-caps' ? `${tag} OK [CAPABILITY IMAP4rev1 MOVE SPECIAL-USE] login\r\n` : this.scenario === 'login-no-move' ? `${tag} OK [CAPABILITY IMAP4rev1 SPECIAL-USE] login\r\n` : this.scenario === 'login-caps-prose' ? `${tag} OK login text [CAPABILITY IMAP4rev1] is not a response code\r\n` : `${tag} OK login\r\n`)
      else if (/ LIST /.test(value)) {
        const flag = ['gmail-all', 'generic-all', 'gmail-no-ext'].includes(this.scenario) ? '\\All' : this.target === 'archive' ? '\\Archive' : '\\Trash'
        const attrs = this.scenario === 'no-special' ? '\\HasNoChildren' : this.scenario === 'noselect' ? `${flag} \\Noselect` : flag
        const name = this.scenario === 'same-folder' ? 'INBOX' : 'Raw Destination'
        this.send(`* LIST (${attrs}) "/" "${name}"\r\n${this.scenario === 'duplicate' ? `* LIST (${flag}) "/" "Other Destination"\r\n` : ''}${tag} OK list\r\n`)
      } else if (/ SELECT /.test(value)) this.send(`* OK [UIDVALIDITY ${this.scenario === 'stale' ? '6' : '5'}]\r\n${tag} OK selected\r\n`)
      else if (/ UID FETCH /.test(value)) this.send(`${this.scenario === 'missing-uid' ? '' : '* 1 FETCH (UID 7)\r\n'}${tag} OK fetch\r\n`)
      else if (/ UID MOVE /.test(value)) this.send(`${tag} ${this.scenario === 'move-no' ? 'NO refused' : 'OK moved'}\r\n`)
      else this.send(`${tag} BAD unknown fixture command\r\n`)
    }); return true
  }
  destroy() { this.destroyCalls++; if (!this.destroyed) { this.destroyed = true; this.timers.forEach(clearTimeout); this.emit('close') }; return this }
}
function imapSession(readOnly = false): ProviderSession { return { account: validateAccount({ id: 'a'.repeat(32), provider: 'imap', address: 'fixture@example.com', name: 'Offline', imap: { host: 'imap.example.com', port: 993 }, smtp: { host: 'smtp.example.com', port: 465 }, readOnly, createdAt: 1 }), secret: { password: 'offline-only-placeholder' }, saveSecret: () => { throw new Error('unexpected secret save') } } }
async function imap(scenario: Scenario, target: 'archive' | 'trash' = 'trash', readOnly = false) {
  const sockets: Socket[] = []; let error: unknown, success = false, guardCalls = 0, destroyedBeforeCleanup = 0
  const restore = __setImapTestHooks({ tlsConnect: (() => { const socket = new Socket(scenario, target); sockets.push(socket); socket.defer(() => { socket.emit('secureConnect'); socket.send('* OK offline\r\n') }); return socket }) as any, sessionIdleMs: 0 })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([imapAdapter.moveSpecial!(['gmail-all', 'gmail-no-ext'].includes(scenario) ? { ...imapSession(readOnly), account: validateAccount({ ...imapSession(readOnly).account, provider: 'gmail' }), secret: { password: 'abcdefghijklmnop' } } : imapSession(readOnly), 'imap:SU5CT1g', '5:7', target, () => { guardCalls++; if (scenario === 'guard') throw new ExternalMailError('auth', '账户已替换') }), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('fixture deadline')), 4000) })]); success = true
  } catch (e) { error = e }
  finally { if (timer) clearTimeout(timer); destroyedBeforeCleanup = sockets[0]?.destroyCalls || 0; sockets.forEach(socket => socket.destroy()); restore() }
  return { success, error, writes: sockets.flatMap(socket => socket.writes), socketCount: sockets.length, guardCalls, destroyedBeforeCleanup }
}
const graphAccount: ExternalAccount = { id: 'b'.repeat(32), provider: 'microsoft', address: 'fixture@example.com', name: 'Offline', clientId: '12345678-1234-1234-1234-123456789abc', readOnly: false, createdAt: 1 }
function graphSession(readOnly = false): ProviderSession { return { account: { ...graphAccount, readOnly }, secret: { accessToken: 'offline-token' }, saveSecret: () => { throw new Error('unexpected token write') } } }
function response(status: number, data: any) { return { status, ok: status >= 200 && status < 300, headers: { get: () => null }, json: async () => data } }
type GraphCase = 'ok' | 'wrong-source' | 'wrong-target' | 'alias-target' | 'move-network' | 'move-status' | 'move-parent' | 'permission' | 'unauth' | 'guard'
async function graph(scenario: GraphCase, target: 'archive' | 'trash' = 'trash', readOnly = false) {
  const calls: Array<{ url: string; method: string; body?: any }> = []; let success = false, error: unknown, guardCalls = 0
  const restore = __setMicrosoftTestHooks({ fetch: (async (url: any, init: any) => {
    calls.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined })
    check(init.redirect === 'error' && String(url).startsWith('https://graph.microsoft.com/v1.0/'), 'Graph move retains fixed origin and redirect rejection')
    if ((init.method || 'GET') === 'GET' && String(url).includes('/mailFolders/')) return response(200, { id: scenario === 'alias-target' ? 'deleteditems' : scenario === 'wrong-target' ? 'source-id' : 'destination-id' })
    if ((init.method || 'GET') === 'GET') return response(200, { id: 'message/id', parentFolderId: scenario === 'wrong-source' ? 'other-source' : 'source-id' })
    if (scenario === 'move-network') throw new Error('sensitive raw fixture data')
    if (scenario === 'permission') return response(403, {})
    if (scenario === 'unauth') return response(401, {})
    return response(scenario === 'move-status' ? 200 : 201, { id: 'new-message-id', parentFolderId: scenario === 'move-parent' ? 'other-target' : 'destination-id' })
  }) as any })
  try { await microsoftAdapter.moveSpecial!(graphSession(readOnly), 'source-id', 'message/id', target, () => { guardCalls++; if (scenario === 'guard') throw new ExternalMailError('auth', '账户已替换') }); success = true }
  catch (e) { error = e }
  finally { restore() }
  return { success, error, calls, guardCalls }
}
async function main() {
  for (const target of ['archive', 'trash'] as const) {
    const result = await imap('ok', target)
    check(result.success && result.socketCount === 1, `IMAP ${target} succeeds in one isolated connection`)
    check(result.writes.filter(value => / UID MOVE /.test(value)).length === 1 && result.writes.some(value => /UID MOVE 7 "Raw Destination"/.test(value)), `IMAP ${target} moves exact UID to exact special-use raw name`)
    check(result.writes.some(value => /LIST "" "\*" RETURN \(SPECIAL-USE\)/.test(value)), `IMAP ${target} requests declared special-use attributes`)
    check(result.writes.every(value => !/\b(?:EXPUNGE|COPY|STORE)\b/.test(value)), `IMAP ${target} never sends global purge or copy-delete emulation`)
    check(result.guardCalls === 1 && result.destroyedBeforeCleanup === 1, `IMAP ${target} checks live session before write and closes before test cleanup`)
  }
  for (const scenario of ['no-move', 'x-move', 'no-special', 'duplicate', 'noselect', 'stale', 'missing-uid', 'same-folder', 'guard'] as const) {
    const result = await imap(scenario)
    check(!result.success && isDefinite(result.error), `IMAP ${scenario} fails closed before mutation`)
    check(!result.writes.some(value => / UID MOVE /.test(value)), `IMAP ${scenario} issues zero move commands`)
    check(result.destroyedBeforeCleanup === 1, `IMAP ${scenario} closes its isolated connection`)
  }
  const gmail = await imap('gmail-all', 'archive')
  check(gmail.success && gmail.writes.some(value => /UID MOVE 7/.test(value)), 'explicit Gmail X-GM-EXT-1 may archive to its declared All Mail folder')
  for (const scenario of ['generic-all', 'gmail-no-ext'] as const) { const result = await imap(scenario, 'archive'); check(!result.success && !result.writes.some(value => /UID MOVE/.test(value)), `${scenario} cannot mistake a virtual All folder for an archive`) }
  const plainList = await imap('plain-list')
  check(plainList.success && plainList.writes.some(value => /LIST \"\" \"\*\"\r\n/.test(value)), 'IMAP accepts explicit special-use attributes on plain LIST without requiring a SPECIAL-USE capability')
  const loginCaps = await imap('login-caps', 'archive')
  check(loginCaps.success && loginCaps.writes.filter(value => / CAPABILITY/.test(value)).length === 1, 'IMAP reuses the post-auth CAPABILITY response code instead of issuing a second command')
  check(loginCaps.writes.some(value => /LIST "" "\*" RETURN \(SPECIAL-USE\)/.test(value)), 'post-auth CAPABILITY still gates the special-use LIST request')
  const loginNoMove = await imap('login-no-move')
  check(!loginNoMove.success && !loginNoMove.writes.some(value => / UID MOVE /.test(value)), 'post-auth capability without MOVE overrides pre-auth MOVE and refuses writes')
  check(loginNoMove.writes.filter(value => / CAPABILITY/.test(value)).length === 1, 'definitive post-auth no-MOVE needs no redundant capability request')
  const capsProse = await imap('login-caps-prose')
  check(capsProse.success && capsProse.writes.filter(value => / CAPABILITY/.test(value)).length === 2, 'CAPABILITY text outside response-code position is ignored and safely queried again')
  const refused = await imap('move-no')
  check(isUnknown(refused.error) && refused.writes.filter(value => / UID MOVE /.test(value)).length === 1, 'IMAP move failure remains uncertain and is never automatically retried')
  const ro = await imap('ok', 'trash', true)
  check(!ro.success && ro.socketCount === 0, 'IMAP read-only move opens no socket')
  for (const target of ['archive', 'trash'] as const) {
    const result = await graph('ok', target)
    const post = result.calls.find(call => call.method === 'POST')
    check(result.success && result.calls.length === 3 && result.guardCalls === 1, `Graph ${target} resolves target checks source then moves once`)
    check(result.calls[0].url.includes(`/mailFolders/${target === 'trash' ? 'deleteditems' : 'archive'}?`), `Graph ${target} uses documented well-known target only to resolve opaque id`)
    check(post?.url.endsWith('/me/messages/message%2Fid/move') && post.body.destinationId === 'destination-id', `Graph ${target} preserves opaque message id and moves to actual target id`)
  }
  for (const scenario of ['wrong-source', 'wrong-target', 'alias-target', 'guard'] as const) {
    const result = await graph(scenario)
    check(!result.success && isDefinite(result.error) && !result.calls.some(call => call.method === 'POST'), `Graph ${scenario} prevents mutation`)
  }
  for (const scenario of ['move-network', 'move-status', 'move-parent'] as const) {
    const result = await graph(scenario)
    check(isUnknown(result.error) && result.calls.filter(call => call.method === 'POST').length === 1, `Graph ${scenario} is uncertain without automatic write retry`)
    check(result.error instanceof Error && !result.error.message.includes('sensitive'), `Graph ${scenario} never exposes raw response errors`)
  }
  for (const scenario of ['permission', 'unauth'] as const) { const result = await graph(scenario); check(isDefinite(result.error) && result.calls.filter(call => call.method === 'POST').length === 1, `Graph ${scenario} fails once with no refresh/retry of write`) }
  const graphRo = await graph('ok', 'trash', true)
  check(!graphRo.success && graphRo.calls.length === 0, 'Graph read-only move issues no requests')
  for (const stage of ['before', 'after'] as const) {
    let raw: string | null = null, mutations = 0
    const store = new ExternalAccountStore({ get: () => raw, set: (_key, value) => { raw = value; return true } })
    const saved = store.save(imapSession().account, { password: 'offline-secret' })
    const adapter = { ...imapAdapter, moveSpecial: async (_session: ProviderSession, _folder: string, _id: string, _target: 'archive' | 'trash', guard?: () => void) => { if (stage === 'before') store.remove(saved.id); guard?.(); mutations++; if (stage === 'after') store.remove(saved.id) } }
    const service = new ExternalMailService(store, { imap: adapter, microsoft: microsoftAdapter })
    let error: unknown
    try { await service.moveSpecial(saved.id, 'imap:SU5CT1g', '5:7', 'trash') } catch (e) { error = e }
    check(error instanceof ExternalMailError && error.uncertain === (stage === 'after'), `service ${stage} credential change has correct write certainty`)
    check(mutations === (stage === 'after' ? 1 : 0), `service ${stage} credential change cannot bypass the before-write guard`)
  }
  for (const mismatch of [false, true]) {
    let raw: string | null = null
    const store = new ExternalAccountStore({ get: () => raw, set: (_key, value) => { raw = value; return true } })
    const saved = store.save(imapSession().account, { password: 'offline-secret' })
    let flagWrites = 0
    const adapter = { ...imapAdapter, flags: async () => { flagWrites++ }, get: async () => { if (!mismatch) throw new ExternalMailError('protocol', '回读失败'); return { id: '5:7', folderId: 'imap:SU5CT1g', fromAddress: 'sender@example.com', subject: '', isRead: false, isFlagged: false, hasAttachments: false } } }
    const service = new ExternalMailService(store, { imap: adapter, microsoft: microsoftAdapter })
    let error: unknown
    try { await service.flags(saved.id, 'imap:SU5CT1g', '5:7', { isRead: true }) } catch (e) { error = e }
    check(isUnknown(error) && flagWrites === 1, `flag write with ${mismatch ? 'mismatched' : 'failed'} readback stays uncertain without retry`)
  }
  Script.exit({ suite: 'special-use-moves', passed: checks.length, checks, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, smtpSends: 0 })
}
main()
