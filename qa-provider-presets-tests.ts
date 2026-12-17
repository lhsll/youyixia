// Offline preset regression suite. No Keychain, Storage, network or native UI.
import { Script } from 'scripting'
import { EXTERNAL_PRESET_IDS, EXTERNAL_PRESETS, EXTERNAL_PROFILES, accountFingerprint, externalAccountTypeLabel, normalizeExternalImapPassword, pendingSendFingerprint, profileById, validateAccount } from './external-validation'
import { ExternalAccount, ExternalMailError } from './external-types'

const checks: string[] = []
function check(condition: unknown, name: string): void {
  if (!condition) throw new Error(`failed: ${name}`)
  checks.push(name)
}
function rejects(action: () => unknown, name: string, code = 'validation'): void {
  let error: unknown
  try { action() } catch (caught) { error = caught }
  check(error instanceof ExternalMailError && error.code === code, name)
}
function account(overrides: Partial<ExternalAccount> = {}): ExternalAccount {
  return validateAccount({ id: 'a'.repeat(32), provider: 'imap', address: 'person@example.com', name: '', imap: { host: 'imap.example.com', port: 993 }, smtp: { host: 'smtp.example.com', port: 465 }, readOnly: false, createdAt: 1, ...overrides })
}

function main(): void {
  for (const id of EXTERNAL_PRESET_IDS) {
    const preset = EXTERNAL_PRESETS[id]
    check(preset.id === id && !!preset.label && !!preset.passwordLabel && preset.guidance.length > 0, `preset ${id}: complete metadata`)
    if (id === 'icloud') {
      check(preset.imap?.host === 'imap.mail.me.com' && preset.imap.port === 993 && !preset.smtp && preset.readOnlyOnly === true, 'iCloud: IMAP 993 and SMTP intentionally omitted')
    } else if (id === 'feishu') {
      check(!preset.imap && !preset.smtp && preset.editableHosts === true, 'Feishu: no invented fixed host; settings-provided host required')
    } else if (id === 'zoho') {
      check(preset.imap?.host === 'imap.zoho.com' && preset.smtp?.host === 'smtp.zoho.com' && preset.editableHosts === true && (preset.regions?.length || 0) === 4, 'Zoho: global prefill plus editable region candidates')
    } else {
      check(preset.imap?.port === 993 && preset.smtp?.port === 465 && !preset.editableHosts, `preset ${id}: direct TLS 993/465`)
    }
  }

  const profileIds = EXTERNAL_PROFILES.map(item => item.id)
  check(new Set(profileIds).size === profileIds.length, 'profile ids are unique')
  for (const id of EXTERNAL_PRESET_IDS) {
    const profile = profileById(id)
    check(profile?.provider === 'imap' && profile.presetId === id, `preset ${id}: maps to provider imap`)
  }
  check(profileById('qq')?.provider === 'qq' && profileById('gmail')?.provider === 'gmail' && profileById('microsoft')?.provider === 'microsoft' && profileById('imap')?.provider === 'imap', 'base profiles keep the four provider values')
  check(!(EXTERNAL_PRESET_IDS as string[]).includes('imap'), 'preset ids never become provider values')
  check(profileById('unknown-profile') === undefined, 'unknown profile ids are rejected by the UI lookup')

  const icloud = validateAccount({ id: 'b'.repeat(32), provider: 'imap', address: 'me@example.com', name: '', imap: { host: 'imap.mail.me.com', port: 993 }, readOnly: true, createdAt: 1 })
  check(icloud.readOnly && icloud.imap?.host === 'imap.mail.me.com' && icloud.smtp === undefined, 'iCloud read-only account may omit SMTP')
  rejects(() => validateAccount({ ...icloud, readOnly: false }), 'non-read-only IMAP without SMTP is rejected')
  const legacyReadOnly = account({ readOnly: true })
  check(legacyReadOnly.smtp?.port === 465, 'existing read-only account with SMTP stays compatible')
  rejects(() => account({ smtp: { host: 'smtp.mail.me.com', port: 587 } }), 'STARTTLS port 587 remains rejected')
  rejects(() => account({ imap: { host: 'imap.example.com', port: 143 } }), 'plaintext IMAP port 143 remains rejected')

  const netease = account({ id: 'c'.repeat(32), address: 'mailbox@example.com', imap: { host: 'imap.163.com', port: 993 }, smtp: { host: 'smtp.163.com', port: 465 } })
  check(netease.provider === 'imap', 'preset account keeps provider imap')
  check(externalAccountTypeLabel(netease) === EXTERNAL_PRESETS['netease-163'].label, '163 label is derived from stored endpoints')
  check(externalAccountTypeLabel(icloud) === EXTERNAL_PRESETS.icloud.label, 'iCloud label is derived without a persisted preset field')
  check(externalAccountTypeLabel({ ...netease, name: '我的邮箱' }) === EXTERNAL_PRESETS['netease-163'].label, 'type label stays independent of the local display name')
  const custom = account({ imap: { host: 'imap.custom.example', port: 993 }, smtp: { host: 'smtp.custom.example', port: 465 } })
  check(externalAccountTypeLabel(custom) === '其他 IMAP 邮箱', 'unknown host stays generic IMAP')

  const sameMailbox = account({ id: 'd'.repeat(32), address: 'mailbox@example.com', imap: { host: 'imap.163.com', port: 993 }, smtp: { host: 'smtp.163.com', port: 465 } })
  check(accountFingerprint(netease) === accountFingerprint(sameMailbox), 'account fingerprint stays provider/address/IMAP based')
  check(pendingSendFingerprint(netease) === pendingSendFingerprint(sameMailbox), 'pending-send fingerprint ignores preset and display name')

  check(normalizeExternalImapPassword('gmail', 'abcd efgh ijkl mnop') === 'abcdefghijklmnop', 'Gmail grouped spaces still collapse')
  check(normalizeExternalImapPassword('imap', 'abcd-efgh-ijkl-mnop', 'icloud') === 'abcdefghijklmnop', 'iCloud grouped hyphens collapse')
  check(normalizeExternalImapPassword('imap', 'abcd efgh ijkl mnop', 'yahoo') === 'abcdefghijklmnop', 'Yahoo grouped spaces collapse')
  check(normalizeExternalImapPassword('imap', 'abcd-efgh-ijkl-mnop', 'netease-163') === 'abcd-efgh-ijkl-mnop', 'NetEase user-set code keeps punctuation')
  check(normalizeExternalImapPassword('imap', ' literal password ', 'netease-163') === ' literal password ', 'NetEase and custom keep literal spaces')
  check(normalizeExternalImapPassword('imap', ' a b c ', 'fastmail') === ' a b c ', 'arbitrary app password is not regrouped')
  rejects(() => normalizeExternalImapPassword('imap', 'bad\r\nvalue', 'fastmail'), 'newline in preset password is rejected')
  rejects(() => normalizeExternalImapPassword('microsoft', 'not-an-imap-secret'), 'OAuth password misuse is rejected')

  const roundTrip = validateAccount(JSON.parse(JSON.stringify(icloud)) as ExternalAccount)
  check(roundTrip.readOnly && roundTrip.smtp === undefined && roundTrip.imap?.host === 'imap.mail.me.com', 'iCloud account survives JSON store round-trip')

  Script.exit({ passed: checks.length, checks, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0 })
}
try { main() } catch (error) { Script.exit({ error: error instanceof Error ? error.message : 'offline provider preset test failed', checksPassed: checks.length, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0 }) }
