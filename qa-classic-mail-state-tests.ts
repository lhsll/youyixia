// Pure production reducer tests. No app mount, network, Keychain or Storage.
import { Script } from 'scripting'
import type { Mail, UnreadMail } from './api'
import { applyClassicMailUpdate, removeClassicMail, applyUnreadReaderUpdate } from './classic-mail-state'

const checks: string[] = []
function check(value: unknown, name: string) { if (!value) throw new Error('failed: ' + name); checks.push(name) }
const a: Mail = { id: 7, mailboxId: 1, fromAddress: 'a@example.com', subject: 'A', isRead: false }
const b: Mail = { id: 7, mailboxId: 2, fromAddress: 'b@example.com', subject: 'B', isRead: false }
const list = [a, b]
const inbox = { folder: 'inbox', tagId: 0 }
const updated = applyClassicMailUpdate(list, { ...b, isRead: true }, inbox)
check(updated.outcome === 'updated' && updated.items.length === 2, 'same-id cross-mailbox update preserves both rows')
check(updated.items[0] === a && updated.items[1].mailboxId === 2 && updated.items[1].isRead === true, 'only exact mailbox/message row changes')
check(removeClassicMail(list, 7, 2)[0] === a && removeClassicMail(list, 7, 2).length === 1, 'delete preserves same-id message in another mailbox')
check(removeClassicMail(list, 8, 2) === list, 'absent composite deletion keeps original window')
check(applyClassicMailUpdate(list, { ...b, mailboxId: 99 }, inbox).items === list, 'unknown mailbox callback never inserts or replaces rows')
check(applyClassicMailUpdate(list, { ...b, id: 8 }, inbox).outcome === 'missing', 'unknown message callback is ignored')
check(list[0] === a && list[1] === b && b.isRead === false, 'reducer never mutates original array or mail')
const tag = { id: 9, name: '重要' }
const tagged: Mail = { ...a, tags: [tag], folderId: 3 }
const partial: Mail = { id: a.id, mailboxId: a.mailboxId, fromAddress: a.fromAddress, isRead: true }
const partialResult = applyClassicMailUpdate([tagged], partial, { folder: 'custom:3', customFolderId: 3, tagId: 9 })
check(partialResult.outcome === 'updated', 'missing folder and tags in a detail response do not remove a filtered row')
check(partialResult.items[0].folderId === 3 && partialResult.items[0].tags?.[0] === tag, 'known folder and tags survive omitted detail metadata')
check(partialResult.items[0].subject === a.subject, 'omitted header field retains previously known value')
check(applyClassicMailUpdate([tagged], { ...partial, tags: [] }, { folder: 'custom:3', customFolderId: 3, tagId: 9 }).outcome === 'removed', 'explicit empty tags remove a row outside the active tag filter')
check(applyClassicMailUpdate([tagged], { ...partial, folderId: null }, { folder: 'custom:3', customFolderId: 3, tagId: 0 }).outcome === 'removed', 'explicit move to inbox removes prior custom-folder row')
check(applyClassicMailUpdate([tagged], { ...partial, folderId: 4 }, { folder: 'custom:3', customFolderId: 3, tagId: 0 }).outcome === 'removed', 'confirmed move to a different custom folder removes exact source row')
check(applyClassicMailUpdate([a], { ...a, folderId: 4 }, inbox).outcome === 'removed', 'confirmed move out of inbox removes source row')
check(applyClassicMailUpdate([a], { ...a, folderId: null }, inbox).outcome === 'updated', 'explicit inbox folder value remains in inbox')
check(applyClassicMailUpdate([a], partial, { folder: 'custom:3', customFolderId: 3, tagId: 9 }).outcome === 'updated', 'fully unknown optional metadata is not fabricated as no membership')
check(applyClassicMailUpdate([a], { ...a, tags: [] }, inbox).outcome === 'updated', 'empty tags do not filter an untagged inbox view')
const ua: UnreadMail = { ...a, mailboxAddress: 'one@example.com', fromName: 'A', subject: 'A', receivedAt: '2026-11-28T10:00:00Z', verificationCode: '000000' }
const ub: UnreadMail = { ...b, mailboxAddress: 'two@example.com', fromName: 'B', subject: 'B', receivedAt: '2026-11-28T09:00:00Z' }
const unreadRows = [ua, ub]
const hidden = applyUnreadReaderUpdate(unreadRows, ua, { ...a, isRead: true }, 0)
check(hidden.length === 1 && hidden[0] === ub, 'mark read removes only the matching unread composite row')
const restored = applyUnreadReaderUpdate(hidden, ua, { ...a, isRead: false, bodyText: 'not retained', bodyHtml: '<p>not retained</p>' }, 0)
check(restored.length === 2 && restored[0].mailboxId === ua.mailboxId && restored[1] === ub, 'read then unread restores the row at its prior position')
check(!('bodyText' in restored[0]) && !('bodyHtml' in restored[0]), 'restored unread row contains summary fields only')
check(restored[0].verificationCode === ua.verificationCode, 'same-reader restoration preserves existing summary verification code')
check(applyUnreadReaderUpdate(restored, ua, { ...a, isRead: false }, 0).length === 2, 'repeat unread callback does not duplicate the row')
check(applyUnreadReaderUpdate(hidden, ua, { ...b, isRead: false }, 0) === hidden, 'different mailbox callback cannot restore into the unread window')
check(applyUnreadReaderUpdate(hidden, ua, { ...a, id: 999, isRead: false }, 0) === hidden, 'different message callback cannot restore into the unread window')
check(applyUnreadReaderUpdate(hidden, ua, { ...a, isRead: undefined }, 0) === hidden, 'unknown read state does not infer an unread restoration')
check(applyUnreadReaderUpdate(hidden, ua, { ...a, isRead: false }, 999)[1].mailboxId === ua.mailboxId, 'restoration index is bounded to current loaded window')
check(unreadRows.length === 2 && unreadRows[0] === ua, 'unread reducer does not mutate original summary array')
Script.exit({ suite: 'classic-mail-state', passed: checks.length, checks, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, renderedApp: false })
