// Offline export-session regression. Files UI is replaced with injected IO.
// Only Data conversion uses the native in-memory API; no files, accounts,
// Keychain, Storage, mail providers, or authorization pages are accessed.
import { Script } from 'scripting'
import { AttachmentExportSession, AttachmentExportIO, createAttachmentExportData } from './external-export'
import { ExternalAttachment, ExternalMailError, EXTERNAL_MAIL_LIMIT } from './external-types'

interface FakeData { size: number; bytes: Uint8Array }
const checks: string[] = []
let fakePanelCalls = 0
function check(value: unknown, label: string) { if (!value) throw new Error('failed: ' + label); checks.push(label) }
async function rejects(action: () => Promise<unknown>, code: string, label: string) {
  let caught: unknown
  try { await action() } catch (error) { caught = error }
  check(caught instanceof ExternalMailError && caught.code === code, label)
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail })
  return { promise, resolve, reject }
}
const bytes = new Uint8Array([0, 127, 128, 255])
const item: ExternalAttachment = { id: '0', filename: '../bad\\name\u0000.bin', contentType: 'application/octet-stream', size: bytes.byteLength }
function fakeIO(overrides: Partial<AttachmentExportIO<FakeData>> = {}): AttachmentExportIO<FakeData> {
  return {
    createData: value => ({ size: value.byteLength, bytes: value }),
    save: async () => { fakePanelCalls++; return ['/fake/exported.bin'] },
    ...overrides,
  }
}

async function main() {
  let savedName = ''; let savedBytes: Uint8Array | undefined
  const session = new AttachmentExportSession(fakeIO({ save: async (data, name) => { fakePanelCalls++; savedName = name; savedBytes = data.bytes; return ['/fake/exported.bin'] } }))
  check(await session.run(item, async () => bytes) === 'saved', 'recognize simulated native save result')
  check(savedName.length > 0 && !/[\\/\u0000-\u001f]/.test(savedName) && savedName.endsWith('.bin'), 'sanitize path separators and control characters before export')
  check(savedBytes === bytes && savedBytes[3] === 255, 'keep binary attachment bytes intact without string conversion')
  check(session.active && !session.busy, 'release session lock after save')

  const cancelSession = new AttachmentExportSession(fakeIO({ save: async () => { fakePanelCalls++; return [] } }))
  check(await cancelSession.run(item, async () => bytes) === 'cancelled', 'recognize empty native path array as cancellation')
  check(!cancelSession.busy, 'release session lock after cancellation')

  const gate = deferred<Uint8Array>(); let reads = 0
  const locked = new AttachmentExportSession(fakeIO())
  const first = locked.run(item, () => { reads++; return gate.promise })
  check(locked.busy, 'acquire export lock before awaiting attachment bytes')
  check(await locked.run(item, async () => { reads++; return bytes }) === 'busy' && reads === 1, 'reject duplicate export without starting another read')
  gate.resolve(bytes)
  check(await first === 'saved' && !locked.busy, 'complete first export and release duplicate-click lock')

  let inactiveReads = 0
  const disposed = new AttachmentExportSession(fakeIO())
  disposed.dispose(); disposed.dispose()
  check(!disposed.active && await disposed.run(item, async () => { inactiveReads++; return bytes }) === 'inactive' && inactiveReads === 0, 'disposed session never reads attachment bytes')
  const readGate = deferred<Uint8Array>(); let lateCreates = 0; let lateSaves = 0
  const lateRead = new AttachmentExportSession(fakeIO({ createData: value => { lateCreates++; return { size: value.byteLength, bytes: value } }, save: async () => { lateSaves++; return ['/fake/late.bin'] } }))
  const reading = lateRead.run(item, () => readGate.promise)
  lateRead.dispose(); readGate.resolve(bytes)
  check(await reading === 'inactive' && lateCreates === 0 && lateSaves === 0 && !lateRead.busy, 'navigation during byte read prevents conversion and Files presentation')

  const saveGate = deferred<string[]>()
  const saving = new AttachmentExportSession(fakeIO({ save: () => saveGate.promise }))
  const saveRun = saving.run(item, async () => bytes)
  await Promise.resolve()
  saving.dispose(); saveGate.resolve(['/fake/already-open-panel.bin'])
  check(await saveRun === 'inactive' && !saving.busy, 'navigation during an open panel suppresses late success result')
  const rejectGate = deferred<string[]>()
  const rejecting = new AttachmentExportSession(fakeIO({ save: () => rejectGate.promise }))
  const rejectRun = rejecting.run(item, async () => bytes).catch(() => 'caught')
  await Promise.resolve()
  rejecting.dispose(); rejectGate.reject(new Error('simulated panel error'))
  check(await rejectRun === 'caught' && !rejecting.active && !rejecting.busy, 'late panel rejection leaves no active session or held lock')

  let preflightReads = 0; let preflightSaves = 0
  const preflight = new AttachmentExportSession(fakeIO({ save: async () => { preflightSaves++; return [] } }))
  const read = async () => { preflightReads++; return bytes }
  for (const size of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await rejects(() => preflight.run({ ...item, size }, read), 'protocol', `reject invalid declared size ${String(size)}`)
  }
  await rejects(() => preflight.run({ ...item, size: EXTERNAL_MAIL_LIMIT + 1 }, read), 'too-large', 'reject oversized attachment before reading')
  check(preflightReads === 0 && preflightSaves === 0 && !preflight.busy, 'invalid metadata never reaches bytes or Files panel')

  let mismatchCreates = 0; let mismatchSaves = 0
  const mismatch = new AttachmentExportSession(fakeIO({ createData: value => { mismatchCreates++; return { size: value.byteLength, bytes: value } }, save: async () => { mismatchSaves++; return [] } }))
  await rejects(() => mismatch.run(item, async () => new Uint8Array(3)), 'protocol', 'reject actual byte count mismatch')
  await rejects(() => mismatch.run(item, async () => 'wrong type' as any), 'protocol', 'reject non-binary attachment content')
  await rejects(() => mismatch.run(item, async () => new Uint8Array(EXTERNAL_MAIL_LIMIT + 1)), 'protocol', 'reject oversized actual bytes before conversion')
  check(mismatchCreates === 0 && mismatchSaves === 0 && !mismatch.busy, 'invalid bytes never reach Data conversion or export')

  for (const data of [null, { size: bytes.byteLength - 1, bytes }]) {
    let panelCalls = 0
    const badData = new AttachmentExportSession(fakeIO({ createData: () => data, save: async () => { panelCalls++; return [] } }))
    await rejects(() => badData.run(item, async () => bytes), 'protocol', data ? 'reject Data size changed during conversion' : 'reject failed Data conversion')
    check(panelCalls === 0 && !badData.busy, 'conversion failure cannot present Files and releases lock')
  }
  for (const paths of [null, ['/fake/ok.bin', ''], [4], 'not-an-array']) {
    const invalidResult = new AttachmentExportSession(fakeIO({ save: async () => paths as any }))
    await rejects(() => invalidResult.run(item, async () => bytes), 'protocol', `do not claim success for malformed save result ${JSON.stringify(paths)}`)
    check(!invalidResult.busy, 'release lock after malformed native result')
  }
  let attempts = 0
  const readFailure = new AttachmentExportSession(fakeIO())
  try { await readFailure.run(item, async () => { attempts++; throw new Error('simulated read failure') }) } catch {}
  check(attempts === 1 && !readFailure.busy, 'read failure releases lock without automatic retry')
  const panelFailure = new AttachmentExportSession(fakeIO({ save: async () => { attempts++; throw new Error('simulated panel failure') } }))
  try { await panelFailure.run(item, async () => bytes) } catch {}
  check(attempts === 2 && !panelFailure.busy, 'native panel failure releases lock without automatic retry')

  const native = createAttachmentExportData(bytes)
  const nativeBytes = native?.toUint8Array()
  check(native?.size === bytes.byteLength && nativeBytes?.every((value, index) => value === bytes[index]), 'native Data bridge preserves all binary bytes')
  const empty = createAttachmentExportData(new Uint8Array(0))
  check(empty !== null && empty.size === 0, 'create genuine native zero-byte Data for empty attachment')
  let exportedZeroBytes = false
  const emptySession = new AttachmentExportSession<Data>({ createData: createAttachmentExportData, save: async data => { fakePanelCalls++; exportedZeroBytes = data.size === 0; return ['/fake/empty.txt'] } })
  check(await emptySession.run({ ...item, size: 0 }, async () => new Uint8Array(0)) === 'saved' && exportedZeroBytes, 'zero-byte attachment reaches only the injected native-Data save callback')

  Script.exit({ passed: checks.length, checks, simulatedPanelCalls: fakePanelCalls, nativeDataConversionsOnly: true, nativeFilesPanelCalls: 0, fileWrites: 0, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0 })
}
main().catch(error => Script.exit({ error: error instanceof Error ? error.message : 'export regression failed', checksPassed: checks.length, nativeFilesPanelCalls: 0, fileWrites: 0, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0 }))
