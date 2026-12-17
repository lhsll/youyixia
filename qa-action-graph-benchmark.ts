// Offline deterministic benchmark. Every HTTP response is injected; no accounts or storage are opened.
import { Script } from 'scripting'
import { microsoftAdapter, __setMicrosoftTestHooks } from './external-microsoft'
import { FakeMailClock } from './qa-mail-clock'
import type { ProviderSession } from './external-types'

function response(status: number, data: unknown) { return { status, ok: status >= 200 && status < 300, headers: { get: () => null }, json: async () => data } }
async function measure(target: 'archive' | 'trash') {
  const clock = new FakeMailClock()
  const calls: Array<{ kind: string; startedAt: number }> = []
  const restore = __setMicrosoftTestHooks({ now: () => clock.now(), fetch: ((url: string, init: any) => {
    const kind = init.method === 'POST' ? 'move' : url.includes('/mailFolders/') ? 'destination' : 'source'
    calls.push({ kind, startedAt: clock.now() })
    const duration = kind === 'destination' ? 100 : kind === 'source' ? 300 : 50
    return new Promise(resolve => clock.setTimeout(() => resolve(response(kind === 'move' ? 201 : 200,
      kind === 'destination' ? { id: 'destination-id' } : kind === 'source' ? { id: 'message/id', parentFolderId: 'source-id' } : { id: 'moved-id', parentFolderId: 'destination-id' })), duration))
  }) as any })
  const session: ProviderSession = { account: { id: 'a'.repeat(32), provider: 'microsoft', address: 'fixture@example.com', name: 'Offline', clientId: '12345678-1234-1234-1234-123456789abc', readOnly: false, createdAt: 1 }, secret: { accessToken: 'offline-token' }, saveSecret: () => { throw new Error('unexpected credential write') } }
  let done = false, failed: unknown
  const flight = microsoftAdapter.moveSpecial!(session, 'source-id', 'message/id', target).catch(error => { failed = error }).finally(() => { done = true })
  try { await clock.runUntil(() => done); await flight; if (failed) throw failed; return { target, virtualMilliseconds: clock.now(), calls, liveNetworkRequests: 0 } }
  finally { restore() }
}
async function main() { Script.exit({ suite: 'action-graph-latency', syntheticOnly: true, measurements: [await measure('archive'), await measure('trash')], keychainAccesses: 0, storageAccesses: 0 }) }
main()
