// Pure synthetic fixture only: no Keychain, native notifications, SSH or mail IO.
import { Script } from 'scripting'
import { buildMailBackgroundConfiguration, parseBackgroundDeviceIds, MailBackgroundInputError } from './mail-background-core'
import type { BackgroundExportEntry } from './mail-background-core'
const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error(label); checks.push(label) }
function fail(action: () => unknown, label: string) { let caught: unknown; try { action() } catch (error) { caught = error }; check(caught instanceof MailBackgroundInputError && !String(caught).includes('SYNTHETIC_PRIVATE'), label) }
const uuid = '11111111-2222-4333-8444-555555555555'
const entry: BackgroundExportEntry = { account: { id: 'test-account', address: 'fixture@example.test', name: 'DO_NOT_EXPORT_NAME', provider: 'imap', createdAt: 0, readOnly: false, imap: { host: 'imap.example.test', port: 993 }, smtp: { host: 'DO_NOT_EXPORT_SMTP', port: 465 } }, secret: { password: 'SYNTHETIC_PRIVATE_PASSWORD', accessToken: 'DO_NOT_EXPORT_TOKEN', scopes: ['DO_NOT_EXPORT_SCOPE'] }, generation: 'a'.repeat(32) }
const make = (entries: BackgroundExportEntry[] = [entry]) => buildMailBackgroundConfiguration({ pushKey: 'SYNTHETIC_PRIVATE_SEND_ONLY_KEY', deviceIds: [uuid], seekApiKey: null, entries })
try {
  const config = make(), json = JSON.stringify(config)
  check(config.accounts.length === 1 && config.accounts[0].password === entry.secret.password, 'only explicitly selected IMAP read credential is exported')
  check(!json.includes('DO_NOT_EXPORT'), 'no SMTP/name/accessToken/scopes leakage for IMAP')
  check(config.version === 1 && config.enabled && config.intervalSeconds === 120, 'fixed bounded polling contract')
  check(config.push.deviceIds.join(',') === uuid, 'explicit device targeting retained')
  check(parseBackgroundDeviceIds(uuid.toUpperCase() + ', ' + uuid).length === 1, 'UUID normalized and deduplicated')
  check(parseBackgroundDeviceIds(' ').length === 0, 'all-device selection represented explicitly as empty list')
  check(parseBackgroundDeviceIds(uuid + ',, ' + uuid + ',').join(',') === uuid, 'trailing and repeated device separators are harmless')
  fail(() => parseBackgroundDeviceIds(',， '), 'separator-only target never falls back to all devices')
  check(buildMailBackgroundConfiguration({ pushKey: 'a'.repeat(4096), deviceIds: [], seekApiKey: null, entries: [entry] }).push.key.length === 4096, 'maximum valid ASCII key matches server limit')
  for (const pushKey of ['SYNTHETIC_PRIVATE_密钥', 'SYNTHETIC_PRIVATE KEY', 'a'.repeat(4097)]) {
    fail(() => buildMailBackgroundConfiguration({ pushKey, deviceIds: [uuid], seekApiKey: null, entries: [entry] }), 'invalid push header is rejected locally without exporting credentials')
  }
  fail(() => parseBackgroundDeviceIds('SYNTHETIC_PRIVATE_TOKEN'), 'invalid device error never reflects input')
  fail(() => parseBackgroundDeviceIds(Array(65).fill(uuid).join(',')), 'device target budget bounded')
  fail(() => make([]), 'empty account scope fails closed')
  fail(() => make([entry, entry]), 'duplicate account identity fails all rather than dropping scope')
  fail(() => make([{ ...entry, generation: '' }]), 'missing credential epoch cannot preserve stale baseline')
  fail(() => make([{ ...entry, secret: {} }]), 'missing IMAP secret blocks whole export')
  fail(() => make([{ ...entry, account: { ...entry.account, imap: { host: 'https://SYNTHETIC_PRIVATE/evil', port: 993 } } }]), 'URL-like endpoint rejected without disclosure')
  fail(() => make([{ ...entry, account: { ...entry.account, imap: { host: 'imap.example.test', port: 0 } } }]), 'invalid TLS port rejected')
  const ms: BackgroundExportEntry = { account: { ...entry.account, provider: 'microsoft', clientId: uuid }, secret: { accessToken: 'SYNTHETIC_PRIVATE_ACCESS', refreshToken: 'SYNTHETIC_PRIVATE_REFRESH', expiresAt: 1800000000000, password: 'DO_NOT_EXPORT_PASSWORD' }, generation: 'b'.repeat(32) }
  const graph = make([ms]); check(!!graph.accounts[0].refreshToken && !JSON.stringify(graph).includes('DO_NOT_EXPORT'), 'Graph renewal exported without SMTP/password/IMAP endpoints')
  fail(() => make([{ ...ms, secret: { accessToken: 'SYNTHETIC_PRIVATE_ACCESS' } }]), 'short-lived Graph token alone cannot silently claim background coverage')
  const seek = buildMailBackgroundConfiguration({ pushKey: 'SYNTHETIC_PRIVATE_SEND_ONLY_KEY', deviceIds: [], seekApiKey: 'SYNTHETIC_PRIVATE_SEEK', entries: [] })
  check(!!seek.seek && !seek.accounts.length, 'Seek API account supported without external mail')
  const before = JSON.stringify(entry); make(); check(JSON.stringify(entry) === before, 'export never changes phone account or secrets')
  Script.exit({ suite: 'mail-background-export-offline', passed: checks.length, checks, keychainAccesses: 0, sshConnections: 0, networkRequests: 0, realMailReads: 0 })
} catch (error) { Script.exit({ suite: 'mail-background-export-offline', failed: true, checksPassed: checks.length, error: String(error) }) }
