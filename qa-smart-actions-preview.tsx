import { Navigation, NavigationStack, useState } from 'scripting'
import { SparkReader } from './spark-reader'
import { htmlToText } from './mail/richtext'
/** No real account. preview guards copy, browser launch, images, cache and device network probing. */
export default function SmartActionsPreview({ appearance = 'light', large = false, kind = 'both' }: { appearance?: 'light' | 'dark'; large?: boolean; kind?: 'both' | 'code' | 'link' | 'ordinary' }) {
  const dismiss = Navigation.useDismiss(); const [rich, setRich] = useState(false)
  const bodyHtml = kind === 'ordinary' ? '<p>明天上午十点讨论本周计划。</p>' :
    (kind !== 'link' ? '<p>您的登录验证码是：</p><p><strong>004812</strong></p><p>请在 5 分钟内使用，不要分享给其他人。</p>' : '') +
    (kind !== 'code' ? '<p>如果你正在登录，请先核对目标域名。</p><a href="https://auth.example.com/verify?ticket=offline-fixture">确认本次登录</a>' : '')
  const mail = { subject: kind === 'ordinary' ? '本周计划' : '登录确认', fromName: '离线合成服务', fromAddress: 'security@example.com', toAddress: 'reader@example.com', receivedAt: '2026-12-06T22:00:00+08:00', bodyHtml, bodyText: htmlToText(bodyHtml), isRead: false, isFlagged: false }
  return <NavigationStack preferredColorScheme={appearance} dynamicTypeSize={large ? 'xxxLarge' : 'large'}><SparkReader mail={mail} plainText={mail.bodyText} accountLabel="合成预览账户" preview showRich={rich} remoteImages={false} setShowRich={setRich} onBack={dismiss} retry={() => {}} onRead={() => {}} onFlag={() => {}} /></NavigationStack>
}
