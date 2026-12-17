import { Navigation, NavigationStack, Form, Section, Text, TextField, SecureField, Button, ProgressView, useState, useRef } from 'scripting'
import { ExternalErrorCode } from './external-types'
import { imapAdapter } from './external-imap'
import { GmailVerifyOnce, GmailVerifyOnceResult } from './qa-gmail-verify-once-core'

const codeText: Record<ExternalErrorCode | 'already_attempted', string> = {
  validation: '输入格式未通过本地检查；未发起连接。',
  auth: '服务器未接受认证；未自动重试。',
  network: '连接或 TLS 阶段未完成；请记录错误代码并停止重复尝试。',
  protocol: '服务器响应未通过协议校验；原始响应未保留。',
  'too-large': '服务器响应超过安全上限。',
  permission: '应用或系统网络权限未允许连接。',
  cancelled: '本次验证已取消。',
  storage: '仅验证流程不使用存储；出现存储错误请停止并报告。',
  unknown: '验证未完成；原始错误未保留。',
  already_attempted: '本页已经提交过一次；不会重试。',
}
const initialResult: GmailVerifyOnceResult = { outcome: 'not_run', stage: 'validation', imapConnectionsAttempted: 0, accountSaved: false, mailContentReads: 0, smtpConnections: 0, mutations: 0 }

function VerifyOncePage({ onResult }: { onResult: (result: GmailVerifyOnceResult) => void }) {
  const dismiss = Navigation.useDismiss()
  const [address, setAddress] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<GmailVerifyOnceResult>(initialResult)
  const attempted = useRef(false)
  const runner = useRef(new GmailVerifyOnce())

  async function submit() {
    if (attempted.current || busy) return
    attempted.current = true
    setBusy(true)
    const secret = password
    setPassword('')
    setAddress('')
    const next = await runner.current.run(address, secret, imapAdapter)
    setResult(next)
    onResult(next)
    setBusy(false)
  }

  const finished = result.outcome !== 'not_run'
  return <NavigationStack><Form navigationTitle="一次性 Gmail 连接验证" navigationBarTitleDisplayMode="inline" toolbar={{ cancellationAction: <Button title={busy ? '验证中…' : '关闭'} action={() => { if (!busy) dismiss() }} disabled={busy} /> }}>
    <Section header={<Text>安全输入</Text>} footer={<Text>请只在此页输入 Gmail 地址与16位应用专用密码。密码只用于当前内存中的一次验证；不写入 Keychain、文件或日志。</Text>}>
      <TextField title="完整 Gmail 地址" value={address} onChanged={setAddress} keyboardType="emailAddress" textInputAutocapitalization="never" autocorrectionDisabled disabled={busy || attempted.current} />
      <SecureField title="16位应用专用密码" value={password} onChanged={setPassword} textInputAutocapitalization="never" autocorrectionDisabled disabled={busy || attempted.current} />
    </Section>
    <Section header={<Text>本次操作范围</Text>}>
      <Text>最多提交一次。固定连接 imap.gmail.com:993，执行 TLS、IMAP 登录与只读 INBOX 检查；不自动重试。</Text>
      <Text>不保存或覆盖账户，不列目录、不读取邮件正文或附件、不发信、不修改邮件、不加载图片。</Text>
      <Text>结果仅显示连接阶段、固定错误类别和操作计数；不显示邮箱地址、密码、服务器原始信息。</Text>
    </Section>
    <Section>
      <Button title={busy ? '正在验证（不会重试）…' : finished ? '本页验证已结束' : '仅验证一次'} action={() => { void submit() }} disabled={busy || finished || !address.trim() || !password.trim()} buttonStyle="borderedProminent" frame={{ minHeight: 44 }} />
      {busy ? <ProgressView /> : null}
      {finished ? <Text foregroundStyle="secondaryLabel">{result.outcome === 'verified' ? '验证通过。' : result.outcome === 'blocked' ? '已阻止重复提交。' : '验证未通过。'}{result.errorCode ? ` ${codeText[result.errorCode]}` : ''}</Text> : <Text foregroundStyle="secondaryLabel">提交后本页不会提供重试按钮。可关闭页面返回聊天。</Text>}
      {finished ? <Text font="caption" foregroundStyle="secondaryLabel">IMAP连接：{result.imapConnectionsAttempted} · 账户保存：0 · 邮件正文/附件读取：0 · SMTP：0 · 邮件修改：0</Text> : null}
      {finished ? <Button title="完成并返回聊天" action={dismiss} disabled={busy} /> : null}
    </Section>
  </Form></NavigationStack>
}

export async function runGmailVerifyOncePage(): Promise<GmailVerifyOnceResult> {
  let result = initialResult
  await Navigation.present({ element: <VerifyOncePage onResult={next => { result = next }} />, modalPresentationStyle: 'fullScreen', isModalInPresentation: true })
  return result
}
