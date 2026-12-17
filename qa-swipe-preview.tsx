// Native gesture fixture only. All rows and confirmations are synthetic;
// no account loading, provider calls, credentials, cache writes or real mutations.
import { Navigation, NavigationStack, Script, List, Section, Text, Button, useState } from 'scripting'
import { SparkMailRow } from './spark-components'
import { seekUnified, externalUnified } from './aggregate-inbox'
import type { UnifiedMail } from './aggregate-inbox'
import type { ExternalAccount } from './external-types'
import { inboxActionCapabilities } from './inbox-actions'
const account: ExternalAccount = { id: 'a'.repeat(32), provider: 'imap', name: '离线邮箱', address: 'preview@example.test', readOnly: false, createdAt: 1, imap: { host: 'imap.example.test', port: 993 }, smtp: { host: 'smtp.example.test', port: 465 } }
const samples: UnifiedMail[] = [
  ...['右滑归档测试', '左滑删除测试', '取消删除测试', '连续处理测试', '滚动与轻滑测试'].map((subject, i) => externalUnified(account, { id: `1:${i + 1}`, folderId: 'imap:SU5CT1g', fromName: `离线测试 ${i + 1}`, fromAddress: 'sender@example.test', subject, snippet: '合成示例，不会修改任何真实邮件。', isRead: false, isFlagged: false, hasAttachments: false })),
  seekUnified({ id: 6, mailboxId: 1, fromAddress: 'seek@example.test', fromName: 'Seek 原生账户', subject: '首次确认创建归档文件夹', isRead: false }, [{ id: 1, address: 'seek@example.test' }]),
]
function SwipePreview() {
  const dismiss = Navigation.useDismiss()
  const [items, setItems] = useState(samples)
  const [archiveReady, setArchiveReady] = useState(false)
  const [status, setStatus] = useState('轻滑显示按钮；整段右滑归档，整段左滑进入删除确认。')
  async function remove(item: UnifiedMail) {
    if (!await Dialog.confirm({ title: '删除这封示例邮件？', message: '只修改离线示例，不连接任何服务器。', confirmLabel: '移除示例', cancelLabel: '取消' })) { setStatus('已取消删除，邮件仍保留'); return }
    setItems(old => old.filter(value => value.key !== item.key)); setStatus(`已移除示例：${item.subject}`)
  }
  async function complete(item: UnifiedMail) {
    if (item.sourceKind === 'seek' && !archiveReady) {
      if (!await Dialog.confirm({ title: '创建“归档”示例文件夹？', message: '仅模拟首次创建；取消后示例邮件保留，不连接服务器。', confirmLabel: '创建并归档', cancelLabel: '取消' })) { setStatus('已取消归档，邮件仍保留'); return }
      setArchiveReady(true)
    }
    setItems(old => old.filter(value => value.key !== item.key))
    setStatus(`已归档示例：${item.subject}`)
  }
  return <NavigationStack><List navigationTitle="滑动操作 · 离线验证" navigationBarTitleDisplayMode="inline" preferredColorScheme={Script.queryParameters.appearance === 'dark' ? 'dark' : 'light'} listStyle="plain" toolbar={{ cancellationAction: <Button title="关闭" action={() => dismiss()} />, primaryAction: <Button title="重置" action={() => { setItems(samples); setArchiveReady(false); setStatus('示例已重置') }} /> }}>
    <Section><Text font="subheadline" foregroundStyle="secondaryLabel">{status}</Text></Section>
    <Section>{items.map(item => { const capability = inboxActionCapabilities(item, [account]); return <SparkMailRow key={item.key} item={item} open={() => setStatus(`打开示例：${item.subject}`)} actions={{ complete: () => { void complete(item) }, remove: () => { void remove(item) }, completeLabel: capability.completeLabel, reason: capability.reason, disabled: false }} listRowInsets={0} /> })}</Section>
    <Section><Text font="caption" foregroundStyle="secondaryLabel">仅验证原生手势与按钮。生产操作的身份、确认、失败恢复与并发守卫由独立回归测试覆盖。</Text></Section>
  </List></NavigationStack>
}
async function main() { await Navigation.present({ element: <SwipePreview />, modalPresentationStyle: 'fullScreen' }); Script.exit({ offlineGestureFixture: true, liveMailMutations: 0 }) }
main()
