// Offline render harness for the Spark settings surface. Synthetic accounts only.
import { SparkSettings } from './spark-settings'
import type { InboxPreferences } from './inbox-preferences'

type Page = 'home' | 'inbox' | 'appearance' | 'reading' | 'about'
const defaults: InboxPreferences = { appearance: 'system', listStyle: 'avatars', emphasizeStars: true }

export default function SettingsPreview({ page = 'home', mode = 'light', connected = true, empty = false, fail = false }: { page?: Page; mode?: 'light' | 'dark'; connected?: boolean; empty?: boolean; fail?: boolean }) {
  return <SparkSettings
    connected={connected}
    boxes={empty ? [] : [{ id: 1, address: 'hello@example.com', alias: '个人邮箱' }, { id: 2, address: 'team@example.com', alias: '工作邮箱' }]}
    accounts={empty ? [] : [{ id: 'preview-imap-account', provider: 'imap', address: 'archive@example.net', name: '归档邮箱', readOnly: true, createdAt: 0 }]}
    preview
    appearance={mode}
    richHtml
    remoteImages={false}
    onChange={() => {}}
    onAccountsChanged={() => {}}
    onReadingChange={() => {}}
    inboxPreferences={defaults}
    onInboxPreferencesChange={() => { if (fail) throw new Error('无法保存收件箱偏好，请稍后重试。') }}
    previewPage={page}
  />
}