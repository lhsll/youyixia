// Offline checks for account display-name features. Storage and dependencies are
// injected; this file never reads the real Keychain, Storage, or the network.
import { Script } from 'scripting'
import { ExternalAccountStore, SecureAccountStorage } from './external-store'
import { validateAccount, accountFingerprint } from './external-validation'
import { parseMailboxLabels, withMailboxLabel, mailboxNameFromLabels } from './mailbox-labels'

class MemoryStorage implements SecureAccountStorage {
  data: string | null = null
  get(key: string): string | null { return this.data }
  set(key: string, value: string): boolean { this.data = value; return true }
}

async function main() {
  const passed: string[] = []
  function check(value: unknown, name: string) { if (!value) throw new Error('failed: ' + name); passed.push(name) }

  const storage = new MemoryStorage()
  const store = new ExternalAccountStore(storage)
  const acc = validateAccount({ id: 'a'.repeat(32), provider: 'imap', address: 'person@example.com', name: 'Personal', imap: { host: 'imap.example.com', port: 993 }, smtp: { host: 'smtp.example.com', port: 465 }, readOnly: false, createdAt: 1 })
  store.save(acc, { password: 'offline-secret' })
  const before = JSON.parse(storage.data as string)

  const renamed = store.rename(acc.id, '  工作日  ')
  check(renamed.name === '工作日', 'rename trims display name')
  const list = store.list()
  check(list.length === 1 && list[0].name === '工作日', 'list reflects new name')

  const after = JSON.parse(storage.data as string)
  check(after.entries[0].epoch === before.entries[0].epoch, 'rename preserves cache epoch')
  check(after.entries[0].secret.password === 'offline-secret', 'rename preserves credential')
  check(accountFingerprint(list[0]) === accountFingerprint(acc), 'rename keeps mailbox fingerprint')
  check(list[0].readOnly === false && list[0].imap!.host === 'imap.example.com', 'rename keeps other fields')

  const cleared = store.rename(acc.id, '   ')
  check(cleared.name === '', 'empty input clears the name')

  let unknownThrew = false
  try { store.rename('b'.repeat(32), 'x') } catch { unknownThrew = true }
  check(unknownThrew, 'renaming an unknown account throws')

  let newlineThrew = false
  try { store.rename(acc.id, 'a\nb') } catch { newlineThrew = true }
  check(newlineThrew, 'rejects newline in name')

  // Pure label helpers (no Storage access).
  check(Object.keys(parseMailboxLabels(null)).length === 0 && Object.keys(parseMailboxLabels(undefined)).length === 0, 'parse empty label map')
  check(parseMailboxLabels({ '5': 'ok', bad: 'x', '6': '' })['5'] === 'ok' && parseMailboxLabels({ bad: 'x' })['bad'] === undefined, 'parse ignores invalid keys and blanks')

  const map = withMailboxLabel({}, 5, ' 工作 ')
  check(map['5'] === '工作', 'set label trims')
  const boxes = [{ id: 5, address: 'work@example.com', alias: '服务器别名' }, { id: 6, address: 'x@example.com', alias: null }]
  check(mailboxNameFromLabels(map, boxes[0]) === '工作', 'local label wins over server alias')
  check(mailboxNameFromLabels(map, boxes[1]) === '', 'no label and no alias yields empty')
  check(mailboxNameFromLabels({}, boxes[0]) === '服务器别名', 'server alias is the fallback')
  check(withMailboxLabel(map, 5, '   ')['5'] === undefined, 'empty label removes entry')
  check(withMailboxLabel({}, 7, 'x'.repeat(150))['7'].length === 100, 'label capped at 100 chars')
  check(!/[\r\n]/.test(withMailboxLabel({}, 8, 'a\r\nb')['8']), 'label strips newlines')

  Script.exit({ passed: passed.length, checks: passed, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0 })
}
main().catch(error => Script.exit({ error: String(error) }))
