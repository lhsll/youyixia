import { Navigation, NavigationStack, List, Section, Text, Button, useRef } from 'scripting'
import type { Folder } from './api'
import type { MailChatPendingAction } from './mail-chat-action-core'
import { MAIL_CHAT_ACTION_LABELS, mailChatGlobalAction } from './mail-chat-action-core'
import { spark } from './spark-theme'
const line = (value: string | undefined, max = 180) => (value || '').replace(/[\r\n\x00-\x1f\x7f]/g, ' ').slice(0, max)
export async function confirmMailChatAction(action: MailChatPendingAction): Promise<boolean> {
  const kind = action.kind, label = MAIL_CHAT_ACTION_LABELS[kind]
  const permanent = kind === 'delete' && action.references.some(ref => ref.item.sourceKind === 'seek')
  const targets = action.references.map((ref, index) => `${index + 1}. ${line(ref.item.subject) || '（无主题）'}\n${line(ref.item.accountLabel)} · ${line(ref.item.folderLabel) || '位置未核实'}\n${line(ref.item.fromAddress)} · ${line(ref.item.receivedAt, 64) || '日期未知'}`).join('\n\n')
  const impact = mailChatGlobalAction(kind) ? kind === 'compose' ? '本步只打开写信编辑器。收件人、内容与发送仍由你检查并确认，不会自动发送。' : kind === 'manage' ? '将打开 Seek Mail 邮箱管理。文件夹、标签、规则、联系人和签名等由原生页面管理；此处不会直接修改。外部邮箱功能以其文件夹页及服务商能力为准。' : '将选择邮箱并打开原生文件夹页；不会根据 AI 文字自动改动目录。' : kind === 'reply' || kind === 'forward' ? '只为这一封邮件打开编辑器，不自动发送。转发不自动附带附件；发送前仍需核对收件人和正文。' : kind === 'delete' ? permanent ? '警告：以下包含 Seek 邮件，将调用服务器删除接口，可能无法恢复；外部邮件仅移入服务商明确的垃圾箱。不会清空其他邮件，也不会自动重试。' : '将把这些外部邮件移入服务商明确的垃圾箱，不是永久删除，也不会清空其他邮件。不会自动重试。' : kind === 'archive' ? '将移入明确的归档文件夹，保留已读与星标。Seek 缺少“归档”文件夹时还会单独询问是否创建；不擅自创建。' : kind === 'move' || kind === 'restore' ? '当前仅支持 Seek 邮件安全移动；外部任意移动/恢复暂不支持。移动时仍需选择目标并确认；这不是服务端“撤销删除”，不可恢复的邮件无法通过此操作恢复。' : '将只修改下方邮件的已读或星标状态，不修改正文，也不发送邮件。'
  if (!await Dialog.confirm({ title: `${label}${action.references.length ? ` ${action.references.length} 封邮件？` : '？'}`, message: `${impact}${targets ? `\n\n仅限以下明确来源（不是全邮箱批量）：\n${targets}` : ''}`, confirmLabel: permanent ? '已了解风险，继续' : '核对后继续', cancelLabel: '取消' })) return false
  if (permanent) return Dialog.confirm({ title: '最后确认删除', message: `你确认删除上一步列明的 ${action.references.length} 封邮件。Seek 服务器删除可能不可恢复；网络结果不明时不会重试。`, confirmLabel: '确认删除', cancelLabel: '保留邮件' })
  return true
}
export function MailChatSeekFolderChooser({ folders }: { folders: Folder[] }) {
  const dismiss = Navigation.useDismiss(), lock = useRef(false)
  function choose(id: number | null) { if (lock.current) return; lock.current = true; dismiss({ id }) }
  return <NavigationStack><List navigationTitle="选择移动目标" navigationBarTitleDisplayMode="inline" tint={spark.blue} toolbar={{ cancellationAction: <Button title="取消" action={() => dismiss()} /> }}><Section footer={<Text>仅列出当前 Seek 账户的真实目录。选择后还会核对目标；不会新建文件夹。</Text>}><Button title="收件箱" action={() => choose(null)} />{folders.map(folder => <Button key={folder.id} title={folder.name} action={() => choose(folder.id)} />)}</Section></List></NavigationStack>
}
