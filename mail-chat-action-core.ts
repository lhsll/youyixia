/** Pure action proposals. A model never receives or supplies executable account/message IDs. */
import type { MailChatReference } from './mail-chat-core'
export const MAIL_CHAT_ACTION_LABELS = {
  markRead: '标为已读', markUnread: '标为未读', star: '添加星标', unstar: '取消星标',
  archive: '归档', delete: '删除', move: '移动邮件', restore: '移回收件箱',
  reply: '撰写回复', forward: '撰写转发', compose: '写新邮件', folders: '打开邮箱文件夹', manage: '打开邮箱管理',
} as const
export type MailChatActionKind = keyof typeof MAIL_CHAT_ACTION_LABELS
export type MailChatOperation = { kind: MailChatActionKind; target: 'results' | 'previous'; sources: number[] }
export type MailChatPendingAction = { kind: MailChatActionKind; references: MailChatReference[] }
export type MailChatActionOutcome = { text: string; consumed: boolean; invalidateReferences?: boolean }
export function parseMailChatOperation(value: unknown): MailChatOperation {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'kind,sources,target') throw new Error('无效的待确认操作。')
  const operation = value as MailChatOperation
  if (!Object.prototype.hasOwnProperty.call(MAIL_CHAT_ACTION_LABELS, operation.kind) || !['results', 'previous'].includes(operation.target) || !Array.isArray(operation.sources) || operation.sources.length > 8 || operation.sources.some(index => !Number.isInteger(index) || index < 1 || index > 8) || new Set(operation.sources).size !== operation.sources.length) throw new Error('无效的待确认操作。')
  return { kind: operation.kind, target: operation.target, sources: [...operation.sources] }
}
export function mailChatGlobalAction(kind: MailChatActionKind) { return kind === 'compose' || kind === 'folders' || kind === 'manage' }
export function mailChatPendingAction(operation: MailChatOperation, references: MailChatReference[]): MailChatPendingAction {
  if (operation.target === 'results' && operation.sources.length) throw new Error('本轮搜索尚未列出来源，不能预先按编号选择邮件。请先搜索并核对，再指定上一轮的邮件编号；未执行操作。')
  const selected = mailChatGlobalAction(operation.kind) ? [] : operation.sources.length ? operation.sources.map(index => {
    const ref = references[index - 1]
    if (!ref) throw new Error('指定的邮件编号不在当前来源中；未执行操作，请重新指定。')
    return ref
  }) : references.slice(0, 8)
  if (!mailChatGlobalAction(operation.kind) && !selected.length) throw new Error('没有可以操作的邮件，请先查找并核对来源。')
  if ((operation.kind === 'reply' || operation.kind === 'forward') && selected.length !== 1) throw new Error('回复或转发前，请明确指定一封邮件的来源编号。')
  return { kind: operation.kind, references: selected }
}
export function mailChatActionProposalText(action: MailChatPendingAction): string {
  const label = MAIL_CHAT_ACTION_LABELS[action.kind]
  if (mailChatGlobalAction(action.kind)) return `可以${label}。点击下方按钮进入原生页面；目前未修改任何邮件，也未发送邮件。`
  return `已准备${label}下方明确列出的 ${action.references.length} 封邮件。仅限这些来源，不代表全邮箱所有匹配；请先核对账户、位置和主题，再点击按钮确认。尚未提交任何修改或发送。`
}
