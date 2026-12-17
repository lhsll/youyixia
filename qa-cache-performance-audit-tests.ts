// Offline performance audit. Native IN-MEMORY SQLite only, wrapped by a
// synthetic in-memory harness that counts statements/transactions/decryptions
// and can pause one specific statement. No disk, Keychain, Storage or network.
import { Script } from 'scripting'
import { EncryptedMailCache, MailCacheError, CacheKind, CachePolicy } from './encrypted-mail-cache'
import { __installMailCacheForTests, cachedValue, cacheValue, cacheGeneration, invalidateLocalScope, cachedExternalHeaderIds, applyExternalCacheRemovals } from './mail-cache-bridge'
import { ExternalAccountStore } from './external-store'
import { ExternalMailService } from './external-service'
import { imapAdapter } from './external-imap'
import { externalUnified } from './aggregate-inbox'
import { ExternalAdapter, ExternalMessage } from './external-types'

const checks: string[] = []
const metrics: Record<string, unknown> = {}
const DAY = 86400000
const enc = (value: string): Data => { const result = Data.fromRawString(value); if (!result) throw new Error('synthetic encoding failed'); return result }
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

interface Hook { match: (sql: string) => boolean; hit: () => void; wait: Promise<void>; used: boolean }
/** A JS-boundary recorder in front of a native in-memory SQLite connection. */
class SyntheticDatabase {
  readonly reads: string[] = []
  readonly executions: string[] = []
  readonly transactions: string[][] = []
  transactionCount = 0
  activeTransactions = 0
  maxActiveTransactions = 0
  breakNextTransaction = false
  private hooks: Hook[] = []
  constructor(readonly inner: SQLite.Database, readonly label: string) {}
  gate(match: (sql: string) => boolean) {
    let release!: () => void
    const wait = new Promise<void>(resolve => { release = resolve })
    let reached!: () => void
    const hit = new Promise<void>(resolve => { reached = resolve })
    this.hooks.push({ match, hit: reached, wait, used: false })
    return { hit, release }
  }
  reset() {
    this.reads.length = 0; this.executions.length = 0; this.transactions.length = 0
    this.transactionCount = 0; this.activeTransactions = 0; this.maxActiveTransactions = 0
  }
  private async before(sql: string) {
    const hook = this.hooks.find(item => !item.used && item.match(sql))
    if (!hook) return
    hook.used = true; hook.hit(); await hook.wait
  }
  async execute(sql: string, args?: SQLite.Arguments) { this.executions.push(sql); await this.before(sql); return this.inner.execute(sql, args) }
  async fetchAll<T>(sql: string, args?: SQLite.Arguments) { this.reads.push(sql); await this.before(sql); return this.inner.fetchAll<T>(sql, args) }
  async fetchOne<T>(sql: string, args?: SQLite.Arguments) { this.reads.push(sql); await this.before(sql); return this.inner.fetchOne<T>(sql, args) }
  async transaction(steps: SQLite.TransactionStep[], options?: { kind?: 'deferred' | 'immediate' | 'exclusive' }) {
    this.transactionCount++
    this.transactions.push(steps.map(step => step.sql))
    await this.before(steps.map(step => step.sql).join('\n'))
    const run = this.breakNextTransaction
      ? [...steps, { sql: 'INSERT INTO mail_cache(scope,id,kind,payload,bytes,accessed,identity,received,is_read,is_flagged,meta_ready) VALUES(NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL)' }]
      : steps
    this.breakNextTransaction = false
    this.activeTransactions++
    if (this.activeTransactions > this.maxActiveTransactions) this.maxActiveTransactions = this.activeTransactions
    try { return await this.inner.transaction(run, options) } finally { this.activeTransactions-- }
  }
}

interface Counters { decrypt: number; sealIdentity: number; openIdentity: number }
interface Env { cache: EncryptedMailCache; db: SyntheticDatabase; fts: SyntheticDatabase; raw: SQLite.Database; counters: Counters }

/** TS `private` is erased at runtime; counting these gives exact crypto work. */
function instrument(cache: EncryptedMailCache): Counters {
  const counters: Counters = { decrypt: 0, sealIdentity: 0, openIdentity: 0 }
  const target = cache as any
  const decrypt = target.decrypt.bind(cache)
  target.decrypt = (...args: any[]) => { counters.decrypt++; return decrypt(...args) }
  const seal = target.sealIdentity.bind(cache)
  target.sealIdentity = (...args: any[]) => { counters.sealIdentity++; return seal(...args) }
  const open = target.openIdentity.bind(cache)
  target.openIdentity = (...args: any[]) => { counters.openIdentity++; return open(...args) }
  return counters
}

async function raceValue<T>(promise: Promise<T>, ms: number): Promise<{ done: boolean; value?: T }> {
  return Promise.race([
    promise.then(value => ({ done: true, value })),
    new Promise<{ done: boolean }>(resolve => { setTimeout(() => resolve({ done: false }), ms) }),
  ])
}
async function isPending(promise: Promise<unknown>, ms = 150): Promise<boolean> {
  let settled = false
  void promise.then(() => { settled = true }, () => { settled = true })
  await delay(ms)
  return !settled
}

async function main() {
  const ok = (value: unknown, label: string) => { if (!value) throw new Error(label); checks.push(label) }
  const suffix = String(Date.now())
  let now = Date.parse('2026-12-01T00:00:00Z')
  const day = (offset: number) => new Date(now - offset * DAY).toISOString()

  const makeEnv = (name: string, policy: CachePolicy, clock: () => number = () => now): Env => {
    const raw = SQLite.openInMemory('audit-' + name + '-' + suffix)
    const ftsRaw = SQLite.openInMemory('audit-' + name + '-fts-' + suffix)
    const db = new SyntheticDatabase(raw, name)
    const fts = new SyntheticDatabase(ftsRaw, name + '-fts')
    const cache = new EncryptedMailCache(db as unknown as SQLite.Database, fts as unknown as SQLite.Database, Crypto.generateSymmetricKey(256), policy, clock)
    return { cache, db, fts, raw, counters: instrument(cache) }
  }
  const sum = async (env: Env) => (await env.raw.fetchOne<{ used: number }>('SELECT COALESCE(SUM(bytes),0) AS used FROM mail_cache')).used
  const rows = async (env: Env) => (await env.raw.fetchOne<{ count: number }>('SELECT COUNT(*) AS count FROM mail_cache')).count
  const usedMatches = async (env: Env) => (env.cache as any).usedBytes === await sum(env)
  const header = (index: number, receivedAt: string, extra: Record<string, unknown> = {}) => ({
    key: 'k' + index, subject: 'Subject ' + index, fromAddress: 'sender' + index + '@example.test',
    snippet: 'snippet ' + index, receivedAt, isRead: false, isFlagged: false, ...extra,
  })

  // ── A. putMany atomicity and usedBytes ──────────────────────────────────
  const A = makeEnv('a', { maxBytes: 4 * 1024 * 1024, bodyDays: 30 })
  await A.cache.initialize()
  ok(await usedMatches(A), 'A: fresh usedBytes equals SQL SUM')

  const headers = Array.from({ length: 30 }, (_, i) => ({ id: 'h' + i, kind: 'header' as CacheKind, value: header(i, day(1)), meta: {} }))
  const bodies = Array.from({ length: 30 }, (_, i) => ({ id: 'h' + i, kind: 'body' as CacheKind, value: { bodyText: 'body ' + i }, meta: { receivedAt: day(1) } }))
  const expired = Array.from({ length: 5 }, (_, i) => ({ id: 'x' + i, kind: 'body' as CacheKind, value: { bodyText: 'expired ' + i }, meta: { receivedAt: day(120) } }))
  A.db.reset()
  await A.cache.putMany('alpha', [...headers, ...bodies, ...expired])
  ok(A.db.transactionCount === 1, 'A: mixed 65-entry batch commits in exactly one transaction')
  ok(!await A.cache.get('alpha', 'x0', 'body'), 'A: expired body entries are never inserted')
  ok(await usedMatches(A), 'A: usedBytes matches SQL after a mixed batch')

  let beforeSum = await sum(A)
  A.db.reset()
  await A.cache.putMany('alpha', [
    ...headers.slice(0, 20).map(entry => ({ ...entry, value: { ...(entry.value as any), subject: 'changed ' + entry.id } })),
    ...Array.from({ length: 10 }, (_, i) => ({ id: 'n' + i, kind: 'body' as CacheKind, value: { bodyText: 'new ' + i }, meta: { receivedAt: day(0) } })),
  ])
  ok(A.db.transactionCount === 1, 'A: replacement batch commits in exactly one transaction')
  ok(await sum(A) > beforeSum && await usedMatches(A), 'A: replacement applies a positive delta and stays exact')

  A.db.reset()
  await A.cache.putMany('alpha', Array.from({ length: 5 }, (_, i) => ({ id: 'h' + i, kind: 'body' as CacheKind, value: { bodyText: 'expired' }, meta: { receivedAt: day(90) } })))
  ok(!await A.cache.get('alpha', 'h0', 'body'), 'A: an expired replacement deletes the old body')
  ok(A.db.transactionCount === 1 && await usedMatches(A), 'A: delete-by-expiry applies a negative delta in one transaction')

  A.db.reset()
  const beforeFailureRows = await rows(A), beforeFailureSum = await sum(A)
  A.db.breakNextTransaction = true
  let failed = false
  try { await A.cache.putMany('alpha', [{ id: 'fail', kind: 'header', value: header(999, day(0)), meta: {} }]) }
  catch (error) { failed = error instanceof MailCacheError && error.code === 'capacity' }
  ok(failed, 'A: a failed transaction surfaces as a capacity error')
  ok(await rows(A) === beforeFailureRows && await sum(A) === beforeFailureSum, 'A: a failed transaction rolls back every row')
  ok((A.cache as any).usedBytes === undefined, 'A: a failed transaction discards cached usedBytes')
  await (A.cache as any).used()
  ok(await usedMatches(A), 'A: usedBytes recomputes exactly from SQL after failure')
  await A.cache.put('alpha', 'after-fail', 'header', header(1000, day(0)))
  ok(await usedMatches(A), 'A: writes resume with exact accounting after failure')

  A.db.reset()
  beforeSum = await sum(A)
  let capacity = false
  try { await A.cache.putMany('alpha', [{ id: 'huge', kind: 'header', value: { subject: 'x'.repeat(5 * 1024 * 1024) }, meta: {} }]) }
  catch (error) { capacity = error instanceof MailCacheError && error.code === 'capacity' }
  ok(capacity, 'A: an impossible header batch is rejected')
  ok(A.db.transactionCount === 0 && await sum(A) === beforeSum, 'A: capacity rejection happens before any transaction or eviction')
  ok(await usedMatches(A), 'A: capacity rejection leaves usedBytes exact')

  for (let i = 0; i < 20; i++) await A.cache.putMany('alpha', [{ id: 'h' + (i % 20), kind: 'header', value: header(i, day(0)), meta: {} }])
  ok(await usedMatches(A), 'A: 20 repeated replacement batches produce no usedBytes drift')
  await A.cache.flushAccesses()

  // ── B. deferred LRU touches ─────────────────────────────────────────────
  const C = makeEnv('c', { maxBytes: 2 * 1024 * 1024, bodyDays: 30 })
  await C.cache.initialize()
  await C.cache.putMany('gamma', [
    ...Array.from({ length: 20 }, (_, i) => ({ id: 't' + i, kind: 'header' as CacheKind, value: header(i, day(1)), meta: {} })),
    ...Array.from({ length: 20 }, (_, i) => ({ id: 't' + i, kind: 'attachment' as CacheKind, value: { base64: 'A'.repeat(2000) }, meta: { receivedAt: day(1) } })),
  ])
  await C.cache.search(['gamma'], 'snippet')
  C.db.reset(); C.counters.decrypt = 0
  for (let i = 0; i < 20; i++) await C.cache.get('gamma', 't' + i, 'attachment')
  ok(C.db.transactionCount === 0, 'B: 20 reads write no access time synchronously')
  ok((C.cache as any).touches.size === 20, 'B: 20 reads queue 20 deferred touches')
  const sampleTouch = [...(C.cache as any).touches.values()][0].row
  ok(Object.keys(sampleTouch).sort().join(',') === 'id,kind,scope', 'B: deferred touches retain only locator fields, not ciphertext')
  ok(C.counters.decrypt === 20 && C.counters.openIdentity === 0, 'B: each LRU read decrypts exactly one payload')
  const ftsDeletesBefore = C.fts.executions.filter(sql => sql.includes('DELETE FROM mail_fts')).length
  C.db.reset()
  await C.cache.flushAccesses()
  ok(C.db.transactionCount === 1, 'B: 20 deferred touches coalesce into one transaction')
  ok(C.db.transactions[0].filter(sql => sql.startsWith('UPDATE mail_cache SET accessed')).length === 20, 'B: one UPDATE per touched row')
  ok((C.cache as any).touches.size === 0, 'B: flushed touches are released')
  ok(C.fts.executions.filter(sql => sql.includes('DELETE FROM mail_fts')).length === ftsDeletesBefore, 'B: access-time flush does not invalidate the FTS index')
  const accessed = await C.raw.fetchAll<any>('SELECT accessed FROM mail_cache WHERE kind=?', ['attachment'])
  ok(accessed.every(row => row.accessed === now), 'B: flushed access times are persisted')

  for (let i = 0; i < 5; i++) await C.cache.get('gamma', 't0', 'header')
  ok((C.cache as any).touches.size === 1, 'B: repeated reads of one row coalesce to one touch')
  C.db.reset()
  await C.cache.flushAccesses()
  ok(C.db.transactionCount === 1 && C.db.transactions[0].length === 1, 'B: repeated reads flush one UPDATE')

  const T = makeEnv('touch-cap', { maxBytes: 65536, bodyDays: 30 })
  await T.cache.initialize()
  let syntheticFlushes = 0
  ;(T.cache as any).flushAccesses = async () => { syntheticFlushes++ }
  for (let i = 0; i < 2100; i++) (T.cache as any).touch({ scope: 'hashed-scope', id: 'hashed-id-' + i, kind: 'header' })
  ok((T.cache as any).touches.size === 2048, 'B: the deferred touch map is hard-capped at 2048 entries')
  ok(syntheticFlushes === 1, 'B: one synchronous burst schedules exactly one coalesced flush')
  if ((T.cache as any).touchTimer !== undefined) { clearTimeout((T.cache as any).touchTimer); (T.cache as any).touchTimer = undefined }
  ;(T.cache as any).touches.clear(); (T.cache as any).accessFlushQueued = false

  let smallNow = Date.parse('2026-12-01T00:00:00Z')
  const B = makeEnv('b', { maxBytes: 65536, bodyDays: 30 }, () => smallNow)
  await B.cache.initialize()
  await B.cache.put('beta', 'head', 'header', header(1, day(1)))
  await B.cache.put('beta', 'body', 'body', { bodyText: 'b'.repeat(2000) }, { isFlagged: true })
  for (const [name, filler] of [['old', 'a'], ['new', 'b']]) { smallNow++; await B.cache.put('beta', name, 'attachment', { base64: filler.repeat(12000) }) }
  B.db.reset()
  smallNow++
  await B.cache.get('beta', 'old', 'attachment')
  ok(B.db.transactionCount === 0, 'B: an LRU read near capacity still defers its touch')
  smallNow++
  await B.cache.put('beta', 'third', 'attachment', { base64: 'c'.repeat(12000) })
  ok(!!await B.cache.get('beta', 'old', 'attachment') && !!await B.cache.get('beta', 'third', 'attachment'), 'B: eviction honors the unflushed access time')
  ok(!await B.cache.get('beta', 'new', 'attachment'), 'B: the older attachment is the eviction victim')
  ok(await usedMatches(B), 'B: eviction keeps usedBytes exact')
  ok(B.db.transactions.flat().every(sql => !sql.startsWith('UPDATE mail_cache SET accessed')), 'B: eviction never needed a synchronous access-time write')
  await B.cache.flushAccesses()

  // ── C. reads/writes are not serialized behind list, search or page put ──
  const D = makeEnv('d', { maxBytes: 16 * 1024 * 1024, bodyDays: 30 })
  await D.cache.initialize()
  const many = Array.from({ length: 600 }, (_, i) => i)
  for (const chunk of [many.slice(0, 300), many.slice(300)]) {
    await D.cache.putMany('delta', chunk.map(i => ({ id: 'h' + i, kind: 'header' as CacheKind, value: header(i, day(i % 20)), meta: {} })))
    await D.cache.putMany('delta', chunk.map(i => ({ id: 'h' + i, kind: 'body' as CacheKind, value: { bodyText: 'body ' + i }, meta: { receivedAt: day(i % 20) } })))
  }
  await D.cache.search(['delta'], 'snippet')

  D.db.reset()
  const listGate = D.db.gate(sql => sql.includes('WHERE kind=? AND scope IN'))
  const listing = D.cache.list<any>(['delta'], 'header', 2000)
  await listGate.hit
  const listRead = await raceValue(D.cache.get<any>('delta', 'h1', 'body'), 900)
  ok(listRead.done && listRead.value?.bodyText === 'body 1', 'C: a body read completes while a full header list is paused')
  const listWrite = await raceValue(D.cache.put('delta', 'h1', 'body', { bodyText: 'updated 1' }, { receivedAt: day(0) }), 900)
  ok(listWrite.done, 'C: a body write completes while a full header list is paused')
  listGate.release()
  ok((await listing).length === 600, 'C: the paused list still returns its complete page')

  await D.cache.flushAccesses()
  D.db.reset(); D.fts.reset()
  const searchGate = D.fts.gate(sql => sql.includes('mail_fts MATCH'))
  const searching = D.cache.search<any>(['delta'], 'snippet')
  await searchGate.hit
  const queryRead = await raceValue(D.cache.get<any>('delta', 'h2', 'body'), 900)
  ok(queryRead.done, 'C: a body read completes while the FTS query is paused')
  const queryWrite = await raceValue(D.cache.put('delta', 'h2', 'body', { bodyText: 'updated 2' }, { receivedAt: day(0) }), 900)
  ok(queryWrite.done, 'C: a body write completes while the FTS query is paused')
  searchGate.release()
  const staleHits = await searching
  ok(staleHits.length === 0, 'C: a write during a query discards the now-stale result instead of showing it')
  const recoveredQuery = await D.cache.search<any>(['delta'], 'snippet')
  ok(recoveredQuery.length > 0, 'C: the next query rebuilds and returns matches')
  metrics.queryConcurrency = { readDone: queryRead.done, writeDone: queryWrite.done, staleHits: staleHits.length, recovered: recoveredQuery.length }

  await D.cache.flushAccesses()
  D.db.reset()
  const putGate = D.db.gate(sql => sql.includes('INSERT OR REPLACE INTO mail_cache'))
  const firstPut = D.cache.putMany('delta', [{ id: 'p1', kind: 'header', value: header(1, day(0)), meta: {} }])
  await putGate.hit
  const putRead = await raceValue(D.cache.get<any>('delta', 'h3', 'body'), 900)
  ok(putRead.done, 'C: a body read completes while a page write transaction is paused')
  const secondPut = D.cache.putMany('delta', [{ id: 'p2', kind: 'header', value: header(2, day(0)), meta: {} }])
  ok(await isPending(secondPut, 150) && D.db.transactionCount === 1, 'C: a second writer waits behind the paused page transaction')
  putGate.release()
  await Promise.all([firstPut, secondPut])
  ok(D.db.maxActiveTransactions === 1, 'C: cache write transactions never overlap')
  ok(D.db.transactionCount === 2, 'C: both queued page writes commit after release')

  D.db.reset()
  const firstOfMany = D.cache.list<any>(['delta'], 'header', 2000)
  const duringList = await raceValue(D.cache.get<any>('delta', 'h4', 'body'), 900)
  const listFinished = await raceValue(firstOfMany, 5000)
  ok(duringList.done, 'C: a body read completes during a real 600-row list')
  ok(listFinished.done && listFinished.value!.length >= 600, 'C: the 600-row list finishes independently')
  await D.cache.flushAccesses()

  // ── D. FTS rebuild and clearAll concurrency ─────────────────────────────
  const E = makeEnv('e', { maxBytes: 8 * 1024 * 1024, bodyDays: 30 })
  await E.cache.initialize()
  await E.cache.putMany('epsilon', Array.from({ length: 300 }, (_, i) => ({ id: 'h' + i, kind: 'header' as CacheKind, value: header(i, day(1)), meta: {} })))
  await E.cache.putMany('epsilon', Array.from({ length: 300 }, (_, i) => ({ id: 'h' + i, kind: 'body' as CacheKind, value: { bodyText: 'body ' + i }, meta: { receivedAt: day(1) } })))
  E.counters.decrypt = 0
  await E.cache.search(['epsilon'], 'snippet')
  metrics.firstSearchDecrypts = E.counters.decrypt
  ok(E.counters.decrypt >= 600, 'D: the first FTS search decrypts every retained header and body')
  await E.cache.put('epsilon', 'invalidate', 'header', header(999, day(0)))
  E.db.reset(); E.counters.decrypt = 0
  const buildGate = E.db.gate(sql => sql.includes("FROM mail_cache WHERE kind=?") && sql.includes("'' AS payload"))
  const rebuilding = E.cache.search<any>(['epsilon'], 'snippet')
  await buildGate.hit
  const rebuildWrite = await raceValue(E.cache.put('epsilon', 'z', 'body', { bodyText: 'z' }, { receivedAt: day(0) }), 900)
  ok(rebuildWrite.done, 'D: a write completes while the FTS index rebuild is paused')
  buildGate.release()
  const abortedRebuild = await rebuilding
  ok(abortedRebuild.length === 0, 'D: a write during rebuild discards the stale index result')
  metrics.abortedRebuildDecrypts = E.counters.decrypt
  E.counters.decrypt = 0
  const recoveredRebuild = await E.cache.search<any>(['epsilon'], 'snippet')
  ok(recoveredRebuild.length > 0, 'D: the next search rebuilds a complete index')
  metrics.rebuildSearchDecrypts = E.counters.decrypt
  ok(E.counters.decrypt >= 600, 'D: a rebuild after invalidation decrypts every retained header and body (audited cost)')

  E.fts.reset()
  const matchGate = E.fts.gate(sql => sql.includes('mail_fts MATCH'))
  const searchingWhileClearing = E.cache.search<any>(['epsilon'], 'snippet')
  await matchGate.hit
  const clearing = E.cache.clearAll()
  ok(await isPending(clearing, 200), 'D: global clear waits for an in-flight FTS query')
  matchGate.release()
  await searchingWhileClearing
  await clearing
  ok((await E.cache.stats()).payloadBytes === 0, 'D: clearAll empties the encrypted rows')
  ok((await E.fts.inner.fetchOne<{ count: number }>('SELECT COUNT(*) AS count FROM mail_fts')).count === 0, 'D: clearAll empties the in-memory FTS table')
  ok((await E.cache.search(['epsilon'], 'snippet')).length === 0, 'D: search after clear returns no stale rows')
  await E.cache.flushAccesses()

  // ── E. legacy schema migration ──────────────────────────────────────────
  const legacyRaw = SQLite.openInMemory('audit-legacy-' + suffix)
  const legacyFtsRaw = SQLite.openInMemory('audit-legacy-fts-' + suffix)
  const legacyKey = Crypto.generateSymmetricKey(256)
  await legacyRaw.execute('CREATE TABLE mail_cache (scope TEXT NOT NULL,id TEXT NOT NULL,kind TEXT NOT NULL,payload TEXT NOT NULL,bytes INTEGER NOT NULL,accessed REAL NOT NULL,PRIMARY KEY(scope,id,kind))')
  const legacyScope = 'legacy-scope'
  const legacyPayload = (id: string, kind: CacheKind, value: any, meta: any) => {
    const scopeHash = Crypto.hmacSHA256(enc('scope:' + legacyScope), legacyKey).toHexString()
    const idHash = Crypto.hmacSHA256(enc('id:' + JSON.stringify([legacyScope, id])), legacyKey).toHexString()
    const sealed = Crypto.encryptAESGCM(enc(JSON.stringify({ v: 1, scope: legacyScope, id, value, meta })), legacyKey, { aad: enc(JSON.stringify(['seek-cache-v1', scopeHash, idHash, kind])) })
    if (!sealed) throw new Error('legacy fixture encryption failed')
    return { scope: scopeHash, id: idHash, payload: sealed.toBase64String() }
  }
  const legacySteps: SQLite.TransactionStep[] = []
  for (let i = 0; i < 150; i++) {
    const isHeader = i < 100, id = 'h' + (isHeader ? i : i - 100)
    const value = isHeader ? header(i, day(1), { isRead: i % 2 === 0 }) : { bodyText: 'legacy body ' + i }
    const meta = isHeader ? {} : { receivedAt: day(1), isRead: false, isFlagged: false }
    const sealed = legacyPayload(id, isHeader ? 'header' : 'body', value, meta)
    legacySteps.push({ sql: 'INSERT INTO mail_cache(scope,id,kind,payload,bytes,accessed) VALUES(?,?,?,?,?,?)', args: [sealed.scope, sealed.id, isHeader ? 'header' : 'body', sealed.payload, sealed.payload.length + 256, now] })
  }
  await legacyRaw.transaction(legacySteps)
  const legacyDb = new SyntheticDatabase(legacyRaw, 'legacy')
  const legacyFts = new SyntheticDatabase(legacyFtsRaw, 'legacy-fts')
  const legacyCache = new EncryptedMailCache(legacyDb as unknown as SQLite.Database, legacyFts as unknown as SQLite.Database, legacyKey, { maxBytes: 8 * 1024 * 1024, bodyDays: 30 }, () => now)
  const legacyCounters = instrument(legacyCache)
  await legacyCache.initialize()
  ok(legacyCounters.decrypt === 150, 'E: migration decrypts each legacy payload exactly once')
  ok(legacyDb.transactionCount === 2, 'E: 150 legacy rows migrate in two bounded transactions')
  ok(legacyDb.transactions[0].length === 100 && legacyDb.transactions[1].length === 50, 'E: migration batch bound is 100 rows')
  const migrated = await legacyRaw.fetchAll<any>('SELECT * FROM mail_cache')
  ok(migrated.every(row => row.meta_ready === 1 && typeof row.identity === 'string' && row.identity.length > 0), 'E: migration seals identity and marks every row ready')
  ok(migrated.filter(row => row.kind === 'header').every(row => row.received === Date.parse(day(1))), 'E: migration derives indexed timestamps from the header')
  ok(migrated.filter(row => row.kind === 'header' && row.is_read === 1).length === 50, 'E: migration derives indexed read flags from the header')
  ok(migrated.every(row => row.bytes === row.payload.length + row.identity.length + 256), 'E: migration adds the identity size exactly once')
  ok(await usedMatches({ cache: legacyCache, db: legacyDb, fts: legacyFts, raw: legacyRaw, counters: legacyCounters }), 'E: migration leaves usedBytes equal to SQL SUM')
  const idlePlan = await legacyRaw.fetchAll<any>('EXPLAIN QUERY PLAN SELECT * FROM mail_cache WHERE meta_ready=0 LIMIT 100')
  metrics.idleMigrationPlan = idlePlan
  ok(idlePlan.some((row: any) => String(row.detail).includes('mail_cache_pending_meta')), 'E: idle migration uses the partial pending-meta index')

  const againDb = new SyntheticDatabase(legacyRaw, 'legacy-again')
  const againCache = new EncryptedMailCache(againDb as unknown as SQLite.Database, legacyFtsRaw, legacyKey, { maxBytes: 8 * 1024 * 1024, bodyDays: 30 }, () => now)
  const againCounters = instrument(againCache)
  await againCache.initialize()
  ok(againCounters.decrypt === 0, 'E: a second startup never re-decrypts migrated rows')
  ok(againDb.transactionCount === 0, 'E: a second startup runs no migration transaction')

  const noIdentity = legacyPayload('noid', 'header', { subject: 'legacy no identity', receivedAt: day(0), isRead: false, isFlagged: false }, {})
  await legacyRaw.execute('INSERT INTO mail_cache(scope,id,kind,payload,bytes,accessed,received,is_read,is_flagged,meta_ready) VALUES(?,?,?,?,?,?,?,?,?,1)', [noIdentity.scope, noIdentity.id, 'header', noIdentity.payload, noIdentity.payload.length + 256, now, Date.parse(day(0)), 0, 0])
  // Legacy/interrupted writers may lack a locator while the payload is intact.
  // identityFor() must load only that row and recover; corrupt rows stay closed.
  const rawNoIdentity = await legacyRaw.fetchOne<any>('SELECT * FROM mail_cache WHERE identity IS NULL')
  let fullRowOpens = false
  try { fullRowOpens = (legacyCache as any).decrypt(rawNoIdentity).id === 'noid' } catch {}
  ok(fullRowOpens, 'E: the identity-less row payload itself is valid when fully loaded')

  legacyCounters.decrypt = 0; legacyCounters.openIdentity = 0
  const recoveredIds = await legacyCache.listIds(legacyScope, 'header')
  ok(recoveredIds.includes('noid') && recoveredIds.length === 101, 'E: a valid identity-less header recovers in listIds')
  ok(legacyCounters.decrypt === 1, 'E: recovery decrypts exactly one payload for the missing locator')
  ok(legacyCounters.openIdentity === 101, 'E: normal rows still open locators without reading payloads')

  __installMailCacheForTests(legacyCache)
  legacyCounters.decrypt = 0; legacyCounters.openIdentity = 0
  const targetedRemoval = await applyExternalCacheRemovals(legacyScope, 'imap:FOLDER', ['anything'])
  ok(targetedRemoval, 'E: a targeted tombstone still uses direct IDs for header rows')
  ok(legacyCounters.openIdentity === 0 && legacyCounters.decrypt === 0, 'E: direct-ID cleanup skips header locators entirely')

  legacyCounters.decrypt = 0; legacyCounters.openIdentity = 0
  await legacyCache.deleteMatching(legacyScope, () => false, ['noid'])
  ok((await legacyRaw.fetchOne<{ count: number }>('SELECT COUNT(*) AS count FROM mail_cache WHERE identity IS NULL')).count === 0, 'E: a direct-ID header is deleted without its identity')
  ok(legacyCounters.openIdentity === 0, 'E: direct header deletion never opens a locator')

  const attachmentId = 'attachment:["imap:FOLDER","m1"]:0'
  const badAttachment = legacyPayload(attachmentId, 'attachment', { base64: 'AQI=' }, {})
  await legacyRaw.execute('INSERT INTO mail_cache(scope,id,kind,payload,bytes,accessed,received,is_read,is_flagged,meta_ready) VALUES(?,?,?,?,?,?,?,?,?,1)', [badAttachment.scope, badAttachment.id, 'attachment', badAttachment.payload, badAttachment.payload.length + 256, now, 0, 0, 0])
  __installMailCacheForTests(legacyCache)
  legacyCounters.decrypt = 0; legacyCounters.openIdentity = 0
  const attachmentRemoval = await applyExternalCacheRemovals(legacyScope, 'imap:FOLDER', ['m1'])
  ok(attachmentRemoval, 'E: an identity-less attachment is recoverable by targeted cleanup')
  ok(legacyCounters.decrypt === 1 && legacyCounters.openIdentity === 1, 'E: attachment recovery decrypts only that attachment payload')
  ok((await legacyRaw.fetchOne<{ count: number }>("SELECT COUNT(*) AS count FROM mail_cache WHERE kind='attachment'")).count === 0, 'E: the recovered attachment is deleted')

  const corrupt = legacyPayload('corrupt', 'header', { subject: 'corrupt', receivedAt: day(0) }, {})
  await legacyRaw.execute('INSERT INTO mail_cache(scope,id,kind,payload,bytes,accessed,received,is_read,is_flagged,meta_ready) VALUES(?,?,?,?,?,?,?,?,?,1)', [corrupt.scope, corrupt.id, 'header', corrupt.payload.slice(0, 16), 16, now, Date.parse(day(0)), 0, 0])
  let corruptFailure = ''
  try { await legacyCache.listIds(legacyScope, 'header') } catch (error) { corruptFailure = error instanceof MailCacheError ? error.code : String(error) }
  ok(corruptFailure === 'crypto', 'E: a truncated payload still fails closed')
  await legacyRaw.execute('DELETE FROM mail_cache WHERE scope=? AND id=?', [corrupt.scope, corrupt.id])

  const wrongAad = legacyPayload('wrong-aad', 'body', { bodyText: 'wrong aad' }, { receivedAt: day(0) })
  await legacyRaw.execute('INSERT INTO mail_cache(scope,id,kind,payload,bytes,accessed,received,is_read,is_flagged,meta_ready) VALUES(?,?,?,?,?,?,?,?,?,1)', [wrongAad.scope, wrongAad.id, 'header', wrongAad.payload, wrongAad.payload.length + 256, now, Date.parse(day(0)), 0, 0])
  let wrongAadFailure = ''
  try { await legacyCache.listIds(legacyScope, 'header') } catch (error) { wrongAadFailure = error instanceof MailCacheError ? error.code : String(error) }
  ok(wrongAadFailure === 'crypto', 'E: a wrong-AAD payload still fails closed')

  __installMailCacheForTests(legacyCache)
  const resetRemoval = await applyExternalCacheRemovals(legacyScope, 'imap:FOLDER', [], true)
  ok(!resetRemoval, 'E: a corrupt payload blocks a full folder reset')
  ok(!await cachedValue(legacyScope, 'anything', 'header'), 'E: the failed reset blocks reads of the scope')
  ok(await invalidateLocalScope(legacyScope), 'E: an explicit scope clear recovers the blocked scope')
  ok((await legacyCache.stats()).payloadBytes === 0, 'E: recovery clears the corrupt rows')
  metrics.identityRecovery = { listIds: recoveredIds.length, headerPayloadDecrypts: 1, attachmentPayloadDecrypts: 1, corrupt: corruptFailure, wrongAad: wrongAadFailure }

  // ── F. SQL latest LIMIT ─────────────────────────────────────────────────
  const F = makeEnv('f', { maxBytes: 64 * 1024 * 1024, bodyDays: 30 })
  await F.cache.initialize()
  for (let batch = 0; batch < 4; batch++) {
    await F.cache.putMany('lima', Array.from({ length: 300 }, (_, j) => {
      const i = batch * 300 + j
      return { id: 'h' + i, kind: 'header' as CacheKind, value: header(i, new Date(Date.parse('2026-12-01T00:00:00Z') - i * 1000).toISOString()), meta: {} }
    }))
  }
  await F.cache.putMany('limb', Array.from({ length: 50 }, (_, i) => ({ id: 'b' + i, kind: 'header' as CacheKind, value: header(5000 + i, new Date(Date.parse('2026-12-02T00:00:00Z') - i * 1000).toISOString()), meta: {} })))
  F.db.reset(); F.counters.decrypt = 0
  const latest = await F.cache.list<any>(['lima'], 'header', 10)
  ok(latest.length === 10, 'F: limited list returns exactly its LIMIT')
  ok(F.counters.decrypt === 10, 'F: a LIMIT 10 page decrypts only 10 of 1200 headers')
  ok(latest.every((row, i) => i === 0 || Date.parse(latest[i - 1].receivedAt) >= Date.parse(row.receivedAt)), 'F: limited list is newest-first')
  ok(F.db.reads.some(sql => sql.includes('ORDER BY received DESC') && sql.includes('LIMIT ?')), 'F: newest-first ordering and LIMIT stay in SQL')
  const scopeHash = (await F.raw.fetchOne<any>("SELECT scope FROM mail_cache WHERE kind='header' LIMIT 1")).scope
  const plan = await F.raw.fetchAll<any>('EXPLAIN QUERY PLAN SELECT * FROM mail_cache WHERE kind=? AND scope IN (?) ORDER BY received DESC,scope,id LIMIT ?', ['header', scopeHash, 10])
  metrics.latestPlan = plan
  ok(plan.some((row: any) => String(row.detail).includes('mail_cache_scope_latest')), 'F: newest-first LIMIT uses the scope/latest index')

  F.counters.decrypt = 0
  const across = await F.cache.list<any>(['lima', 'limb'], 'header', 5)
  ok(across.length === 5 && F.counters.decrypt === 5, 'F: multi-scope LIMIT also decrypts only the page')
  ok(across.every((row, i) => i === 0 || Date.parse(across[i - 1].receivedAt) >= Date.parse(row.receivedAt)), 'F: multi-scope page is globally newest-first')

  // ── F2. the in-memory index is global across scopes ────────────────────
  const X = makeEnv('cross-scope', { maxBytes: 16 * 1024 * 1024, bodyDays: 30 })
  await X.cache.initialize()
  for (const name of ['one', 'two']) {
    await X.cache.putMany(name, Array.from({ length: 120 }, (_, i) => ({ id: 'h' + i, kind: 'header' as CacheKind, value: header(i, day(1), { key: name + '-' + i, subject: 'needle ' + name + ' ' + i }), meta: {} })))
    await X.cache.putMany(name, Array.from({ length: 120 }, (_, i) => ({ id: 'h' + i, kind: 'body' as CacheKind, value: { bodyText: 'body ' + name + ' ' + i }, meta: { receivedAt: day(1) } })))
  }
  X.counters.decrypt = 0
  const scopedHits = await X.cache.search<any>(['one'], 'needle')
  ok(scopedHits.length === 120 && scopedHits.every(row => String(row.key).startsWith('one-')), 'F2: search still filters results to the requested scope')
  metrics.crossScopeSearchDecrypts = X.counters.decrypt
  ok(X.counters.decrypt >= 480, 'F2: the shared index build decrypts every scope, not only the requested one (audited cost)')

  // ── G. lightweight identity index and continuation sync ────────────────
  const G = makeEnv('g', { maxBytes: 16 * 1024 * 1024, bodyDays: 30 })
  await G.cache.initialize()
  await G.cache.putMany('idx', Array.from({ length: 200 }, (_, i) => ({ id: JSON.stringify([i < 100 ? 'imap:FOLDER-A' : 'imap:FOLDER-B', 'm' + i]), kind: 'header' as CacheKind, value: header(i, day(1)), meta: {} })))
  G.db.reset(); G.counters.decrypt = 0; G.counters.openIdentity = 0
  const listedIds = await G.cache.listIds('idx', 'header')
  ok(listedIds.length === 200 && G.counters.decrypt === 0, 'G: listIds opens no payloads')
  ok(G.counters.openIdentity === 200, 'G: listIds opens one small identity envelope per row')
  ok(G.db.reads.every(sql => !sql.includes('SELECT *')), 'G: listIds never selects full payload rows')
  G.db.reset(); G.counters.decrypt = 0; G.counters.openIdentity = 0
  await G.cache.deleteMatching('idx', () => false)
  ok(G.counters.decrypt === 0 && G.counters.openIdentity === 200, 'G: relation cleanup scans every row but opens only identities')
  metrics.relationCleanupIdentityOpens = G.counters.openIdentity
  ok(G.db.transactionCount === 0, 'G: a tombstone scan with no matches commits no transaction')

  const account = { id: 'a'.repeat(32), provider: 'gmail' as const, address: 'audit@example.com', name: 'Audit', readOnly: false, createdAt: 1 }
  let rawStore: string | null = null
  const store = new ExternalAccountStore({ get: () => rawStore, set: (_key: string, value: string) => { rawStore = value; return true } })
  const saved = store.save(account, { password: 'abcdefghijklmnop' })
  __installMailCacheForTests(G.cache)
  const folder = 'imap:SU5CT1g'
  const knownCalls: Array<string[] | undefined> = []
  let syncCalls = 0
  let lazyCallbacks = 0
  const fixture = (id: string): ExternalMessage => ({ id, folderId: folder, fromAddress: 'sender@example.net', subject: 'Synthetic ' + id, bodyText: 'body ' + id, receivedAt: day(0), isRead: false, isFlagged: false, hasAttachments: false })
  const adapter: ExternalAdapter = {
    ...imapAdapter,
    sync: async (_session, options) => {
      syncCalls++
      if (options.loadKnownIds) lazyCallbacks++
      knownCalls.push(options.loadKnownIds ? await options.loadKnownIds() : undefined)
      const base = knownCalls.length * 10
      return { items: [fixture(String(base + 1)), fixture(String(base + 2)), fixture(String(base + 3))], removedIds: [], checkpoint: 'cp' + knownCalls.length, nextCursor: 'cur' + knownCalls.length }
    },
  }
  const service = new ExternalMailService(store, { imap: adapter, microsoft: adapter })
  const scope = service.cacheScope(saved.id)
  G.db.reset(); G.counters.decrypt = 0; G.counters.openIdentity = 0
  await service.syncHeaders(saved.id, { folderId: folder }, mail => externalUnified(saved, mail))
  ok(knownCalls[0] !== undefined && knownCalls[0].length === 0, 'G: an initial sync lazily sees an empty known-ID set')
  ok(G.counters.decrypt === 0 && G.counters.openIdentity === 0, 'G: an empty known-ID scan decrypts nothing')

  G.db.reset(); G.counters.decrypt = 0; G.counters.openIdentity = 0
  await service.syncHeaders(saved.id, { folderId: folder, cursor: 'cur1' }, mail => externalUnified(saved, mail))
  ok(knownCalls[1] === undefined, 'G: a continuation passes no known-ID callback to the provider')
  ok(G.counters.openIdentity === 0, 'G: a continuation performs zero identity scans')
  ok(G.counters.decrypt === 1, 'G: a continuation decrypts only the checkpoint')

  // Drop the cursor-bearing checkpoint so this call is a true first-page read.
  await G.cache.remove(scope, 'sync:' + folder, 'checkpoint')
  G.db.reset(); G.counters.decrypt = 0; G.counters.openIdentity = 0
  await service.syncHeaders(saved.id, { folderId: folder }, mail => externalUnified(saved, mail))
  ok(knownCalls[2] !== undefined && knownCalls[2].length === 6, 'G: a fresh page sync sees the six cached IDs')
  ok(G.counters.openIdentity === 6, 'G: the fresh page sync opens six identity envelopes')
  ok(G.counters.decrypt === 0, 'G: a fresh page sync with no checkpoint decrypts no payload')
  metrics.syncDiagnostic = { syncCalls, lazyCallbacks, knownCalls: knownCalls.map(value => value === undefined ? 'undefined' : value.length) }

  G.db.reset(); G.counters.decrypt = 0; G.counters.openIdentity = 0
  const externalIds = await cachedExternalHeaderIds(scope, folder)
  ok(externalIds.length === 9 && G.counters.decrypt === 0, 'G: cachedExternalHeaderIds never decrypts headers')
  ok(G.counters.openIdentity === 9, 'G: cachedExternalHeaderIds opens only identities')

  // ── H. account generation protection ────────────────────────────────────
  await cacheValue(scope, 'gen', 'body', { bodyText: 'gen' }, { receivedAt: day(0) })
  const cleanupGate = G.db.gate(sql => sql.startsWith('DELETE FROM mail_cache WHERE scope=?'))
  const cleanup = invalidateLocalScope(scope)
  await cleanupGate.hit
  G.db.reset(); G.counters.decrypt = 0
  const blockedRead = cachedValue(scope, 'gen', 'body')
  ok(await isPending(blockedRead, 150), 'H: a read waits for an in-flight scope cleanup')
  ok(G.db.reads.length === 0 && G.counters.decrypt === 0, 'H: a blocked read performs no SQL or decryption')
  cleanupGate.release()
  ok(await cleanup, 'H: the scope cleanup completes')
  ok(await blockedRead === undefined, 'H: the released read returns no stale body')

  const staleToken = cacheGeneration(scope)
  await invalidateLocalScope(scope)
  G.db.reset(); G.counters.decrypt = 0
  ok(!await cacheValue(scope, 'stale', 'body', { bodyText: 'stale' }, { receivedAt: day(0) }, staleToken), 'H: a pre-invalidation token is rejected')
  ok(G.db.transactionCount === 0 && G.db.reads.length === 0 && G.counters.decrypt === 0, 'H: a stale token performs no I/O')

  G.db.reset()
  const insertGate = G.db.gate(sql => sql.includes('INSERT OR REPLACE INTO mail_cache'))
  const lateWrite = cacheValue(scope, 'late', 'body', { bodyText: 'late' }, { receivedAt: day(0) })
  await insertGate.hit
  const lateCleanup = invalidateLocalScope(scope)
  insertGate.release()
  ok(!await lateWrite, 'H: a write that commits after a generation bump is rejected')
  ok(await lateCleanup, 'H: cleanup queued behind the write runs after it')
  ok(await cachedValue(scope, 'late', 'body') === undefined, 'H: the late body cannot survive cleanup')
  ok(G.db.transactionCount === 2, 'H: one insert transaction and one cleanup transaction')
  ok(G.db.maxActiveTransactions === 1, 'H: the late write and cleanup never overlap')
  ok(await cacheValue(scope, 'after', 'body', { bodyText: 'after' }, { receivedAt: day(0) }), 'H: the scope is writable again with the current generation')
  await G.cache.flushAccesses()

  __installMailCacheForTests(undefined)
  Script.exit({ passed: checks.length, checks, metrics, realNetworkRequests: 0, realKeychainReads: 0, realStorageWrites: 0, persistentDatabases: 0 })
}
main().catch(error => { __installMailCacheForTests(undefined); Script.exit({ failed: true, checksPassed: checks.length, checks, metrics, reason: error instanceof Error ? error.message : 'offline performance audit failure' }) })
