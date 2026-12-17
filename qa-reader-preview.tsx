// Full-screen, offline reader preview for native --capture-after screenshots.
import { Navigation, NavigationStack, Script, VStack, useState } from 'scripting'
import { MailDetail } from './classic-ui'
import { ExternalMessageView } from './external-ui'
import { validateAccount } from './external-validation'
const html = '<h2>让内容成为主角</h2><p>这是一封合成的离线邮件，用于核对真实阅读组件的排版与交互。</p><h3>What to Review</h3><ul><li>大标题与完整收发件人</li><li>圆角正文卡片</li><li>原生邮件操作</li><li>富文本与纯文本切换</li></ul><hr><p>不会连接任何真实账户，也不会发送或删除服务器邮件。</p>'
const sample = { id: 7, mailboxId: 1, fromAddress: 'team@example.com', fromName: 'Design Team', toAddress: 'preview@example.com', subject: '设计更新已经就绪，一起看看新的阅读体验。', receivedAt: '2026-11-28T15:40:00+08:00', bodyText: '让内容成为主角\n\n这是一封合成的离线邮件，用于核对真实阅读组件的排版与交互。\n\n大标题与完整收发件人\n圆角正文卡片\n原生邮件操作\n富文本与纯文本切换\n\n不会连接任何真实账户。', bodyHtml: html, isRead: false, isFlagged: false }
const external = validateAccount({ id: 'a'.repeat(32), provider: 'imap', address: 'preview@example.com', name: '离线只读', imap: { host: 'imap.example.com', port: 993 }, smtp: { host: 'smtp.example.com', port: 465 }, readOnly: true, createdAt: 1 })
export default function Preview({ appearance = 'dark', large = false, externalReader = false }: { appearance?: 'light' | 'dark'; large?: boolean; externalReader?: boolean }) {
  const dismiss = Navigation.useDismiss()
  const [mail, setMail] = useState(sample)
  return <NavigationStack preferredColorScheme={appearance}><VStack spacing={0} dynamicTypeSize={large ? 'xxxLarge' : 'large'} frame={{ maxWidth: 'infinity', maxHeight: 'infinity' }}>{externalReader ? <ExternalMessageView account={external} folderId="imap:SU5CT1g" message={{ ...sample, id: '5:7', folderId: 'imap:SU5CT1g', hasAttachments: false }} preview onBack={() => dismiss()} onUpdate={() => {}} /> : <MailDetail id={7} sample={mail} preview expectedMailboxId={1} mailboxes={[{ id: 1, address: 'preview@example.com' }]} onBack={() => dismiss()} onComplete={() => setMail({ ...mail, isRead: true })} completeLabel="完成（标为已读）" completeHint="Seek Mail 的完成为标记已读，仍保留在全部邮件中。" onUpdate={next => setMail({ ...sample, ...next })} />}</VStack></NavigationStack>
}
async function main() {
  await Navigation.present({ element: <Preview appearance={Script.queryParameters.appearance === 'light' ? 'light' : 'dark'} large={Script.queryParameters.large === true} externalReader={Script.queryParameters.external === true} />, modalPresentationStyle: 'fullScreen' })
  Script.exit({ offlinePreviewClosed: true, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0 })
}
if (Script.queryParameters.nativePreview === true) main()
