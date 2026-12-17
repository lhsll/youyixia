import { NavigationStack } from 'scripting'
import App, { Composer, Settings, MailDetail, UnreadView } from './ui'
import { ManagementHome, MailboxManagementView, MailboxDetailView, FolderTagView, ContactsView, FilterView, SignatureView, StorageView, AttachmentUploadView, MailOrganizationView } from './management'
import type { Mail, Mailbox } from './api'

const boxes: Mailbox[] = [{id:1,address:'hello@example.com',alias:'个人邮箱',status:1,sendDisabled:false,archiveCount:12,archiveLimit:100}]
const sample: Mail = {id:1,mailboxId:1,fromAddress:'team@example.com',fromName:'Seek Mail',toAddress:'hello@example.com',subject:'让邮件回到简单',bodyText:'这是一封用于检查阅读界面的示例邮件。\n\n正文可长按选择；预览不加载远程图片、不读密钥，也不改变服务器状态。\n\n配置密钥后，才能读取真实邮件。',isRead:false,hasAttachments:true,receivedAt:'2026-11-28T00:30:00+08:00'}
const rich = '<h2>一封更好读的邮件</h2><p>这里保留<strong>强调</strong>、<em>段落</em>和列表，去掉脚本、事件与原始样式。</p><ul><li>邮件 HTML 只用于展示</li><li>预览不连接任何图片服务器</li></ul><table><tr><th>内容</th><th>状态</th></tr><tr><td>纯文本与富文本</td><td>可切换</td></tr><tr><td>网页脚本与表单</td><td>已禁用</td></tr></table><p><img src="https://example.com/not-requested.png" alt="预览图片"></p><blockquote>所有内容都是离线示例，不是账号数据。</blockquote><p>正文较长时，可以在此阅读区域内滚动。系统深色模式会自动切换文字颜色。</p>'

export default function Preview({ screen = 'inbox', appearance }: { screen?: string; appearance?: 'light' | 'dark' }) {
  if (screen === 'compose') return <Composer boxes={boxes} preview appearance={appearance} />
  if (screen === 'settings') return <Settings connected={false} onChange={() => {}} preview />
  if (screen === 'inbox' || screen === 'setup') return <App preview setupPreview={screen === 'setup'} appearance={appearance} />
  const content = screen === 'rich' ? <MailDetail id={1} preview onUpdate={() => {}} sample={{...sample,bodyHtml:rich}} />
    : screen === 'detail' ? <MailDetail id={1} preview onUpdate={() => {}} sample={sample} />
    : screen === 'management' ? <ManagementHome boxes={boxes} preview onMailboxesChanged={() => {}} onCatalogChanged={() => {}} />
    : screen === 'mailboxes' ? <MailboxManagementView initial={boxes} preview />
    : screen === 'mailbox-detail' ? <MailboxDetailView mailbox={boxes[0]} preview />
    : screen === 'folders' ? <FolderTagView preview />
    : screen === 'contacts' ? <ContactsView preview />
    : screen === 'filters' ? <FilterView preview />
    : screen === 'signatures' ? <SignatureView boxes={boxes} preview />
    : screen === 'storage' ? <StorageView preview />
    : screen === 'upload' ? <AttachmentUploadView preview />
    : screen === 'organize' ? <MailOrganizationView mail={sample} preview onUpdate={() => {}} />
    : <UnreadView preview onUpdate={() => {}} />
  return <NavigationStack preferredColorScheme={appearance}>{content}</NavigationStack>
}
