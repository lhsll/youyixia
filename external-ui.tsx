import { Navigation, NavigationLink, NavigationStack, List, Form, Section, Text, Button, TextField, SecureField, Picker, Toggle, VStack, HStack, ProgressView, useState, useEffect, useRef, useMemo } from 'scripting'
import { ExternalAccount, ExternalAttachment, ExternalDraft, ExternalFolder, ExternalMailError, ExternalMessage, ExternalSecret, ProviderSession, externalErrorText, externalMessageSummary } from './external-types'
import { externalAccountStore } from './external-store'
import { externalMailService } from './external-service'
import { AttachmentExportSession, createAttachmentExportData } from './external-export'
import { EXTERNAL_PRESETS, EXTERNAL_PROFILES, ExternalProfileId, PRESET_ENDPOINTS, externalAccountTypeLabel, newAccountId, normalizeExternalImapPassword, normalizeAddress, plainExternalBody, profileById, validateAccount, validateDraft } from './external-validation'
import { imapAdapter } from './external-imap'
import { withImapReadRetry } from './mail-network-retry'
import { beginMicrosoftAuthorization, completeMicrosoftAuthorization, MicrosoftDeviceAuthorization, microsoftAdapter } from './external-microsoft'
import { SparkReader, ReaderSection } from './spark-reader'
import { inlineImageDataUris } from './mail-inline-images'
import { ReaderDraft, readerDraft } from './reader-model'
import { MailLanguageEntry } from './mail-language-entry'
import { byteLabel, getReadingPreferences, safeFilename } from './preferences'
import { cacheGeneration, externalCacheId } from './mail-cache-bridge'
import type { ReaderRenderContext } from './mail-render-cache'

import { spark, sparkAccent as accent } from './spark-theme'
function errorText(error: unknown) { return externalErrorText(error) }
function shortDate(value?: string): string { if (!value) return ''; const date = new Date(value); return isNaN(date.getTime()) ? '' : date.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) }
function SecretInfo() { return <Text font="caption" foregroundStyle="secondaryLabel">密码、授权码和 OAuth Token 只保存在此脚本的本机 Keychain；不会写入邮件文件或日志。正文按需读取；开启本地缓存后，邮件头、保留期内正文及主动读取的附件会加密保存在本机，可在“同步与本地缓存”清除或关闭。IMAP 打开正文仍会下载整封 MIME。</Text> }

function AccountNameEditor({ account, onSaved }: { account: ExternalAccount; onSaved: () => void }) {
  const [name, setName] = useState(account.name || '')
  const [busy, setBusy] = useState(false); const [error, setError] = useState('')
  useEffect(() => { setName(account.name || '') }, [account.id, account.name])
  async function save() {
    if (busy) return
    setBusy(true); setError('')
    try { externalAccountStore.rename(account.id, name); onSaved() }
    catch (e) { setError(errorText(e)) } finally { setBusy(false) }
  }
  const changed = name.trim() !== (account.name || '').trim()
  return <VStack alignment="leading" spacing={5}>
    <TextField title="显示名称" value={name} onChanged={setName} disabled={busy} />
    <HStack spacing={8}>
      <Button title="保存名称" action={() => { void save() }} disabled={busy || !changed} frame={{ minHeight: 44 }} />
      {error ? <Text font="caption" foregroundStyle="secondaryLabel">{error}</Text> : null}
    </HStack>
    <Text font="caption" foregroundStyle="secondaryLabel">仅本机显示名；留空则显示默认名称。</Text>
  </VStack>
}

export function ExternalAccountsView({ onAccountsChanged }: { onAccountsChanged?: (accounts: ExternalAccount[]) => void } = {}) {
  const [accounts, setAccounts] = useState<ExternalAccount[]>([])
  const [pendingIds, setPendingIds] = useState<string[]>([])
  const [error, setError] = useState('')
  function reload() { try { const found = externalAccountStore.list(); const pending = found.filter(account => externalMailService.pending(account)).map(account => account.id); setAccounts(found); setPendingIds(pending); setError(''); onAccountsChanged?.(found) } catch (e) { setAccounts([]); setPendingIds([]); setError(errorText(e)) } }
  useEffect(() => { reload() }, [])
  async function remove(account: ExternalAccount) {
    if (!await Dialog.confirm({ title: '移除此邮箱？', message: `${account.address} 的本机凭据将从 Keychain 删除，不会删除邮件服务器上的邮件。若有发送结果待核对锁，锁会保留以避免重复发送。`, confirmLabel: '移除账户', cancelLabel: '取消' })) return
    try { externalAccountStore.remove(account.id); reload() } catch (e) { setError(errorText(e)) }
  }
  return <NavigationStack><List navigationTitle="其他邮箱账户" navigationBarTitleDisplayMode="inline" tint={accent} listStyle="insetGroup">
    <Section header={<Text>账户</Text>} footer={<SecretInfo />}>
      {accounts.map(account => <NavigationLink key={account.id} title={`${account.name || externalAccountTypeLabel(account)} · ${account.address}`} destination={<ExternalInboxView account={account} />} />)}
      {!accounts.length ? <Text foregroundStyle="secondaryLabel">还没有连接其他邮箱。</Text> : null}
      <NavigationLink title="添加邮箱账户" destination={<AddExternalAccount onSaved={reload} />} />
    </Section>
    {accounts.map(account => <Section key={`manage-${account.id}`} title={account.address}>
      <Text font="caption" foregroundStyle="secondaryLabel">{externalAccountTypeLabel(account)} · {account.readOnly ? '只读' : '允许标记和发送'}</Text>
      <AccountNameEditor account={account} onSaved={reload} />
      {pendingIds.includes(account.id) ? <Text font="caption" foregroundStyle="secondaryLabel">上次发送结果待核对；连接后请先检查网页端“已发送邮件”。</Text> : null}
      <Button title="移除账户" role="destructive" action={() => { void remove(account) }} frame={{ minHeight: 44 }} />
    </Section>)}
    {error ? <Section><Text foregroundStyle="secondaryLabel">{error}</Text></Section> : null}
    <Section><Text font="caption" foregroundStyle="secondaryLabel">原有 Seek Mail 账户和功能保持独立。QQ/Gmail 与企业邮箱使用 IMAP/SMTP 授权码或应用专用密码；iCloud 预设仅收信；微软使用 OAuth 设备授权。</Text></Section>
  </List></NavigationStack>
}

function AddExternalAccount({ onSaved }: { onSaved: () => void }) {
  const dismiss = Navigation.useDismiss()
  const [profile, setProfile] = useState<ExternalProfileId>('qq')
  const [zohoRegion, setZohoRegion] = useState('global')
  const [address, setAddress] = useState(''); const [name, setName] = useState('')
  const [password, setPassword] = useState(''); const [clientId, setClientId] = useState('')
  const [imapHost, setImapHost] = useState(''); const [imapPort, setImapPort] = useState('993')
  const [smtpHost, setSmtpHost] = useState(''); const [smtpPort, setSmtpPort] = useState('465')
  const [readOnly, setReadOnly] = useState(true); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [connectionStatus, setConnectionStatus] = useState('')
  const [flow, setFlow] = useState<MicrosoftDeviceAuthorization | null>(null); const cancelled = useRef(false); const connectLock = useRef(false)
  useEffect(() => () => { cancelled.current = true }, [])
  const selectedProfile = profileById(profile) || profileById('imap')!
  const selectedPreset = selectedProfile.presetId ? EXTERNAL_PRESETS[selectedProfile.presetId] : undefined
  const editableHosts = selectedProfile.id === 'imap' || !!selectedPreset?.editableHosts
  const passwordLabel = selectedPreset?.passwordLabel || (selectedProfile.provider === 'qq' ? 'QQ 邮箱授权码' : selectedProfile.provider === 'gmail' ? 'Google 应用专用密码' : '邮箱密码 / 应用专用密码')
  const fixedSmtp = selectedProfile.provider === 'qq' || selectedProfile.provider === 'gmail' ? PRESET_ENDPOINTS[selectedProfile.provider].smtp : undefined
  const submitDisabled = busy || (selectedProfile.provider === 'microsoft'
    ? !clientId.trim()
    : !address.trim() || !password.trim() || (editableHosts && !imapHost.trim()) || (!readOnly && !(selectedPreset?.smtp || fixedSmtp || smtpHost.trim())))
  function changeProfile(value: string) {
    const next = profileById(value)
    if (!next) return
    setProfile(next.id); setPassword(''); setFlow(null); setError(''); setConnectionStatus('')
    const nextPreset = next.presetId ? EXTERNAL_PRESETS[next.presetId] : undefined
    if (nextPreset?.readOnlyOnly) setReadOnly(true)
    if (nextPreset?.imap) { setImapHost(nextPreset.imap.host); setImapPort(String(nextPreset.imap.port)) }
    else if (nextPreset) setImapHost('')
    if (nextPreset?.smtp) { setSmtpHost(nextPreset.smtp.host); setSmtpPort(String(nextPreset.smtp.port)) }
    else if (nextPreset) { setSmtpHost(''); setSmtpPort('465') }
    if (next.presetId === 'zoho') {
      const region = EXTERNAL_PRESETS.zoho.regions?.[0]
      if (region) changeZohoRegion(region.id)
    }
  }
  function changeZohoRegion(value: string) {
    const region = EXTERNAL_PRESETS.zoho.regions?.find(item => item.id === value)
    if (!region) return
    setZohoRegion(region.id); setImapHost(region.imap.host); setImapPort(String(region.imap.port)); setSmtpHost(region.smtp.host); setSmtpPort(String(region.smtp.port))
  }
  async function saveImapAccount() {
    if (selectedProfile.provider === 'microsoft') throw new ExternalMailError('validation', '请选择 IMAP 服务商。')
    const normalizedPassword = normalizeExternalImapPassword(selectedProfile.provider, password, selectedProfile.presetId)
    const fixed = selectedProfile.provider === 'qq' || selectedProfile.provider === 'gmail' ? PRESET_ENDPOINTS[selectedProfile.provider] : null
    const imapEndpoint = editableHosts
      ? { host: imapHost.trim(), port: Number(imapPort) }
      : selectedPreset?.imap || fixed?.imap || { host: imapHost.trim(), port: Number(imapPort) }
    const smtpEndpoint = editableHosts
      ? (smtpHost.trim() ? { host: smtpHost.trim(), port: Number(smtpPort) } : undefined)
      : selectedPreset
        ? selectedPreset.smtp
        : fixed?.smtp || (smtpHost.trim() ? { host: smtpHost.trim(), port: Number(smtpPort) } : undefined)
    const account = validateAccount({ id: newAccountId(), provider: selectedProfile.provider, address, name: name.trim() || selectedProfile.label, imap: imapEndpoint, smtp: smtpEndpoint, readOnly: selectedPreset?.readOnlyOnly ? true : readOnly, createdAt: Date.now() })
    const temporarySession: ProviderSession = { account, secret: { password: normalizedPassword }, saveSecret: () => { throw new ExternalMailError('auth', '此临时连接不支持凭据刷新。') } }
    try {
      const verified = await withImapReadRetry(() => imapAdapter.verify(temporarySession), {
        isCancelled: () => cancelled.current,
        onAttempt: attempt => { if (!cancelled.current) setConnectionStatus(`正在验证邮箱连接（第 ${attempt}/3 次尝试）…`) },
        onRetry: (attempt, delay) => { if (!cancelled.current) setConnectionStatus(`连接或读取超时，${delay / 1000} 秒后自动重试（第 ${attempt}/3 次尝试）…`) },
      })
      if (cancelled.current) throw new ExternalMailError('cancelled', '已取消邮箱连接。')
      if (normalizeAddress(verified.address) !== account.address) throw new ExternalMailError('protocol', '认证账户无法核对，未保存凭据。')
      // Never adopt a server-provided display name: only the local input or the
      // selected preset label may become the account name.
      externalAccountStore.save({ ...account, address: verified.address, name: name.trim() || selectedProfile.label }, { password: normalizedPassword })
    } finally { temporarySession.secret = {} }
  }
  async function authorizeMicrosoft() {
    cancelled.current = false
    const flow = await beginMicrosoftAuthorization(clientId, readOnly)
    setFlow(flow)
    try { Safari.openURL(flow.verificationUri) } catch {}
    // The device code is memory-only; never persist or log it.
    const secret: ExternalSecret = await completeMicrosoftAuthorization(flow, { isCancelled: () => cancelled.current })
    const temporary: ExternalAccount = validateAccount({ id: newAccountId(), provider: 'microsoft', address: 'pending@example.com', name: name.trim() || 'Microsoft', clientId: flow.clientId, tenant: 'common', readOnly: flow.readOnly, createdAt: Date.now() })
    const session: ProviderSession = { account: temporary, secret, saveSecret: next => { Object.assign(secret, next) } }
    const verified = await microsoftAdapter.verify(session)
    if (cancelled.current) throw new ExternalMailError('cancelled', '已取消微软授权。')
    externalAccountStore.save({ ...temporary, address: verified.address, name: name.trim() || 'Microsoft 账户' }, secret)
    setFlow(null)
  }
  async function connect() {
    if (connectLock.current) return
    connectLock.current = true; cancelled.current = false; setBusy(true); setError(''); setConnectionStatus('正在验证邮箱连接…')
    try {
      if (selectedProfile.provider === 'microsoft') await authorizeMicrosoft()
      else {
        if (!password.trim()) throw new ExternalMailError('validation', '请输入邮箱授权码或应用专用密码。')
        await saveImapAccount()
      }
      onSaved(); dismiss()
    } catch (e) { if (!cancelled.current) { setFlow(null); setError(errorText(e)) } } finally { connectLock.current = false; if (!cancelled.current) setBusy(false) }
  }
  return <NavigationStack><Form navigationTitle="添加邮箱" navigationBarTitleDisplayMode="inline" tint={accent} toolbar={{ cancellationAction: <Button title="取消" action={() => { cancelled.current = true; dismiss() }} /> }}>
    <Section header={<Text>服务商</Text>}>
      <Picker title="邮箱服务商" value={profile} onChanged={(value: string) => { changeProfile(value) }} disabled={busy}>
        {EXTERNAL_PROFILES.map(item => <Text key={item.id} tag={item.id}>{item.label}</Text>)}
      </Picker>
      {selectedProfile.provider !== 'microsoft' ? <><TextField title="邮箱地址" value={address} onChanged={setAddress} keyboardType="emailAddress" textInputAutocapitalization="never" autocorrectionDisabled disabled={busy} /><TextField title="账户显示名称（可选）" value={name} onChanged={setName} disabled={busy} /><SecureField title={passwordLabel} value={password} onChanged={setPassword} textInputAutocapitalization="never" autocorrectionDisabled disabled={busy} /></> : <><TextField title="微软应用 Client ID" value={clientId} onChanged={setClientId} textInputAutocapitalization="never" autocorrectionDisabled disabled={busy} /><TextField title="账户显示名称（可选）" value={name} onChanged={setName} disabled={busy} /><Text font="caption" foregroundStyle="secondaryLabel">使用设备代码登录。Token 只存 Keychain；无需 Client Secret。</Text></>}
      <Toggle title={selectedPreset?.readOnlyOnly ? '只读连接（此预设仅收信）' : '只读连接（建议首次使用）'} value={selectedPreset?.readOnlyOnly ? true : readOnly} onChanged={(value: boolean) => { if (!selectedPreset?.readOnlyOnly) setReadOnly(value) }} disabled={busy || !!selectedPreset?.readOnlyOnly} />
    </Section>
    {selectedProfile.provider !== 'microsoft' && selectedProfile.id === 'zoho' ? <Section header={<Text>Zoho 区域</Text>} footer={<Text>区域只用于预填；Zoho 公开帮助会按数据中心显示不同域名，区域主机不保证通用。请以账户“服务器配置详情”为准，并在下方修改主机。</Text>}>
      <Picker title="区域预填" value={zohoRegion} onChanged={(value: string) => { changeZohoRegion(value) }} disabled={busy}>
        {(selectedPreset?.regions || []).map(region => <Text key={region.id} tag={region.id}>{region.label}</Text>)}
      </Picker>
    </Section> : null}
    {selectedProfile.provider !== 'microsoft' && editableHosts ? <Section header={<Text>邮件服务器（直接 TLS）</Text>} footer={<Text>仅支持 IMAP 993 / SMTP 465 直连 TLS，不支持 STARTTLS。服务器必须有受信任的 TLS 证书。{selectedPreset?.editableHosts ? '请按服务商账户设置页填写实际服务器地址。' : ''}</Text>}>
      <TextField title="IMAP 主机" value={imapHost} onChanged={setImapHost} textInputAutocapitalization="never" autocorrectionDisabled disabled={busy} /><TextField title="IMAP TLS 端口" value={imapPort} onChanged={setImapPort} keyboardType="numberPad" disabled={busy} /><TextField title={readOnly ? 'SMTP 主机（只读可不填）' : 'SMTP 主机'} value={smtpHost} onChanged={setSmtpHost} textInputAutocapitalization="never" autocorrectionDisabled disabled={busy} /><TextField title="SMTP TLS 端口" value={smtpPort} onChanged={setSmtpPort} keyboardType="numberPad" disabled={busy} />
    </Section> : selectedProfile.provider !== 'microsoft' && selectedPreset?.imap ? <Section header={<Text>邮件服务器（只读）</Text>} footer={<Text>仅支持直接 TLS；服务器证书必须受信任。</Text>}>
      <Text>{selectedPreset.imap.host}:{selectedPreset.imap.port}</Text>
      {selectedPreset.smtp ? <Text>{selectedPreset.smtp.host}:{selectedPreset.smtp.port}</Text> : <Text>SMTP：不配置（此预设仅收信）</Text>}
    </Section> : null}
    {selectedProfile.provider === 'qq' ? <Section><Text>请先在 QQ 邮箱网页设置中开启 IMAP/SMTP 服务，并生成 16 位授权码。登录时使用完整邮箱地址 + 授权码，不要输入 QQ 账号密码。</Text></Section> : null}
    {selectedProfile.provider === 'gmail' ? <Section><Text>Google 要求使用 OAuth 登录。此 IMAP 兼容方式仅支持你自行生成的 16 位应用专用密码（需开启两步验证），粘贴时会自动去除分组空格；普通 Google 密码不接受，部分账户可能没有此选项。</Text></Section> : null}
    {selectedProfile.provider === 'microsoft' ? <Section><Text>需要你在 Microsoft Entra 注册“公共客户端 / Mobile and desktop applications”并启用允许公共客户端流，输入 Application (client) ID。授权页面会显示一次性验证码，完成后返回此应用。</Text>{flow ? <VStack alignment="leading" spacing={8}><Text font="headline">验证码：{flow.userCode}</Text><Text font="caption" foregroundStyle="secondaryLabel">在微软验证页面输入此验证码；请勿分享给他人。</Text><Button title="重新打开微软验证页面" action={() => { try { Safari.openURL(flow.verificationUri) } catch {} }} /></VStack> : null}</Section> : null}
    {selectedPreset ? <Section header={<Text>{selectedPreset.label} 设置提示</Text>}>{selectedPreset.guidance.map((line, index) => <Text key={index} font={index === 0 ? 'subheadline' : 'caption'} foregroundStyle="secondaryLabel">{line}</Text>)}</Section> : null}
    {selectedProfile.provider !== 'microsoft' ? <Section><Text font="caption" foregroundStyle="secondaryLabel">连接或空闲读取超时可自动重试最多 2 次（间隔 1 秒、2 秒）；但结果不明的 LOGIN 响应、认证、证书、权限错误与绝对超时上限不重试。取消或离开后不再发起下一次尝试。</Text></Section> : null}
    {busy ? <Section><ProgressView /><Text>{flow ? '等待微软设备授权…' : connectionStatus || '正在验证邮箱连接…'}</Text>{flow ? <Button title="取消授权等待" action={() => { cancelled.current = true }} /> : null}</Section> : null}
    {error ? <Section><Text foregroundStyle="secondaryLabel">{error}</Text></Section> : null}
    <Section><Button title={busy ? '正在连接…' : selectedProfile.provider === 'microsoft' ? '使用微软账号授权' : '验证并保存账户'} action={() => { void connect() }} disabled={submitDisabled} buttonStyle="borderedProminent" frame={{ minHeight: 44 }} /><SecretInfo /></Section>
  </Form></NavigationStack>
}

export function ExternalInboxView({ account, showClose = false, appearance }: { account: ExternalAccount; showClose?: boolean; appearance?: 'light' | 'dark' }) {
  const dismiss = Navigation.useDismiss()
  const [folders, setFolders] = useState<ExternalFolder[]>([]); const [folderId, setFolderId] = useState('')
  const [messages, setMessages] = useState<ExternalMessage[]>([]); const [cursor, setCursor] = useState(''); const [query, setQuery] = useState(''); const [search, setSearch] = useState('')
  const [loading, setLoading] = useState(false); const [loadingFolders, setLoadingFolders] = useState(true); const [error, setError] = useState('')
  const requestSeq = useRef(0); const paginationBusy = useRef(false); const inboxActive = useRef(true); const folderSeq = useRef(0)
  const [activeMail, setActiveMail] = useState<{ accountId: string; folderId: string; message: ExternalMessage } | null>(null)
  async function loadFolders() {
    const sequence = ++folderSeq.current
    const isCancelled = () => !inboxActive.current || sequence !== folderSeq.current
    setLoadingFolders(true); setError('')
    try { const found = await externalMailService.folders(account.id, isCancelled); if (!isCancelled()) { setFolders(found); setFolderId(old => old && found.some(f => f.id === old) ? old : found.find(f => /inbox/i.test(f.name))?.id || found[0]?.id || '') } }
    catch (e) { if (!isCancelled()) setError(errorText(e)) } finally { if (!isCancelled()) setLoadingFolders(false) }
  }
  async function load(more = false) {
    if (!folderId || (more && paginationBusy.current)) return
    const sequence = ++requestSeq.current; paginationBusy.current = true
    setLoading(true); setError('')
    if (!more) { setMessages([]); setCursor('') }
    try {
      const page = await externalMailService.list(account.id, { folderId, query: query || undefined, cursor: more ? cursor || undefined : undefined }, () => !inboxActive.current || sequence !== requestSeq.current)
      if (sequence !== requestSeq.current) return
      setMessages(old => more ? [...old, ...page.items.filter(item => !old.some(previous => previous.id === item.id))] : page.items)
      setCursor(page.nextCursor || '')
    } catch (e) { if (sequence === requestSeq.current) setError(errorText(e)) } finally { if (sequence === requestSeq.current) { setLoading(false); paginationBusy.current = false } }
  }
  useEffect(() => { inboxActive.current = true; void loadFolders(); return () => { inboxActive.current = false; requestSeq.current++; folderSeq.current++ } }, [account.id])
  useEffect(() => { if (!loadingFolders && folderId) void load(false); return () => { requestSeq.current++; paginationBusy.current = false } }, [folderId, query, loadingFolders])
  const folderName = folders.find(item => item.id === folderId)?.name || '邮件'
  function updateFromReader(origin: { accountId: string; folderId: string; message: ExternalMessage } | null, next: ExternalMessage) {
    if (!origin || origin.accountId !== account.id || next.id !== origin.message.id || next.folderId !== origin.folderId) return
    const originFolderId = origin.folderId; const originMessageId = origin.message.id
    setMessages(old => old.map(item => item.folderId === originFolderId && item.id === originMessageId ? externalMessageSummary(next) : item))
  }
  return <NavigationStack preferredColorScheme={appearance}><List navigationTitle={account.name || account.address} navigationBarTitleDisplayMode="inline" tint={accent} listStyle="insetGroup" refreshable={async () => { await loadFolders() }} navigationDestination={{ isPresented: activeMail !== null, onChanged: presented => { if (!presented) setActiveMail(null) }, content: activeMail ? <ExternalMessageView key={`${activeMail.accountId}:${activeMail.folderId}:${activeMail.message.id}`} account={account} folderId={activeMail.folderId} message={activeMail.message} onBack={() => setActiveMail(null)} onUpdate={next => { updateFromReader(activeMail, next) }} /> : <VStack /> }} toolbar={{ cancellationAction: showClose ? <Button title="关闭" action={() => dismiss()} /> : undefined, primaryAction: <Button title="写邮件" action={() => { void Navigation.present(<ExternalComposerView account={account} />) }} disabled={account.readOnly} /> }}>
    <Section footer={<Text>{account.address} · {account.readOnly ? '只读' : '可标记 / 发送'} · 可在设置中管理本地加密缓存</Text>}>
      <Picker title="文件夹" value={folderId} onChanged={setFolderId} disabled={loading || loadingFolders}>{folders.map(folder => <Text key={folder.id} tag={folder.id}>{folder.name}</Text>)}</Picker>
      <HStack spacing={8}><TextField title={account.provider === 'microsoft' ? '搜索主题' : '搜索主题或正文'} value={search} onChanged={setSearch} onSubmit={() => setQuery(search.trim())} submitLabel="search" autocorrectionDisabled textInputAutocapitalization="never" disabled={loading} /><Button title="搜索" action={() => setQuery(search.trim())} disabled={loading} /></HStack>
    </Section>
    {loadingFolders || loading ? <Section><ProgressView /><Text foregroundStyle="secondaryLabel">正在同步…</Text></Section> : null}
    {error ? <Section><Text foregroundStyle="secondaryLabel">{error}</Text><Button title="重试" action={() => { void loadFolders() }} /></Section> : null}
    {!loading && !error && !messages.length && folderId ? <Section><Text foregroundStyle="secondaryLabel">此文件夹中没有邮件。</Text></Section> : null}
    {messages.length ? <Section header={<Text>{folderName}</Text>}>{messages.map(mail => <Button key={mail.id} action={() => setActiveMail({ accountId: account.id, folderId, message: mail })} buttonStyle="plain"><HStack spacing={8}><VStack alignment="leading" spacing={4}><Text foregroundStyle="label" fontWeight={mail.isRead ? 'regular' : 'semibold'} lineLimit={1}>{mail.fromName || mail.fromAddress || '未知发件人'}</Text><Text foregroundStyle="label" font="subheadline" lineLimit={1}>{mail.subject || '（无主题）'}</Text><Text font="caption" foregroundStyle="secondaryLabel" lineLimit={2}>{mail.snippet || ''}</Text></VStack><Text font="caption" foregroundStyle="secondaryLabel">{shortDate(mail.receivedAt)}</Text></HStack></Button>)}</Section> : null}
    {cursor ? <Section><Button title="加载更早邮件" action={() => { void load(true) }} disabled={loading} /></Section> : null}
  </List></NavigationStack>
}

export function ExternalMessageView({ account, folderId, message, onUpdate, preview = false, onBack, onComplete, completeLabel, completeHint, onDelete, inboxBusy = false, inboxLocked = false, onInboxUnlock }: { account: ExternalAccount; folderId: string; message: ExternalMessage; onUpdate: (mail: ExternalMessage) => void; preview?: boolean; onBack?: () => void; onComplete?: () => void; completeLabel?: string; completeHint?: string; onDelete?: () => void; inboxBusy?: boolean; inboxLocked?: boolean; onInboxUnlock?: () => void }) {
  const [mail, setMail] = useState(message); const [loading, setLoading] = useState(!preview); const [error, setError] = useState(''); const [operationError, setOperationError] = useState(''); const [reading] = useState(() => preview ? { rich: true, remoteImages: false } : getReadingPreferences()); const [showRich, setShowRich] = useState(reading.rich)
  const inlineImages = useMemo(() => inlineImageDataUris(mail.attachments), [mail.attachments])
  const [renderContext, setRenderContext] = useState<ReaderRenderContext | undefined>(undefined)
  const [uncertain, setUncertain] = useState(false)
  const [flagBusy, setFlagBusy] = useState(false); const flagLock = useRef(false)
  const [attachmentBusy, setAttachmentBusy] = useState(false); const [downloadState, setDownloadState] = useState<Record<string, string>>({})
  const viewActive = useRef(false); const requestSeq = useRef(0)
  const exportSession = useRef<AttachmentExportSession<Data> | null>(null)
  function isCurrent(sequence: number) { return viewActive.current && requestSeq.current === sequence }
  async function load(force=false) {
    if (preview || flagLock.current || exportSession.current?.busy) return
    const sequence = ++requestSeq.current
    setLoading(true); setError(''); setDownloadState({})
    try { const scope = externalMailService.cacheScope(account.id), generation = cacheGeneration(scope); const full = await externalMailService.getForReader(account.id, folderId, message.id,force); if (isCurrent(sequence)) { setRenderContext({ scope, id: externalCacheId(folderId, message.id), generation, meta: { receivedAt: full.receivedAt, isRead: full.isRead, isFlagged: full.isFlagged } }); setMail(full); onUpdate(externalMessageSummary(full)) } }
    catch (e) { if (isCurrent(sequence)) setError(errorText(e)) }
    finally { if (isCurrent(sequence)) setLoading(false) }
  }
  async function flags(patch: { isRead?: boolean; isFlagged?: boolean }) {
    if (!viewActive.current || flagLock.current || loading || exportSession.current?.busy || uncertain || account.readOnly || inboxBusy || inboxLocked) return
    if (preview) { const next = { ...mail, ...patch }; setMail(next); onUpdate(externalMessageSummary(next)); return }
    const sequence = requestSeq.current
    flagLock.current = true; setFlagBusy(true); setOperationError('')
    try { const next = await externalMailService.flags(account.id, folderId, mail.id, patch); if (isCurrent(sequence)) { setMail(next); onUpdate(externalMessageSummary(next)) } }
    catch (e) { if (isCurrent(sequence)) { setOperationError(errorText(e)); if (!(e instanceof ExternalMailError) || e.uncertain || ['network', 'unknown'].includes(e.code)) setUncertain(true) } }
    finally { flagLock.current = false; if (isCurrent(sequence)) setFlagBusy(false) }
  }
  async function exportAttachment(item: ExternalAttachment) {
    const session = exportSession.current
    if (preview || !session?.active || session.busy || loading || flagLock.current) return
    setAttachmentBusy(true); setDownloadState(old => ({ ...old, [item.id]: '正在准备…' }))
    try {
      const result = await session.run(item, () => externalMailService.attachment(account.id, mail, item))
      if (session.active && (result === 'saved' || result === 'cancelled')) setDownloadState(old => ({ ...old, [item.id]: result === 'saved' ? '已交给系统保存' : '已取消导出' }))
    } catch (e) { if (session.active) setDownloadState(old => ({ ...old, [item.id]: `导出未完成：${errorText(e)}` })) }
    finally { if (session.active) setAttachmentBusy(false) }
  }
  useEffect(() => {
    viewActive.current = true
    const session = new AttachmentExportSession<Data>({ createData: createAttachmentExportData, save: (data, name) => DocumentPicker.exportFiles({ files: [{ data, name }] }) })
    exportSession.current = session
    if (!preview) void load()
    return () => { viewActive.current = false; requestSeq.current++; session.dispose(); if (exportSession.current === session) exportSession.current = null }
  }, [account.id, message.id, folderId, preview])
  async function composeFrom(kind: 'reply' | 'forward') {
    if (preview || account.readOnly || loading || flagBusy || attachmentBusy) return
    await Navigation.present({ element: <ExternalComposerView account={account} initialDraft={readerDraft(kind, mail, plainExternalBody(mail))} />, isModalInPresentation: true })
  }
  async function unlock() {
    if (await Dialog.confirm({ title: '已核对服务商记录？', message: '仅在确认上一操作没有执行后解锁。此处不会自动重试。', confirmLabel: '已核对，解锁', cancelLabel: '保持锁定' })) { setUncertain(false); setOperationError('') }
  }
  return <SparkReader renderContext={renderContext} languageCurrent={() => preview || !!renderContext?.scope && externalMailService.cacheScope(account.id) === renderContext.scope} mail={mail} inlineImages={inlineImages} plainText={plainExternalBody(mail) || mail.snippet || ''} accountLabel={account.address} loading={loading} busy={flagBusy || attachmentBusy || inboxBusy} error={error} operationError={operationError} preview={preview} readOnly={account.readOnly} uncertain={uncertain || inboxLocked} showRich={showRich} remoteImages={reading.remoteImages} setShowRich={setShowRich} onBack={onBack} retry={() => { void load(true) }} onRead={() => { void flags({ isRead: !mail.isRead }) }} onFlag={() => { void flags({ isFlagged: !mail.isFlagged }) }} onComplete={onComplete} completeLabel={completeLabel} completeHint={completeHint} onDelete={onDelete} onReply={!preview && !account.readOnly ? () => { void composeFrom('reply') } : undefined} onForward={!preview && !account.readOnly ? () => { void composeFrom('forward') } : undefined}
    recovery={inboxLocked ? <ReaderSection title="操作结果待核对"><Text font="subheadline" foregroundStyle={spark.secondary}>请先检查源文件夹、归档或垃圾箱，确认上一操作结果后解锁。</Text><Button title="已核对，解锁" action={onInboxUnlock || (() => {})} disabled={!onInboxUnlock} frame={{ minHeight: 44 }} /></ReaderSection> : uncertain ? <ReaderSection title="操作结果待核对"><Text font="subheadline" foregroundStyle={spark.secondary}>标记可能已更新。请先到服务商核对，写操作已锁定。</Text><Button title="已核对，解锁" action={() => { void unlock() }} frame={{ minHeight: 44 }} /></ReaderSection> : undefined}
    attachments={!loading && mail.hasAttachments ? <ReaderSection title="附件"><VStack alignment="leading" spacing={14}>{mail.attachments?.map(item => <VStack key={item.id} alignment="leading" spacing={6}><Text textSelection>{safeFilename(item.filename)}</Text><Text font="caption" foregroundStyle={spark.secondary}>{item.contentType} · {byteLabel(item.size)}{item.isInline ? ' · 内嵌' : ''}</Text>{downloadState[item.id] ? <Text font="caption" foregroundStyle={spark.secondary}>{downloadState[item.id]}</Text> : null}<Button title="导出到文件" action={() => { void exportAttachment(item) }} disabled={preview || loading || flagBusy || attachmentBusy} frame={{ minHeight: 44 }} /></VStack>)}</VStack><Text font="caption" foregroundStyle={spark.secondary}>{mail.attachments?.length ? '单文件上限 8 MiB；主动读取后可进入加密 LRU 缓存，经系统面板保存，不自动打开。回复与转发不包含附件。' : '这封邮件含有附件，但此服务当前不支持应用内导出，请使用官方客户端。'}</Text></ReaderSection> : undefined}
  />
}

export function ExternalComposerView({ account, initialDraft }: { account: ExternalAccount; initialDraft?: ReaderDraft }) {
  const dismiss = Navigation.useDismiss()
  const [to, setTo] = useState(initialDraft?.to || ''); const [cc, setCc] = useState(''); const [bcc, setBcc] = useState(''); const [subject, setSubject] = useState(initialDraft?.subject || ''); const [body, setBody] = useState(initialDraft?.body || ''); const [busy, setBusy] = useState(false); const [sent, setSent] = useState(false); const [error, setError] = useState('')
  const sendLock = useRef(false); const [pending, setPending] = useState(false)
  const languageSession = useRef<ProviderSession | null>(null)
  function languageCurrent(): boolean {
    if (sendLock.current || account.readOnly) return false
    try {
      if (!languageSession.current) languageSession.current = externalAccountStore.session(account.id)
      if (languageSession.current.account.id !== account.id || languageSession.current.account.readOnly) return false
      externalAccountStore.assertCurrent(languageSession.current); return true
    } catch { return false }
  }
  function refreshPending() { try { setPending(externalMailService.pending(account)) } catch (e) { setPending(true); setError(errorText(e)) } }
  useEffect(() => { refreshPending() }, [account.id])
  async function send() {
    if (sendLock.current || busy || sent || pending) return
    sendLock.current = true; setBusy(true); setError('')
    try {
      const toList = to.split(/[,;，；\n]+/).map(s => s.trim()).filter(Boolean)
      const ccList = cc.split(/[,;，；\n]+/).map(s => s.trim()).filter(Boolean)
      const bccList = bcc.split(/[,;，；\n]+/).map(s => s.trim()).filter(Boolean)
      const draft: ExternalDraft = validateDraft({ to: toList, cc: ccList, bcc: bccList, subject, body })
      if (!await Dialog.confirm({ title: '发送邮件？', message: `发件人：${account.address}\n收件人：${draft.to.join(', ')}\n抄送：${draft.cc.join(', ') || '无'}\n密送：${draft.bcc.join(', ') || '无'}\n主题：${draft.subject}\n\n将发送真实邮件，不会自动重试。`, confirmLabel: '发送', cancelLabel: '取消' })) return
      await externalMailService.send(account.id, draft)
      setSent(true)
      await Dialog.alert({ title: '邮件已交给服务商', message: '服务商已接受发送请求；这不代表收件方已送达。' })
      dismiss()
    } catch (e) { setError(errorText(e)); refreshPending() }
    finally { sendLock.current = false; setBusy(false) }
  }
  async function acknowledge() {
    try {
      if (await Dialog.confirm({ title: '解除发送锁？', message: '只有确认已核对网页端且不会重复发送时，才解除待核对状态。', confirmLabel: '解除', cancelLabel: '保留锁定' })) { externalMailService.acknowledgePending(account); setPending(false); setError('') }
    } catch (e) { setError(errorText(e)) }
  }
  return <NavigationStack><List navigationTitle="写邮件" navigationBarTitleDisplayMode="inline" listStyle="plain" scrollContentBackground="hidden" background={spark.background} tint={accent} toolbar={{ cancellationAction: <Button title="关闭" action={() => dismiss()} disabled={busy} />, primaryAction: <Button title={busy ? '发送中…' : '发送'} action={() => { void send() }} disabled={busy || sent || pending || account.readOnly} /> }}>
    <Section><Text font="caption" foregroundStyle="secondaryLabel">发件账户：{account.address} · 纯文本 · 无附件</Text></Section>
    <Section><TextField title="收件人" value={to} onChanged={setTo} keyboardType="emailAddress" textInputAutocapitalization="never" autocorrectionDisabled disabled={busy || sent} /><TextField title="抄送" value={cc} onChanged={setCc} keyboardType="emailAddress" textInputAutocapitalization="never" autocorrectionDisabled disabled={busy || sent} /><TextField title="密送" value={bcc} onChanged={setBcc} keyboardType="emailAddress" textInputAutocapitalization="never" autocorrectionDisabled disabled={busy || sent} /><TextField title="主题" value={subject} onChanged={setSubject} disabled={busy || sent} /></Section>
    <Section><TextField title="写下正文…" value={body} onChanged={setBody} font="body" axis="vertical" lineLimit={{ min: 8, max: 20 }} listRowSeparator="hidden" disabled={busy || sent} /></Section>
    <Section footer={<Text>仅处理本页正文，预览后可确认替换；不会改变收发件人、主题或自动发送。</Text>}><MailLanguageEntry text={body} mode="writing" disabled={busy || sent || pending || account.readOnly} current={languageCurrent} onApply={setBody} /></Section>
    {error || pending ? <Section>{error ? <Text foregroundStyle="secondaryLabel">{error}</Text> : null}{pending ? <VStack alignment="leading" spacing={8}><Text>上次发送结果待核对，可能已成功。请先在邮箱网页端检查“已发送邮件”；确认无重复后再解锁。</Text><Button title="我已核对，解除发送锁" action={() => { void acknowledge() }} disabled={busy} /></VStack> : null}</Section> : null}
  </List></NavigationStack>
}
