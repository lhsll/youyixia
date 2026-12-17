// 本机新邮件通知设置。只呈现本机偏好与系统通知入口；不读取邮件内容，也不发起网络请求。
// 后台通过单独的显式绑定页管理；打开本页不会部署或连接服务器。
import { List, Section, Text, Toggle, Button, NavigationLink, useState, useEffect, useRef } from 'scripting'
import { getMailNotificationPreferences, saveMailNotificationPreferences, subscribeMailNotifications, mailNotificationStatus, sendMailNotificationTest } from './mail-notifications'
import type { MailNotificationPreferences } from './mail-notifications'
import { spark } from './spark-theme'
import { MailBackgroundSettings } from './mail-background-settings'

// 与 mail-notifications.ts 的默认值一致；非预览的首帧也从安全默认开始，随后读取本机记录。
const DEFAULT_PREFERENCES: MailNotificationPreferences = { enabled: false, sound: true, activation: 0 }
// 预览用合成值：开启态才能看到“已开启”的行为说明，且不读写任何真实配置。
const PREVIEW_PREFERENCES: MailNotificationPreferences = { enabled: true, sound: true, activation: 0 }

function header(text: string) {
  return <Text font="footnote" fontWeight="semibold" foregroundStyle={spark.secondary}>{text}</Text>
}

export function MailNotificationSettings({ preview = false }: { preview?: boolean }) {
  const [preferences, setPreferences] = useState<MailNotificationPreferences>(() => preview ? { ...PREVIEW_PREFERENCES } : { ...DEFAULT_PREFERENCES })
  const [status, setStatus] = useState('')
  const [ready, setReady] = useState(preview)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  // 同步锁：同一轮事件循环里的第二次点击不能重复保存或重复发送测试。
  const lock = useRef(false)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    if (preview) return () => { mounted.current = false }
    let disposed = false
    // 主线程轮询、开关与基线变化都会走到这里；只用模块给出的状态刷新镜像。
    const sync = () => {
      if (disposed) return
      try {
        const next = getMailNotificationPreferences()
        const text = mailNotificationStatus()
        if (!mounted.current) return
        setPreferences(next); setStatus(text); setReady(true); setError('')
      } catch {
        if (mounted.current) { setError('通知设置暂不可读。请重开此页；不会自动改写原记录。'); setReady(false) }
      }
    }
    sync()
    let unsubscribe: (() => void) | undefined
    try { unsubscribe = subscribeMailNotifications(sync) } catch {
      if (mounted.current) setError(value => value || '通知状态暂不可订阅；开关仍可尝试保存。')
    }
    return () => {
      disposed = true; mounted.current = false
      try { unsubscribe?.() } catch { /* 取消订阅失败不影响已保存的设置 */ }
    }
  }, [preview])

  function change(patch: Partial<MailNotificationPreferences>) {
    if (lock.current || !ready) return
    // activation 由 save 负责；这里只传用户改动的字段与原有值，不猜测成功。
    const next: MailNotificationPreferences = { ...preferences, ...patch }
    if (preview) {
      setPreferences(next); setNotice('离线合成预览：未保存本机设置。')
      return
    }
    lock.current = true; setBusy(true); setError(''); setNotice('')
    try {
      saveMailNotificationPreferences(next)
      // 保存成功后再回读，让 activation 与基线以模块为准；失败则保持旧界面。
      let applied = next
      try { applied = getMailNotificationPreferences() } catch { /* 回读失败时沿用刚保存的值 */ }
      setPreferences(applied)
      try { setStatus(mailNotificationStatus()) } catch { /* 状态文案缺失不影响开关 */ }
      setNotice(patch.enabled === undefined
        ? '通知声音偏好已保存。'
        : next.enabled
          ? '已开启本机通知。下次同步只记录现有邮件头作为基线，不会补发旧邮件。'
          : '已关闭本机通知；普通收件同步不受影响。')
    } catch {
      if (mounted.current) setError('通知设置未能保存，已保持原状态。请稍后重试。')
    } finally {
      lock.current = false
      if (mounted.current) setBusy(false)
    }
  }

  async function test() {
    if (lock.current) return
    if (preview) { setNotice('离线合成预览：未发送任何测试通知。'); return }
    lock.current = true; setBusy(true); setNotice(''); setError('')
    try {
      const confirmed = await Dialog.confirm({
        title: '发送一条本机测试通知？',
        message: '将立即通过 iOS 在本机发送一条测试通知，不含任何邮件内容、发件人、验证码或凭据。是否显示、何时显示由系统通知权限与专注模式决定，Seek Mail 无法代你开启或伪造授权状态。',
        confirmLabel: '发送测试',
        cancelLabel: '取消',
      })
      if (!confirmed || !mounted.current) return
      const accepted = await sendMailNotificationTest()
      if (!mounted.current) return
      setNotice(accepted
        ? '已提交给系统，显示由系统通知/专注模式决定。'
        : '系统未接受本次测试通知。请检查 Scripting / iOS 的通知权限与专注模式后重试；这不代表已获得授权。')
    } catch {
      if (mounted.current) setNotice('测试通知未能提交给系统。这不代表已获得通知授权。')
    } finally {
      lock.current = false
      if (mounted.current) setBusy(false)
    }
  }

  const enabled = preferences.enabled
  const disabled = !ready || busy
  return <List navigationTitle="邮件通知" navigationBarTitleDisplayMode="inline" tint={spark.blue} listStyle="insetGroup">
    {error ? <Section><Text font="caption" foregroundStyle={spark.priority} fixedSize={{ horizontal: false, vertical: true }}>{error}</Text></Section> : null}
    <Section footer={<Text font="caption" foregroundStyle={spark.secondary} fixedSize={{ horizontal: false, vertical: true }}>检查只在本机进行：不改变服务器或本机的已读状态，也不上传任何邮件内容。系统通知权限由 Scripting / iOS 控制，已开启不等于一定显示。</Text>}>
      <Toggle title="邮件通知" systemImage="bell.badge" value={enabled} onChanged={(value: boolean) => { change({ enabled: value }) }} disabled={disabled} />
      <Toggle title="通知声音" systemImage="speaker.wave.2" value={preferences.sound} onChanged={(value: boolean) => { change({ sound: value }) }} disabled={disabled || !enabled} />
    </Section>
    {!preview && status ? <Section header={header('当前状态')}>
      <Text font="subheadline" foregroundStyle="label" fixedSize={{ horizontal: false, vertical: true }}>{status}</Text>
      <Text font="caption" foregroundStyle={spark.secondary} fixedSize={{ horizontal: false, vertical: true }}>由本机记录与最近一次同步决定；未开启、未同步或系统未授权时都可能显示为未就绪。</Text>
    </Section> : null}
    <Section header={header('开启后的行为')}>
      {enabled ? <Text font="subheadline" foregroundStyle="label" fixedSize={{ horizontal: false, vertical: true }}>总开关已开启：只在前台同步时提示新邮件。</Text> : null}
      <Text font="caption" foregroundStyle={spark.secondary} fixedSize={{ horizontal: false, vertical: true }}>本机检查跟随当前账户筛选；要检查全部账户，请在收件箱选择“全部账户”。仅在 Seek Mail 处于前台、脚本正在同步时检查；锁屏、切换 App 或退出脚本后停止，不做后台保活。</Text>
      <Text font="caption" foregroundStyle={spark.secondary} fixedSize={{ horizontal: false, vertical: true }}>首次观察某个邮箱（开启通知、账户或文件夹变化、长时间未同步后）只把现有邮件头记为基线，不为旧邮件补发通知；之后仅提示新出现的未读。</Text>
      <Text font="caption" foregroundStyle={spark.secondary} fixedSize={{ horizontal: false, vertical: true }}>前台空闲时每 120 秒检查一次；阅读邮件、打开面板、有操作或账户报错时暂停。打开收件箱或手动刷新同样会检查。</Text>
      <Text font="caption" foregroundStyle={spark.secondary} fixedSize={{ horizontal: false, vertical: true }}>只有每个邮箱的最新一页（最多 150 封）参与判断，不回溯整箱历史。仅按保守时间阈值提示新未读；时间缺失或异常可能漏报，不保证完整送达。</Text>
      <Text font="caption" foregroundStyle={spark.secondary} fixedSize={{ horizontal: false, vertical: true }}>通知在本机生成，不上传邮件内容、验证码、收发件人或凭据；通知正文只含必要的提示信息。</Text>
      <Text font="caption" foregroundStyle={spark.secondary} fixedSize={{ horizontal: false, vertical: true }}>本机去重记录只保存哈希与时间（开关偏好也只有开关、声音与激活时间），不含地址、主题或正文。</Text>
    </Section>
    <Section header={header('测试通知')} footer={<Text font="caption" foregroundStyle={spark.secondary} fixedSize={{ horizontal: false, vertical: true }}>测试与总开关无关，关闭状态也可用来确认系统权限与声音；不会读取或附带任何真实邮件。</Text>}>
      <Button title={busy ? '正在提交…' : '发送本机测试通知'} action={() => { void test() }} disabled={busy || !ready} frame={{ minHeight: 44 }} />
      {notice ? <Text font="caption" foregroundStyle="label" fixedSize={{ horizontal: false, vertical: true }} accessibilityIdentifier="seek-notification-settings-notice">{notice}</Text> : null}
    </Section>
    <Section header={header('服务器推送')} footer={<Text font="caption" foregroundStyle={spark.secondary} fixedSize={{ horizontal: false, vertical: true }}>本机开关不控制服务器。后台需单独确认凭据保存并绑定；未完成前不能视为已启用。双开可能重复提醒。</Text>}>
      <NavigationLink destination={<MailBackgroundSettings preview={preview} />}><Text>N1 后台提醒与安全绑定</Text></NavigationLink>
      <Text font="caption" foregroundStyle={spark.secondary} fixedSize={{ horizontal: false, vertical: true }}>配置 N1 后台服务后，可在关闭脚本时继续检查全部已绑定邮箱；推送仅含新未读数量。进入页面不会读取邮箱凭据或连接服务器。</Text>
    </Section>
    {preview ? <Section><Text font="caption" foregroundStyle={spark.secondary} fixedSize={{ horizontal: false, vertical: true }}>离线合成预览 · 未读取本机配置，未发送测试通知，未访问 Keychain、Storage 或网络。</Text></Section> : null}
  </List>
}
