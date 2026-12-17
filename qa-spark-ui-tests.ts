// Pure presentation regression. No live network, Keychain, or Storage access.
import { Script } from 'scripting'
import type { UnifiedMail } from './aggregate-inbox'
import { groupInboxItems, inboxDate, senderInitials, sourceColor, visibleInboxItems, loadedUnreadBySource } from './inbox-presentation'
import { accountColors } from './spark-theme'
import { defaultInboxPreferences, normalizeInboxPreferences, getInboxPreferences, saveInboxPreferences, InboxPreferences } from './inbox-preferences'
const checks: string[] = []
function check(value: unknown, name: string) { if (!value) throw new Error('failed: ' + name); checks.push(name) }
function mail(id: string, changes: Partial<UnifiedMail> = {}): UnifiedMail { return { key: id, sourceId: 'seek:1', sourceKind: 'seek', provider: 'seek', mailboxId: 1, accountLabel: '个人邮箱', folderId: 'inbox', messageId: id, fromName: 'Design Team', fromAddress: 'team@example.com', subject: '设计更新', snippet: 'New Layout', isRead: false, isFlagged: false, receivedAt: new Date(2026, 10, 28, 15, 40).toISOString(), ...changes } }
const now = new Date(2026, 10, 28, 19, 55)
const a = mail('a', { isFlagged: true })
const b = mail('b', { sourceId: 'external:work', accountLabel: 'Work', isRead: true })
const c = mail('c', { receivedAt: new Date(2026, 10, 27, 12).toISOString() })
const d = mail('d', { receivedAt: 'invalid', isRead: true })
const list = [a, b, c, d]
check(visibleInboxItems(list, 'all', 'all').length === 4, 'all headers remain visible')
check(visibleInboxItems(list, 'unread', 'all').map(x => x.key).join(',') === 'a,c', 'unread excludes read mail')
check(visibleInboxItems(list, 'starred', 'all')[0] === a, 'stars are server flags, not inferred priority')
check(visibleInboxItems(list, 'all', 'external:work')[0] === b, 'account scope matches exact source identity')
check(visibleInboxItems(list, 'unread', 'external:work').length === 0, 'source scope and unread intersect')
check(visibleInboxItems(list, 'all', 'all', '  design TEAM  ').length === 4, 'local header search is case insensitive')
check(visibleInboxItems(list, 'all', 'all', '设计').length === 4, 'Chinese subjects are searchable')
check(visibleInboxItems(list, 'all', 'all', 'new   layout').length === 4, 'search whitespace normalizes')
check(visibleInboxItems(list, 'all', 'all', 'Work').length === 1, 'account labels are searchable')
check(visibleInboxItems(list, 'all', 'all', 'missing').length === 0, 'unmatched query remains empty')
check(visibleInboxItems(list, 'all', 'all', 'team@example.com').length === 4, 'sender addresses are searchable')
const groups = groupInboxItems(list, 'all', now, false, true)
check(groups[0].emphasized && groups[0].items[0] === a, 'flagged headers form the emphasis group')
check(groups.slice(1).every(g => !g.items.includes(a)), 'emphasized headers are not duplicated')
check(groups.flatMap(g => g.items).length === list.length, 'grouping loses no mail')
check(groups[1].title === '今天' && groups[2].title === '昨天' && groups[3].title === '更早', 'local calendar grouping handles today yesterday invalid')
check(groupInboxItems(list, 'unread', now).every(g => !g.emphasized), 'unread view does not imply AI priority')
check(groupInboxItems(list, 'all', now, true).every(g => !g.emphasized), 'search results keep date grouping')
check(groupInboxItems([], 'all', now).length === 0, 'empty inbox has no phantom headings')
check(groupInboxItems([mail('old', { receivedAt: new Date(2025, 8, 5).toISOString() })], 'all', now)[0].title === '2025年9月5日', 'old dates retain their year')
check(inboxDate(undefined, now) === '', 'absent date is blank')
check(inboxDate('invalid', now) === '', 'invalid date is blank')
check(inboxDate(new Date(2026, 10, 27).toISOString(), now) === '昨天', 'yesterday label is local day aware')
check(inboxDate(new Date(2026, 10, 20).toISOString(), now) === '11/20', 'same-year list date is compact')
check(inboxDate(new Date(2025, 10, 20).toISOString(), now) === '2025/11/20', 'older list date includes year')
check(inboxDate(a.receivedAt, now).includes('15') && inboxDate(a.receivedAt, now).includes('40'), 'today shows time')
check(senderInitials('Design Team') === 'DT', 'Latin multiword initials')
check(senderInitials('  林悦  ') === '林悦', 'Chinese avatar fallback')
check(senderInitials('sender@example.com') === 'SE', 'address fallback uses local part')
check(senderInitials('') === '?', 'empty name has a safe fallback')
check(senderInitials('A') === 'A', 'single letter fallback')
check(senderInitials('  New   Design   Team ') === 'NT', 'long names stay bounded')
check(sourceColor('seek:1') === sourceColor('seek:1'), 'source color is deterministic')
check(accountColors.includes(sourceColor('external:work') as typeof accountColors[number]), 'source color belongs to the shared palette')
check(accountColors.includes(sourceColor('') as typeof accountColors[number]), 'empty source is bounded')
check(list[0] === a && list[1] === b && a.isFlagged && !a.isRead, 'presentation never mutates headers or their order')
const collision = mail('a', { key: 'different-composite-key', sourceId: 'external:work' })
check(visibleInboxItems([a, collision], 'all', 'all').length === 2, 'same provider message ID in different sources remains distinct')
check(groupInboxItems([a, collision], 'all', now).flatMap(g => g.items).length === 2, 'grouping preserves source identity collisions')
check(visibleInboxItems([mail('empty', { fromName: undefined, snippet: '' })], 'all', 'all', '设计').length === 1, 'sparse real headers remain searchable without body fetches')
const simpleGroups = groupInboxItems(list, 'all', now)
check(simpleGroups.every(g => !g.emphasized), 'simple list never pulls stars out of chronological stream')
check(simpleGroups.flatMap(g => g.items).map(item => item.key).join(',') === 'a,b,c,d', 'simple date grouping preserves chronological input order')
check(simpleGroups[0].title === '今天' && simpleGroups[1].title === '昨天', 'simple list begins at current date, not star card')
check(groupInboxItems(list, 'starred', now, false, true).every(g => !g.emphasized), 'starred mode never creates a duplicate emphasis group')
check(groupInboxItems(list, 'all', now, true, true).every(g => !g.emphasized), 'search suppresses optional star emphasis')
const counts = loadedUnreadBySource([a, b, c, d, a, collision])
check(counts['seek:1'] === 2, 'loaded unread badges count unread headers only')
check(counts['external:work'] === 1, 'badge counts keep source identities isolated')
check(Object.keys(loadedUnreadBySource([])).length === 0, 'no phantom unread badge for empty window')
check(counts['missing'] === undefined, 'unknown source has no fabricated unread total')
check(loadedUnreadBySource([a, a])['seek:1'] === 1, 'badge count deduplicates composite keys')
check(Object.getPrototypeOf(counts) === null, 'source count map cannot collide with prototype keys')
check(loadedUnreadBySource([mail('proto', { sourceId: '__proto__' })])['__proto__'] === 1, 'arbitrary source identifiers stay safe in badge map')
check(defaultInboxPreferences.listStyle === 'simple' && !defaultInboxPreferences.emphasizeStars, 'screenshot-style simple chronological list is the default')
check(defaultInboxPreferences.appearance === 'system', 'appearance follows system until user chooses')
check(normalizeInboxPreferences(null).listStyle === 'simple', 'missing inbox preferences have safe defaults')
check(normalizeInboxPreferences('broken').appearance === 'system', 'non-object preferences do not throw')
check(normalizeInboxPreferences({ appearance: 'dark', listStyle: 'avatars', emphasizeStars: true }).emphasizeStars, 'explicit optional star emphasis is retained')
check(normalizeInboxPreferences({ appearance: 'dark', listStyle: 'avatars' }).listStyle === 'avatars', 'avatar list remains an explicit choice')
check(normalizeInboxPreferences({ appearance: 'light' }).appearance === 'light', 'light appearance remains an explicit choice')
check(normalizeInboxPreferences({ appearance: 'dark' }).appearance === 'dark', 'dark appearance remains an explicit choice')
check(normalizeInboxPreferences({ appearance: 'invalid', listStyle: 'invalid', emphasizeStars: 'true' }).emphasizeStars === false, 'malformed optional preference values are not coerced on')
check(normalizeInboxPreferences({ appearance: 'invalid', listStyle: 'invalid' }).listStyle === 'simple', 'unknown list style normalizes to simple')
check(Object.keys(normalizeInboxPreferences({ extra: 'not persisted' })).sort().join(',') === 'appearance,emphasizeStars,listStyle', 'inbox preference model retains no message or credential fields')
const normalized = normalizeInboxPreferences(defaultInboxPreferences)
normalized.listStyle = 'avatars'
check(defaultInboxPreferences.listStyle === 'simple', 'normalization returns a fresh object')
let stored: InboxPreferences | null = null
let reads = 0, writes = 0
const memoryStore = { read: () => { reads++; return stored }, write: (value: InboxPreferences) => { writes++; stored = value; return true } }
check(getInboxPreferences(memoryStore).listStyle === 'simple' && reads === 1, 'missing injected storage reads once and defaults without writing')
check(writes === 0, 'reading defaults never initializes persistent preferences')
saveInboxPreferences({ appearance: 'dark', listStyle: 'avatars', emphasizeStars: true }, memoryStore)
check(writes === 1, 'explicit preference save performs one injected write')
check(getInboxPreferences(memoryStore).appearance === 'dark' && getInboxPreferences(memoryStore).listStyle === 'avatars', 'saved display choices round-trip through injected memory only')
check(Object.keys(stored || {}).sort().join(',') === 'appearance,emphasizeStars,listStyle', 'saved preference payload has only three presentation fields')
check(getInboxPreferences({ read: () => { throw new Error('simulated read error') }, write: () => { throw new Error('unexpected write') } }).listStyle === 'simple', 'preference read error falls back without a write')
let writeFailure = ''
try { saveInboxPreferences(defaultInboxPreferences, { read: () => null, write: () => false }) } catch (e) { writeFailure = e instanceof Error ? e.message : '' }
check(writeFailure === '无法保存收件箱偏好，请稍后重试。', 'false storage write throws a safe visible save failure')
let exceptionPropagated = false
try { saveInboxPreferences(defaultInboxPreferences, { read: () => null, write: () => { throw new Error('simulated write error') } }) } catch { exceptionPropagated = true }
check(exceptionPropagated, 'storage write exception reaches the settings failure boundary')
const original: InboxPreferences = { appearance: 'light', listStyle: 'simple', emphasizeStars: false }
saveInboxPreferences(original, memoryStore)
original.appearance = 'dark'
check(getInboxPreferences(memoryStore).appearance === 'light', 'saved payload does not alias mutable caller state')
Script.exit({ suite: 'spark-ui-presentation', passed: checks.length, checks, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0 })
