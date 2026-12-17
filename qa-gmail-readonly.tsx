import { Navigation, NavigationStack, Form, Section, Text, TextField, SecureField, Button, ProgressView, VStack, useState, useRef, useEffect } from 'scripting'
import { imapAdapter } from './external-imap'
import { externalAccountStore } from './external-store'
import { checkGmailReadOnly, emptyGmailReport, GmailCheckReport, GmailCheckStage } from './qa-gmail-core'

const stageLabels: Record<GmailCheckStage, string> = { validation: '核对输入与现有账户', authentication: '验证 Gmail TLS 登录', save: '保存只读账户到本机 Keychain', folders: '读取文件夹目录', headers: '读取最多20封邮件头', finished: '只读检查完成' }
function safeReason(report: GmailCheckReport): string {
  switch (report.errorCode) {
    case 'validation': return '输入不符合要求，或同一 Gmail 已在账户列表中。为避免覆盖现有配置，已停止；请核对地址及16位应用专用密码。'
    case 'auth': return '认证未通过或账户已变化。请核对 Google 应用专用密码、账户策略与 IMAP 权限。'
    case 'network': return '未能完成安全连接。请检查设备网络是否可访问 Gmail IMAP；没有自动重试。'
    case 'storage': return '本机安全存储未完成，或账户配置无法核对。请勿反复提交，先检查账户列表。'
    case 'too-large': return '服务器响应超过当前安全上限，已停止读取。'
    case 'protocol': return '服务器结果未通过协议校验。原始响应不会记录或显示。'
    case 'cancelled': return '已取消后续检查。已开始的连接会结束；若账户已保存，仍可在账户管理中移除。'
    default: return '检查未完成。原始错误不会记录或显示。'
  }
}
function GmailReadOnlyPage({ onReport }: { onReport: (report: GmailCheckReport) => void }) {
  const dismiss = Navigation.useDismiss()
  const [address, setAddress] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('凭据仅由你在此页填写；请勿发到聊天。')
  const [report, setReport] = useState<GmailCheckReport | null>(null)
  const lock = useRef(false); const cancelled = useRef(false); const active = useRef(true)
  useEffect(() => () => { active.current = false; cancelled.current = true }, [])
  async function connect() {
    if (lock.current || report?.savedReadOnly) return
    lock.current = true; cancelled.current = false; setBusy(true); setReport(null)
    const inputPassword = password
    setPassword('')
    try {
      const result = await checkGmailReadOnly(address, inputPassword, { store: externalAccountStore, adapter: imapAdapter }, { cancelled: () => cancelled.current || !active.current, onStage: stage => { if (active.current) setStatus(stageLabels[stage]) } })
      onReport(result)
      if (active.current) { setReport(result); setStatus(result.outcome === 'passed' ? 'Gmail 只读检查通过' : '本次检查已结束') }
    } finally { lock.current = false; if (active.current) setBusy(false) }
  }
  function close() {
    if (lock.current) { cancelled.current = true; setStatus('正在停止后续检查，请等待当前连接结束…'); return }
    setPassword(''); dismiss()
  }
  return <NavigationStack><Form navigationTitle="Gmail 只读登录测试" navigationBarTitleDisplayMode="inline" toolbar={{ cancellationAction: <Button title={busy ? '取消测试' : '关闭'} action={close} /> }}>
    <Section header={<Text>安全输入</Text>} footer={<Text>仅接受 Google 应用专用密码，不接受 Google 主密码或两步验证验证码。应用专用密码本身并非只读授权，本页强制只读。</Text>}>
      <TextField title="完整邮箱地址" value={address} onChanged={setAddress} keyboardType="emailAddress" textInputAutocapitalization="never" autocorrectionDisabled disabled={busy || Boolean(report?.savedReadOnly)} />
      <SecureField title="16位应用专用密码" value={password} onChanged={setPassword} textInputAutocapitalization="never" autocorrectionDisabled disabled={busy || Boolean(report?.savedReadOnly)} />
    </Section>
    <Section header={<Text>本次测试范围</Text>}>
      <Text>固定连接 imap.gmail.com:993，检查登录、文件夹和最多20封邮件的头信息。最多3次 TLS 会话，不自动重试。</Text>
      <Text>不读取正文或 MIME 附件，不显示主题/发件人，不发送、不标记、不删除、不加载远程图片。</Text>
      <Text>仅认证成功后保存为只读账户，凭据留在 Seek Mail 本机 Keychain。已有同一 Gmail 时停止，不覆盖现有配置。</Text>
    </Section>
    <Section>
      <Button title={busy ? '正在进行只读检查…' : '验证、保存只读账户并检查'} action={() => { void connect() }} disabled={busy || !address.trim() || !password.trim() || Boolean(report?.savedReadOnly)} buttonStyle="borderedProminent" frame={{ minHeight: 44 }} />
      {busy ? <ProgressView /> : null}<Text foregroundStyle="secondaryLabel">{status}</Text>
    </Section>
    {report ? <Section header={<Text>脱敏结果</Text>}><VStack alignment="leading" spacing={8}>
      <Text>认证：{report.authenticationPassed ? '通过' : '未通过'} · 只读账户保存：{report.savedReadOnly ? '已保存' : '未保存'}</Text>
      <Text>文件夹：{report.foldersPassed ? `${report.folderCount}个` : '未完成'} · 邮件头：{report.headersPassed ? `${report.messageHeaderCount}封` : '未完成'}</Text>
      <Text>正文读取0 · 发信0 · 邮件修改0 · 远程图片0</Text>
      {report.outcome !== 'passed' ? <Text foregroundStyle="secondaryLabel">{safeReason(report)}</Text> : null}
      <Text font="caption" foregroundStyle="secondaryLabel">回传仅包含状态、数量与固定错误代码；不包含邮箱地址、密码、邮件内容或服务器原始响应。点击完成后返回聊天。</Text>
      <Button title="完成并返回聊天" action={close} disabled={busy} />
    </VStack></Section> : null}
  </Form></NavigationStack>
}
export async function runGmailReadOnlyPage(): Promise<GmailCheckReport> {
  let report = emptyGmailReport()
  await Navigation.present({ element: <GmailReadOnlyPage onReport={next => { report = next }} />, modalPresentationStyle: 'fullScreen', isModalInPresentation: true })
  return report
}
