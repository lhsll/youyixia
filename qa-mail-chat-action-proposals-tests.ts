// Offline only: models and mail ports are fake; this coordinator has no execution port.
import { Script } from 'scripting'
import { MAIL_CHAT_PLAN_SYSTEM, MAIL_CHAT_FOLDER_LABELS, parseMailChatPlan, resolveMailChatPlan, mailChatReference } from './mail-chat-core'
import type { MailChatPlan, MailChatTurn } from './mail-chat-core'
import { MAIL_CHAT_ACTION_LABELS, parseMailChatOperation, mailChatPendingAction } from './mail-chat-action-core'
import { MailChatTask } from './mail-chat-runtime'
import type { MailChatPort } from './mail-chat-runtime'
import type { UnifiedMail } from './aggregate-inbox'
const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error('FAIL: ' + label); checks.push(label) }
function rejects(work: () => unknown, label: string) { try { work() } catch { check(true, label); return }; throw new Error('Expected rejection: ' + label) }
const base: MailChatPlan = { query: 'TestFlight', filter: 'all', intent: 'search', folder: 'all', depth: 'history' }
function item(n: number): UnifiedMail { return { key: 'fixture' + n, sourceId: 'external:fixture', sourceKind: 'external', accountId: 'fixture', accountLabel: '合成账户', provider: 'imap', folderId: 'folder', folderLabel: '自定义/软件邀请', messageId: String(n), subject: 'TestFlight Invitation ' + n, fromAddress: 'fixture@example.test', isRead: false, isFlagged: false, snippet: 'synthetic' } }
const refs = [mailChatReference(item(1)), mailChatReference(item(2))]
async function main() {
  check(MAIL_CHAT_FOLDER_LABELS.all === '全邮箱' && MAIL_CHAT_PLAN_SYSTEM.includes('TestFlight') && MAIL_CHAT_PLAN_SYSTEM.includes('history 默认'), 'planner documents whole mailbox default and TestFlight literal term')
  const oldDefault = { ...base, folder: 'inbox' as const, depth: 'recent' as const }
  const automatic = { folder: 'auto' as const, depth: 'auto' as const }
  const resolved = resolveMailChatPlan(oldDefault, '查找TestFlight相关的邮件', automatic)
  check(resolved.folder === 'all' && resolved.depth === 'history', 'generic TestFlight question cannot inherit inbox/recent model defaults')
  check(resolveMailChatPlan({ ...base, folder: 'archive' }, '只在归档里找TestFlight', automatic).folder === 'archive', 'explicit natural-language location can narrow automatic range')
  check(resolveMailChatPlan(base, '找TestFlight', { folder: 'trash', depth: 'recent' }).folder === 'trash', 'manual location always wins')
  for (const kind of Object.keys(MAIL_CHAT_ACTION_LABELS)) {
    const operation = parseMailChatOperation({ kind, target: 'previous', sources: [1] })
    check(parseMailChatPlan(JSON.stringify({ ...base, operation })).operation?.kind === kind, 'whitelisted proposal ' + kind)
  }
  for (const bad of [null, [], {}, { kind: 'send', target: 'previous', sources: [] }, { kind: 'archive', target: 'allAccounts', sources: [] }, { kind: 'delete', target: 'previous', sources: [0] }, { kind: 'delete', target: 'previous', sources: [1.5] }, { kind: 'delete', target: 'previous', sources: [9] }, { kind: 'delete', target: 'previous', sources: [1, 1] }, { kind: 'delete', target: 'previous', sources: [], messageId: 'forged' }]) rejects(() => parseMailChatOperation(bad), 'malformed/forged operation rejected ' + JSON.stringify(bad))
  rejects(() => mailChatPendingAction({ kind: 'archive', target: 'results', sources: [1] }, refs), 'unseen result ordering cannot be guessed as an executable numbered target')
  rejects(() => mailChatPendingAction({ kind: 'archive', target: 'previous', sources: [3] }, refs), 'out of range reference cannot resolve')
  rejects(() => mailChatPendingAction({ kind: 'reply', target: 'previous', sources: [] }, refs), 'reply requires exactly one target')
  rejects(() => mailChatPendingAction({ kind: 'star', target: 'previous', sources: [] }, []), 'empty mail operation rejected')
  check(mailChatPendingAction({ kind: 'compose', target: 'results', sources: [] }, []).references.length === 0, 'global compose needs no fabricated mail')
  const counts = { request: 0, lookup: 0, read: 0 }, uploads: string[] = []
  let operation = { kind: 'archive', target: 'previous', sources: [2] }
  const port: MailChatPort = { scope: 'synthetic', request: async (system, user) => { counts.request++; uploads.push(user); check(system === MAIL_CHAT_PLAN_SYSTEM, 'action does not ask answer model to claim execution'); return JSON.stringify({ ...base, operation }) }, lookup: async () => { counts.lookup++; return { items: refs.map(ref => ref.item), notes: ['fake coverage'] } }, read: async () => { counts.read++; return '' } }
  const history: MailChatTurn[] = [{ id: 1, role: 'assistant', text: 'found', references: refs }]
  let reply = await new MailChatTask().run('把第2封归档', history, port, () => true)
  check(reply.action?.references[0].item.key === refs[1].item.key && reply.references.length === 1, 'previous source number binds exact captured mail')
  check(counts.request === 1 && counts.lookup === 0 && counts.read === 0, 'previous action only plans; no search body or write IO')
  check(reply.text.includes('尚未') && !reply.text.includes('已经归档'), 'deterministic proposal never claims execution')
  const uploaded = JSON.parse(uploads[0])
  check(uploaded.availableReferences.length === 2 && !/messageId|folderId|sourceId|accountId/.test(uploads[0]), 'planner sees bounded human metadata, never executable IDs')
  operation = { kind: 'markRead', target: 'results', sources: [] }
  reply = await new MailChatTask().run('把TestFlight相关邮件标已读', [], port, () => true)
  check(reply.action?.references.length === 2 && counts.lookup === 1 && counts.read === 0, 'result proposal binds only actual search hits')
  operation = { kind: 'folders', target: 'results', sources: [] }
  reply = await new MailChatTask().run('打开邮箱文件夹', [], port, () => true)
  check(reply.action?.kind === 'folders' && reply.references.length === 0 && counts.lookup === 1, 'folder handoff does not search random mails')
  operation = { kind: 'archive', target: 'previous', sources: [1] }
  try { await new MailChatTask().run('归档第一封', [...history, { id: 2, role: 'assistant', text: '本轮没有找到', references: [] }], port, () => true); throw new Error('missing rejection') } catch (error) { check(error instanceof Error && error.message.includes('编号'), 'previous action does not skip an empty latest turn to bind older mail') }
  try { await new MailChatTask().run('归档第一封', [{ ...history[0], referencesStale: true }], port, () => true); throw new Error('missing rejection') } catch (error) { check(error instanceof Error && error.message.includes('编号'), 'old read-only source links cannot be rebound after a mutation') }
  operation = { kind: 'archive', target: 'previous', sources: [8] }
  try { await new MailChatTask().run('归档第8封', history, port, () => true); throw new Error('missing rejection') } catch (error) { check(error instanceof Error && error.message.includes('编号'), 'unavailable selected number fails closed before execution') }
  const warningPort: MailChatPort = { ...port, request: async system => system === MAIL_CHAT_PLAN_SYSTEM ? JSON.stringify(base) : '合成结果 [1]', lookup: async () => ({ items: [item(1)], notes: ['范围说明', ...Array.from({ length: 14 }, (_, n) => '缓存与去重细节' + n), '账户不可用，目录未能完整读取', '已达到检索预算，更多位置未查询'] }) }
  const warnings = await new MailChatTask().run('查找TestFlight相关邮件', [], warningPort, () => true)
  check(warnings.notes.some(note => note.includes('账户不可用')) && warnings.notes.some(note => note.includes('更多位置未查询')), 'coverage budget keeps failures and unsearched locations ahead of low-priority cache detail')
  Script.exit({ suite: 'mail-chat-action-proposals', passed: checks.length, checks, liveMailReads: 0, liveModelCalls: 0, realMutations: 0 })
}
main().catch(error => Script.exit({ suite: 'mail-chat-action-proposals', failed: true, error: String(error) }))
