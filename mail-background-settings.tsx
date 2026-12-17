// Administrative page. Mounting/previewing never reads account credentials or connects.
import { List, Section, Text, TextField, SecureField, Toggle, Button, useState, useRef, useEffect } from 'scripting'
import { parseBackgroundDeviceIds, MailBackgroundInputError } from './mail-background-core'
import { deployN1Background, queryN1BackgroundStatus, removeN1Background } from './mail-background-runtime'
import { spark } from './spark-theme'

export function MailBackgroundSettings({ preview = false }: { preview?: boolean }) {
  const [pushKey, setPushKey] = useState('')
  const [deviceText, setDeviceText] = useState('')
  const [sendOnly, setSendOnly] = useState(false)
  const [allDevices, setAllDevices] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('未查询 N1；不能据此判断后台服务是否已启用。')
  const [error, setError] = useState('')
  const lock = useRef(false), mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  async function run(kind: 'query' | 'deploy' | 'remove') {
    if (lock.current) return
    if (preview) { setNotice('离线合成预览：未读取凭据、未连接服务器、未发送通知。'); return }
    lock.current = true; setBusy(true); setError('')
    let accepted = false
    let deployed = false
    try {
      if (kind === 'query') {
        const status = await queryN1BackgroundStatus()
        if (mounted.current) setNotice(status.detail)
        return
      }
      if (kind === 'remove') {
        accepted = await Dialog.confirm({ title: '停用并移除 N1 后台配置？', message: '只停止 Seek Mail 独立提醒服务并取消其开机启动，删除该服务保存的邮箱凭据、推送订阅 Key 与去重记录。不影响普通收件同步，不改动或重启任何其他服务。订阅 Key 仍建议在 Tools → Remote Push 中停用。', confirmLabel: '停用并清除', cancelLabel: '取消' })
        if (!accepted || !mounted.current) return
        await removeN1Background()
        if (mounted.current) { setPushKey(''); setNotice('已确认停用并清除 N1 专属后台配置；普通收件同步不受影响。') }
        return
      }
      if (!sendOnly) throw new MailBackgroundInputError('请只使用 send-only 订阅 Key，不要填写主 API Key。')
      if (pushKey.trim().length < 16 || pushKey.trim().length > 4096 || !/^[\x21-\x7e]+$/.test(pushKey.trim())) throw new MailBackgroundInputError('请安全输入完整的可打印 ASCII send-only 订阅 Key。')
      const deviceIds = parseBackgroundDeviceIds(deviceText)
      if (!deviceIds.length && !allDevices) throw new MailBackgroundInputError('请填写指定设备 ID，或明确同意推送到全部已启用设备。')
      accepted = await Dialog.confirm({
        title: '将已连接邮箱的访问凭据保存到 N1？',
        message: '将读取全部已连接邮箱的最小配置，并经固定主机身份校验的 SSH/SFTP 保存至 N1 的 /opt/seek-mail-notifier（目录 700、文件 600）。包括 Seek API Key、IMAP 地址/主机/授权密码，以及微软 Client ID、访问与续期 Token；不传 SMTP、AI 配置、邮件缓存或正文。已有凭据可能包含写权限，但此服务仅执行只读查询。微软续期 Token 会在 N1 单独轮换保存；撤销授权或轮换时，手机或 N1 可能需要重新授权，不会自动互相同步。\n\n启用独立服务及开机启动，约每 120 秒检查一次收件箱。首次只建立基线；之后推送新未读数量，不含主题、发件人、正文或验证码。推送平台会收到通用数量提示。\n\n' + (deviceIds.length ? `仅向你填写的 ${deviceIds.length} 台设备发送。` : '向同一 Apple ID 下所有已开启推送的注册设备发送。') + '\n\n不改动其他容器。本机开关与后台独立，双开可能重复提醒；账户增删或重连后须重新绑定，手机移除账户不会自动撤销 N1 凭据。不能保证完整送达。',
        confirmLabel: '保存并启用 N1', cancelLabel: '暂不上传',
      })
      if (!accepted || !mounted.current) return
      const status = await deployN1Background({ pushKey, deviceIds, isCurrent: () => mounted.current })
      deployed = true
      if (mounted.current) setNotice(status.detail)
    } catch (caught) {
      if (mounted.current) setError(caught instanceof Error ? caught.message : '操作未能确认，请先查询状态，不要重复提交。')
    } finally {
      if (deployed && kind === 'deploy' && mounted.current) setPushKey('')
      lock.current = false
      if (mounted.current) setBusy(false)
    }
  }
  return <List navigationTitle="N1 后台提醒" navigationBarTitleDisplayMode="inline" listStyle="insetGroup" tint={spark.blue} interactiveDismissDisabled={busy} onAppear={() => { mounted.current = true; if (!lock.current) setBusy(false) }} onDisappear={() => { mounted.current = false; setPushKey('') }}>
    <Section header={<Text>部署状态</Text>} footer={<Text font="caption" foregroundStyle={spark.secondary}>打开此页不会访问服务器或读取已连接邮箱凭据。查询状态只读，不会自动安装、重启或发送推送。</Text>}>
      <Text font="subheadline" fixedSize={{ horizontal: false, vertical: true }}>{notice}</Text>
      <Button title={busy ? '正在处理…' : '查询 N1 状态'} action={() => { void run('query') }} disabled={busy} />
      {error ? <Text font="caption" foregroundStyle={spark.priority} fixedSize={{ horizontal: false, vertical: true }}>{error}</Text> : null}
    </Section>
    <Section header={<Text>推送绑定</Text>} footer={<Text font="caption" foregroundStyle={spark.secondary} fixedSize={{ horizontal: false, vertical: true }}>先在 Scripting 的 Tools → Remote Push 注册设备，再在 Subscription Keys 创建专用 send-only Key。只在这里安全输入，不要发到聊天。本页不把 Key 存到手机文件、Storage 或聊天记录；密钥格式不能证明权限，请勿使用主 Key。</Text>}>
      <SecureField title="send-only 订阅 Key" value={pushKey} onChanged={setPushKey} textInputAutocapitalization="never" autocorrectionDisabled disabled={busy} />
      <Toggle title="我使用的是 send-only 订阅 Key" value={sendOnly} onChanged={setSendOnly} disabled={busy} />
      <TextField title="设备 ID（可选，逗号分隔）" value={deviceText} onChanged={value => { setDeviceText(value); if (value.trim()) setAllDevices(false) }} textInputAutocapitalization="never" autocorrectionDisabled disabled={busy} />
      <Toggle title="未指定 ID 时，同意推送到全部已启用设备" value={allDevices} onChanged={setAllDevices} disabled={busy || !!deviceText.trim()} />
      <Button title="配置全部已连接邮箱并启用" action={() => { void run('deploy') }} disabled={busy || !sendOnly || !pushKey.trim() || !deviceText.trim() && !allDevices} />
    </Section>
    <Section header={<Text>范围与控制</Text>}>
      <Text font="caption" foregroundStyle={spark.secondary} fixedSize={{ horizontal: false, vertical: true }}>N1 独立服务只检查收件箱最新一页：Seek 每邮箱最多 50 封，IMAP / 微软每账户最多 150 封；每轮有来源预算和超时，异常账户退避，不保证实时或无遗漏。不会读归档、回收箱，不修改已读状态，不发送、移动或删除邮件。</Text>
      <Text font="caption" foregroundStyle={spark.secondary} fixedSize={{ horizontal: false, vertical: true }}>本机账户变更不会自动同步到 N1。新增、移除、重连账户后，请重新绑定；不再使用时应停用并清除 N1 配置。后台与本机提醒分别去重，同时开启可能重复。</Text>
      <Button title="停用并清除 N1 后台配置" role="destructive" action={() => { void run('remove') }} disabled={busy} />
    </Section>
    {preview ? <Section><Text font="caption">离线合成预览 · 无账户、网络或推送副作用。</Text></Section> : null}
  </List>
}
