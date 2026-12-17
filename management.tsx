import { NavigationLink, List, Form, Section, Text, Button, TextField, Picker, Toggle, VStack, HStack, ProgressView, useState, useEffect, useRef } from 'scripting'
import {
  Mailbox, Mail, Folder, Tag, Contact, MailFilter, Signature, MailboxReleaseHold, StorageUsage, Quota,
  getMailboxes, getMailbox, getMail, checkMailboxAvailability, createMailbox, requestMailboxRelease, listMailboxReleaseHolds, restoreMailboxRelease,
  listFolders, createFolder, updateFolder, deleteFolder, listTags, createTag, updateTag, deleteTag,
  listContacts, createContact, updateContact, deleteContact, listFilters, createFilter, updateFilter, deleteFilter,
  listSignatures, createSignature, updateSignature, deleteSignature, getStorageUsage, getQuotas,
  moveMailToFolder, addMailTag, removeMailTag, uploadAttachment, ATTACHMENT_MEMORY_LIMIT, SeekMailError,
} from './api'
import { byteLabel, safeFilename } from './preferences'
import { mailboxDisplayName, getMailboxName, setMailboxLabel } from './mailbox-labels'

import { sparkAccent as accent } from './spark-theme'
function message(e: unknown): string { return e instanceof Error ? e.message : '操作未完成，请稍后重试。' }
function isUncertain(e: unknown): boolean { return e instanceof SeekMailError && ['timeout', 'network', 'server', 'unknown', 'redirect'].includes(e.code) }
function dateLabel(value?: string): string {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('zh-CN')
}
function valueLabel(value: unknown): string {
  if (value === undefined || value === null || value === '') return '—'
  if (typeof value === 'boolean') return value ? '是' : '否'
  return String(value)
}
function jsonText(value: unknown): string {
  try { return JSON.stringify(value || {}, null, 2) } catch { return '{}' }
}
function parseObject(text: string, label: string): Record<string, unknown> {
  let value: unknown
  try { value = JSON.parse(text) } catch { throw new Error(`${label}必须是有效 JSON。`) }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label}必须是 JSON 对象。`)
  return value as Record<string, unknown>
}

async function doubleConfirm(title: string, detail: string, finalLabel: string): Promise<boolean> {
  if (!await Dialog.confirm({ title, message: detail, confirmLabel: '继续', cancelLabel: '取消' })) return false
  return Dialog.confirm({ title: '最后确认', message: '这是会影响服务器数据的操作。请确认你已经看清影响，并且确实要继续。', confirmLabel: finalLabel, cancelLabel: '取消' })
}

function MailboxNameEditor({ box, disabled, onSaved }: { box: Mailbox; disabled: boolean; onSaved: () => void }) {
  const [name, setName] = useState(() => getMailboxName(box))
  const [error, setError] = useState('')
  useEffect(() => { setName(getMailboxName(box)) }, [box.id, box.alias])
  function save() {
    try { setMailboxLabel(box.id, name); setError(''); onSaved() }
    catch (e) { setError(message(e)) }
  }
  return <VStack alignment="leading" spacing={5}>
    <TextField title="本机显示名（可选）" value={name} onChanged={setName} disabled={disabled} />
    <HStack spacing={8}><Button title="保存显示名" action={save} disabled={disabled} frame={{ minHeight: 44 }} />{error ? <Text font="caption" foregroundStyle="secondaryLabel">{error}</Text> : null}</HStack>
    <Text font="caption" foregroundStyle="secondaryLabel">仅保存在本设备，不会修改或同步服务器别名。</Text>
  </VStack>
}

function UncertainNotice({ locked, onUnlock }: { locked: boolean; onUnlock: () => void }) {
  if (!locked) return null
  return <Section><Text font="headline">操作结果待核对</Text><Text font="subheadline" foregroundStyle="secondaryLabel">网络异常、超时或服务端异常时，服务器可能已经处理。请先在 Seek Mail 网页端核对，再显式解锁，避免重复写入。</Text><Button title="我已核对网页，解锁写操作" action={onUnlock} frame={{ minHeight: 44 }} /></Section>
}

export function ManagementHome({ boxes, preview = false, onMailboxesChanged, onCatalogChanged }: { boxes: Mailbox[]; preview?: boolean; onMailboxesChanged: (boxes: Mailbox[]) => void; onCatalogChanged: () => void }) {
  return <List navigationTitle="邮箱管理" navigationBarTitleDisplayMode="inline" tint={accent} listStyle="insetGroup">
    <Section><Text font="subheadline">这里的写操作直接作用于 Seek Mail 服务器。创建、删除、移动、标签、联系人、规则和签名都会先做校验；网络结果不明时不会自动重试。</Text></Section>
    <Section title="邮箱"><NavigationLink title="邮箱创建、详情与释放恢复" destination={<MailboxManagementView initial={boxes} preview={preview} onChanged={onMailboxesChanged} />} /><Text font="caption" foregroundStyle="secondaryLabel">邮箱设置写入暂不显示：官方 OpenAPI 没有定义 settings 请求体字段和部分更新语义；当前只展示详情，避免猜字段。</Text></Section>
    <Section title="邮件组织"><NavigationLink title="自定义文件夹与标签" destination={<FolderTagView preview={preview} onChanged={onCatalogChanged} />} /><Text font="caption" foregroundStyle="secondaryLabel">在邮件详情的「整理邮件」中，可以把邮件移动到自定义文件夹或添加/移除标签。</Text></Section>
    <Section title="联系人与自动化"><NavigationLink title="联系人" destination={<ContactsView preview={preview} />} /><NavigationLink title="过滤规则与签名" destination={<AutomationHome boxes={boxes} preview={preview} />} /></Section>
    <Section title="用量"><NavigationLink title="存储与配额" destination={<StorageView preview={preview} />} /></Section>
    <Section title="附件能力"><NavigationLink title="独立上传附件" destination={<AttachmentUploadView preview={preview} />} /><Text font="subheadline">下载附件：在邮件详情中读取附件列表，再选择下载导出。</Text><Text font="caption" foregroundStyle="secondaryLabel">上传不等于发送：官方没有定义上传响应标识与 /send 的附件关联字段，因此独立上传不会自动附加到邮件。</Text></Section>
  </List>
}

export function MailboxManagementView({ initial = [], preview = false, onChanged = () => {} }: { initial?: Mailbox[]; preview?: boolean; onChanged?: (boxes: Mailbox[]) => void }) {
  const [boxes, setBoxes] = useState<Mailbox[]>(initial)
  const [holds, setHolds] = useState<MailboxReleaseHold[]>([])
  const [address, setAddress] = useState('')
  const [releaseText, setReleaseText] = useState<Record<number, string>>({})
  const [loading, setLoading] = useState(false); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [uncertain, setUncertain] = useState(false)
  const lock = useRef(false)
  const [labelVersion, setLabelVersion] = useState(0)
  const [listError, setListError] = useState(''); const [holdError, setHoldError] = useState('')
  async function refresh() {
    if (preview) return
    setLoading(true); setListError(''); setHoldError('')
    try { const next = await getMailboxes(); setBoxes(next); onChanged(next) } catch (e) { setListError(message(e)) }
    try { const holdsResult = await listMailboxReleaseHolds(); setHolds(holdsResult.data || []) } catch (e) { setHoldError(message(e)) }
    setLoading(false)
  }
  useEffect(() => { if (!preview) void refresh() }, [])
  async function create() {
    if (preview || lock.current || uncertain) return
    lock.current = true; setBusy(true); setError('')
    try {
      const candidate = address.trim()
      if (!candidate) throw new Error('请填写要创建的邮箱地址。')
      if (!await checkMailboxAvailability(candidate)) throw new Error('这个邮箱地址当前不可用，请换一个地址。')
      const mailbox = await createMailbox(candidate); setBoxes(old => [...old, mailbox]); onChanged([...boxes, mailbox]); setAddress('')
    } catch (e) { setError(message(e)); if (isUncertain(e)) setUncertain(true) } finally { lock.current = false; setBusy(false) }
  }
  async function release(mailbox: Mailbox) {
    if (preview || lock.current || uncertain) return
    if ((releaseText[mailbox.id] || '').trim() !== mailbox.address) { setError('为避免误操作，请先完整输入该邮箱地址。'); return }
    lock.current = true; setBusy(true); setError('')
    try {
      if (!await doubleConfirm('申请释放邮箱？', `邮箱 ${mailbox.address} 会进入可恢复保留期；保留期内会停用，地址继续占用。到期后可能永久清理邮箱、邮件及关联一次性地址。`, '申请释放')) return
      await requestMailboxRelease(mailbox.id); await refresh()
    } catch (e) { setError(message(e)); if (isUncertain(e)) setUncertain(true) } finally { lock.current = false; setBusy(false) }
  }
  async function restore(hold: MailboxReleaseHold) {
    if (preview || lock.current || uncertain) return
    lock.current = true; setBusy(true); setError('')
    try { if (!await doubleConfirm('恢复待释放邮箱？', `将恢复 ${hold.mailboxAddress}、邮件及关联一次性地址。请确认你仍然需要这个邮箱。`, '恢复邮箱')) return; await restoreMailboxRelease(hold.mailboxId); await refresh() } catch (e) { setError(message(e)); if (isUncertain(e)) setUncertain(true) } finally { lock.current = false; setBusy(false) }
  }
  async function unlock() {
    if (preview) return
    if (await Dialog.confirm({ title: '已核对服务器记录？', message: '只有你已在网页端确认上一写操作未成功时，才应解锁。', confirmLabel: '解锁', cancelLabel: '保持锁定' })) { setUncertain(false); setError('') }
  }
  return <List navigationTitle="邮箱管理" navigationBarTitleDisplayMode="inline" tint={accent} refreshable={() => refresh()}>
    <Section footer={<Text>{preview ? '界面预览 · 不会联网' : '下拉刷新邮箱和释放保留期'}</Text>}><Button title={loading ? '刷新中…' : '刷新邮箱状态'} action={() => { void refresh() }} disabled={loading || busy || preview} frame={{ minHeight: 44 }} />{loading ? <ProgressView /> : null}</Section>
    {error ? <Section><Text foregroundStyle="secondaryLabel">{error}</Text></Section> : null}
    {listError ? <Section footer={<Text>邮箱列表读取失败，以下可能显示缓存或为空；可重试刷新。保留期状态不受影响。</Text>}><Text foregroundStyle="secondaryLabel">邮箱列表读取失败：{listError}</Text></Section> : null}
    {holdError ? <Section footer={<Text>保留期读取通常需要 mailbox:read 权限。此项失败不影响上方邮箱列表。</Text>}><Text foregroundStyle="secondaryLabel">释放保留期读取失败：{holdError}</Text></Section> : null}
    <UncertainNotice locked={uncertain} onUnlock={() => { void unlock() }} />
    <Section title="我的邮箱">{!boxes.length ? <Text foregroundStyle="secondaryLabel">暂无邮箱。</Text> : boxes.map(box => <VStack key={`${box.id}:${labelVersion}`} alignment="leading" spacing={6} padding={{ vertical: 8 }}><NavigationLink destination={<MailboxDetailView mailbox={box} preview={preview} />}><VStack alignment="leading" spacing={3}><Text font="headline">{mailboxDisplayName(box)}</Text><Text font="subheadline" foregroundStyle="secondaryLabel">{box.address} · ID {box.id}</Text><Text font="caption" foregroundStyle="secondaryLabel">发信：{box.sendDisabled ? '已禁用' : '可用'} · 状态：{valueLabel(box.status)}</Text></VStack></NavigationLink><MailboxNameEditor box={box} disabled={busy || preview} onSaved={() => { setLabelVersion(v => v + 1); onChanged([...boxes]) }} /><TextField title="输入完整地址以申请释放" value={releaseText[box.id] || ''} onChanged={v => setReleaseText(old => ({ ...old, [box.id]: v }))} autocorrectionDisabled textInputAutocapitalization="never" disabled={busy || preview} /><Button title="申请释放邮箱" role="destructive" action={() => { void release(box) }} disabled={busy || preview || uncertain} frame={{ minHeight: 44 }} /></VStack>)}</Section>
    <Section header={<Text>创建邮箱</Text>} footer={<Text>创建需要 mailbox:write 权限；会先调用官方地址可用性检查。</Text>}><TextField title="邮箱地址" value={address} onChanged={setAddress} keyboardType="emailAddress" textInputAutocapitalization="never" autocorrectionDisabled disabled={busy || preview} /><Button title={busy ? '处理中…' : '检查并创建'} action={() => { void create() }} disabled={busy || preview || uncertain || !address.trim()} frame={{ minHeight: 44 }} /></Section>
    {holds.length ? <Section title="释放保留期">{holds.map(hold => <VStack key={hold.mailboxId} alignment="leading" spacing={5} padding={{ vertical: 8 }}><Text font="headline">{hold.mailboxAddress}</Text><Text font="caption" foregroundStyle="secondaryLabel">状态：{valueLabel(hold.status)} · 预计永久清理：{dateLabel(hold.releaseAfter)}</Text><Button title={hold.status === 'finalizing' ? '已开始永久清理，不能恢复' : '恢复邮箱'} action={() => { void restore(hold) }} disabled={busy || preview || uncertain || hold.status === 'finalizing'} frame={{ minHeight: 44 }} /></VStack>)}</Section> : null}
  </List>
}

export function MailboxDetailView({ mailbox: initial, preview = false }: { mailbox: Mailbox; preview?: boolean }) {
  const [mailbox, setMailbox] = useState<Mailbox>(initial)
  const [loading, setLoading] = useState(false); const [error, setError] = useState(''); const [loaded, setLoaded] = useState(false)
  const lock = useRef(false)
  async function refresh() {
    if (preview || lock.current) return
    lock.current = true; setLoading(true); setError('')
    try {
      const next = await getMailbox(initial.id)
      if (!next || typeof next !== 'object') throw new Error('详情返回结构异常。')
      setMailbox({ ...initial, ...next }); setLoaded(true)
    } catch (e) { setError(message(e)) } finally { lock.current = false; setLoading(false) }
  }
  useEffect(() => { if (!preview) void refresh() }, [initial.id])
  return <List navigationTitle="邮箱详情" navigationBarTitleDisplayMode="inline" tint={accent} listStyle="insetGroup" refreshable={() => refresh()}>
    <Section footer={<Text>{preview ? '界面预览 · 不会联网，仅显示列表缓存' : loading ? '正在读取最新详情…' : loaded ? '已读取服务器最新详情' : '当前显示列表缓存'}</Text>}>
      <Button title={loading ? '读取中…' : '重新读取详情'} action={() => { void refresh() }} disabled={loading || preview} frame={{ minHeight: 44 }} />{loading ? <ProgressView /> : null}
    </Section>
    {error ? <Section footer={<Text>只读请求失败不会修改服务器数据，可稍后重试。</Text>}><Text foregroundStyle="secondaryLabel">读取详情失败：{error}</Text><Button title="重试" action={() => { void refresh() }} disabled={loading || preview} frame={{ minHeight: 44 }} /></Section> : null}
    <Section><Text font="title3">{mailboxDisplayName(mailbox)}</Text><Text textSelection>{mailbox.address}</Text></Section>
    <Section title="访问与状态"><Text>邮箱 ID：{mailbox.id}</Text><Text>服务器别名：{valueLabel(mailbox.alias)}</Text><Text>状态：{valueLabel(mailbox.status)}</Text><Text>保留邮箱：{valueLabel(mailbox.isReserved)}</Text><Text>免打扰：{valueLabel(mailbox.doNotDisturb)}</Text><Text>客户端访问（用户）：{valueLabel(mailbox.clientAccessUser)}</Text><Text>客户端访问（管理员）：{valueLabel(mailbox.clientAccessAdmin)}</Text><Text>发信禁用：{valueLabel(mailbox.sendDisabled)}</Text></Section>
    <Section title="转发与归档"><Text>转发到：{valueLabel(mailbox.forwardTo)}</Text><Text>保留副本：{valueLabel(mailbox.forwardKeepCopy)}</Text><Text>转发后删除天数：{valueLabel(mailbox.forwardDeleteDays)}</Text><Text>归档：{valueLabel(mailbox.archiveCount)} / {valueLabel(mailbox.archiveLimit)}</Text></Section>
    <Section footer={<Text>官方 OpenAPI 的 PUT /mailboxes/{'{id}'}/settings 只声明 object，没有字段定义、类型或更新语义。本页因此只读，不发送猜测的设置请求。</Text>}><Text font="subheadline">邮箱设置写入暂不可用</Text></Section>
  </List>
}

export function FolderTagView({ preview = false, onChanged = () => {} }: { preview?: boolean; onChanged?: () => void }) {
  const [folders, setFolders] = useState<Folder[]>([]); const [tags, setTags] = useState<Tag[]>([]); const [folderName, setFolderName] = useState(''); const [folderColor, setFolderColor] = useState(''); const [tagName, setTagName] = useState(''); const [tagColor, setTagColor] = useState(''); const [loading, setLoading] = useState(false); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [uncertain, setUncertain] = useState(false); const lock = useRef(false)
  async function refresh() { if (preview) return; setLoading(true); setError(''); try { const [f, t] = await Promise.all([listFolders(), listTags()]); setFolders(f); setTags(t) } catch (e) { setError(message(e)) } finally { setLoading(false) } }
  useEffect(() => { if (!preview) void refresh() }, [])
  async function write(action: () => Promise<void>) { if (preview || lock.current || uncertain) return; lock.current = true; setBusy(true); setError(''); try { await action(); onChanged(); await refresh() } catch (e) { setError(message(e)); if (isUncertain(e)) setUncertain(true) } finally { lock.current = false; setBusy(false) } }
  async function unlock() { if (await Dialog.confirm({ title: '已核对网页记录？', message: '只在确认服务端没有执行上一操作时解锁。', confirmLabel: '解锁', cancelLabel: '保持锁定' })) { setUncertain(false); setError('') } }
  return <List navigationTitle="文件夹与标签" navigationBarTitleDisplayMode="inline" tint={accent} refreshable={() => refresh()}>{error ? <Section><Text foregroundStyle="secondaryLabel">{error}</Text></Section> : null}<UncertainNotice locked={uncertain} onUnlock={() => { void unlock() }} /><Section title="新建文件夹"><TextField title="名称" value={folderName} onChanged={setFolderName} disabled={busy || preview} /><TextField title="颜色（可选）" value={folderColor} onChanged={setFolderColor} disabled={busy || preview} /><Button title="创建文件夹" action={() => { void write(async () => { await createFolder({ name: folderName, color: folderColor }); setFolderName(''); setFolderColor('') }) }} disabled={busy || preview || uncertain || !folderName.trim()} frame={{ minHeight: 44 }} /></Section><Section title="文件夹">{loading ? <ProgressView /> : null}{folders.length ? folders.map(folder => <FolderEditor key={folder.id} folder={folder} disabled={busy || preview || uncertain} onSave={(input) => { void write(() => updateFolder(folder.id, input)) }} onDelete={() => { void doubleConfirm('删除文件夹？', `删除「${folder.name}」可能改变其中邮件的归属。`, '删除文件夹').then(ok => { if (ok) void write(() => deleteFolder(folder.id)) }) }} />) : <Text foregroundStyle="secondaryLabel">暂无自定义文件夹。</Text>}</Section><Section title="新建标签"><TextField title="名称" value={tagName} onChanged={setTagName} disabled={busy || preview} /><TextField title="颜色（可选）" value={tagColor} onChanged={setTagColor} disabled={busy || preview} /><Button title="创建标签" action={() => { void write(async () => { await createTag({ name: tagName, color: tagColor }); setTagName(''); setTagColor('') }) }} disabled={busy || preview || uncertain || !tagName.trim()} frame={{ minHeight: 44 }} /></Section><Section title="标签">{tags.length ? tags.map(tag => <TagEditor key={tag.id} item={tag} disabled={busy || preview || uncertain} onSave={(input) => { void write(() => updateTag(tag.id, input)) }} onDelete={() => { if (tag.isSystem) return; void doubleConfirm('删除标签？', `将删除「${tag.name}」并移除邮件上的这个标签。`, '删除标签').then(ok => { if (ok) void write(() => deleteTag(tag.id)) }) }} />) : <Text foregroundStyle="secondaryLabel">暂无标签。</Text>}</Section></List>
}

function FolderEditor({ folder, disabled, onSave, onDelete }: { folder: Folder; disabled: boolean; onSave: (input: { name?: string; color?: string; icon?: string }) => void; onDelete: () => void }) { const [name, setName] = useState(folder.name); const [color, setColor] = useState(folder.color || ''); return <VStack alignment="leading" spacing={5} padding={{ vertical: 8 }}><Text font="headline">{folder.name}</Text><TextField title="名称" value={name} onChanged={setName} disabled={disabled} /><TextField title="颜色" value={color} onChanged={setColor} disabled={disabled} /><HStack spacing={8}><Button title="保存文件夹" action={() => onSave({ name, color })} disabled={disabled || !name.trim()} frame={{ minHeight: 44 }} /><Button title="删除" role="destructive" action={onDelete} disabled={disabled} frame={{ minHeight: 44 }} /></HStack><Text font="caption" foregroundStyle="secondaryLabel">邮件数：{valueLabel(folder.mailCount)} · 未读：{valueLabel(folder.unreadCount)}</Text></VStack> }
function TagEditor({ item: tag, disabled, onSave, onDelete }: { item: Tag; disabled: boolean; onSave: (input: { name?: string; color?: string }) => void; onDelete: () => void }) { const [name, setName] = useState(tag.name); const [color, setColor] = useState(tag.color || ''); return <VStack alignment="leading" spacing={5} padding={{ vertical: 8 }}><Text font="headline">{tag.name}{tag.isSystem ? ' · 系统' : ''}</Text><TextField title="名称" value={name} onChanged={setName} disabled={disabled || tag.isSystem} /><TextField title="颜色" value={color} onChanged={setColor} disabled={disabled || tag.isSystem} /><HStack spacing={8}><Button title="保存标签" action={() => onSave({ name, color })} disabled={disabled || tag.isSystem || !name.trim()} frame={{ minHeight: 44 }} /><Button title="删除" role="destructive" action={onDelete} disabled={disabled || tag.isSystem} frame={{ minHeight: 44 }} /></HStack></VStack> }

export function MailOrganizationView({ mail, preview = false, onUpdate }: { mail: Mail; preview?: boolean; onUpdate: (mail: Mail) => void }) {
  const [folders, setFolders] = useState<Folder[]>([]); const [tags, setTags] = useState<Tag[]>([]); const [folder, setFolder] = useState(mail.folderId || 0); const [currentTags, setCurrentTags] = useState<Tag[]>(mail.tags || []); const [loading, setLoading] = useState(false); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [uncertain, setUncertain] = useState(false); const lock = useRef(false)
  const latest = useRef<{ folderId: number | null; tags: Tag[] }>({ folderId: mail.folderId ?? null, tags: mail.tags || [] }); const mailRef = useRef<Mail>(mail)
  useEffect(() => { mailRef.current = mail }, [mail])
  useEffect(() => { if (preview) return; setLoading(true); void Promise.all([listFolders(), listTags()]).then(([f, t]) => { setFolders(f); setTags(t) }).catch(e => setError(message(e))).finally(() => setLoading(false)) }, [mail.id])
  useEffect(() => {
    const nextFolder = mail.folderId ?? null; const nextTags = mail.tags || []; const prev = latest.current
    if (prev.folderId === nextFolder && prev.tags.length === nextTags.length && prev.tags.every((t, i) => t.id === nextTags[i].id)) return
    latest.current = { folderId: nextFolder, tags: nextTags }; setFolder(nextFolder || 0); setCurrentTags(nextTags)
  }, [mail.id, mail.folderId, mail.tags])
  async function commit(patch: { folderId?: number | null; tags?: Tag[] }) {
    let fresh: Mail
    try { fresh = await getMail(mail.id) } catch { throw new SeekMailError('整理请求已提交，但未能读取服务器最新状态。请在网页核对，不要重复提交。', 'unknown') }
    const folderMatches = patch.folderId === undefined || fresh.folderId === patch.folderId
    const tagsMatch = patch.tags === undefined || (Array.isArray(fresh.tags) && patch.tags.length === fresh.tags.length && patch.tags.every(tag => fresh.tags!.some(item => item.id === tag.id)))
    if (!folderMatches || !tagsMatch) throw new SeekMailError('服务器返回的邮件整理状态与本次目标不一致。请刷新并在网页核对，不要重复提交。', 'unknown')
    const merged: Mail = { ...mailRef.current, ...fresh }
    mailRef.current = merged; latest.current = { folderId: merged.folderId ?? null, tags: merged.tags || [] }
    setCurrentTags(merged.tags || []); setFolder(merged.folderId || 0); onUpdate(merged)
  }
  async function move() { if (preview || lock.current || uncertain) return; lock.current = true; setBusy(true); setError(''); try { const nextFolder = folder === 0 ? null : folder; await moveMailToFolder(mail.id, nextFolder); await commit({ folderId: nextFolder }) } catch (e) { setError(message(e)); if (isUncertain(e)) setUncertain(true) } finally { lock.current = false; setBusy(false) } }
  async function tagChange(tag: Tag, adding: boolean) { if (preview || lock.current || uncertain) return; if (adding && latest.current.tags.some(x => x.id === tag.id)) return; lock.current = true; setBusy(true); setError(''); try { if (adding) await addMailTag(mail.id, tag.id); else await removeMailTag(mail.id, tag.id); const nextTags = adding ? [...latest.current.tags, tag] : latest.current.tags.filter(x => x.id !== tag.id); await commit({ tags: nextTags }) } catch (e) { setError(message(e)); if (isUncertain(e)) setUncertain(true) } finally { lock.current = false; setBusy(false) } }
  async function unlock() { if (await Dialog.confirm({ title: '已核对邮件整理状态？', message: '只在网页端确认操作未成功时解锁。', confirmLabel: '解锁', cancelLabel: '保持锁定' })) { setUncertain(false); setError('') } }
  return <List navigationTitle="整理邮件" navigationBarTitleDisplayMode="inline" tint={accent}>{loading ? <Section><ProgressView /></Section> : null}{error ? <Section><Text foregroundStyle="secondaryLabel">{error}</Text></Section> : null}<UncertainNotice locked={uncertain} onUnlock={() => { void unlock() }} /><Section title="文件夹"><Picker title="目标文件夹" value={folder} onChanged={(v: number) => setFolder(v)} disabled={busy || preview}><Text tag={0}>收件箱</Text>{folders.map(item => <Text key={item.id} tag={item.id}>{item.name}</Text>)}</Picker><Button title="移动邮件" action={() => { void move() }} disabled={busy || preview || uncertain || folder === (latest.current.folderId || 0)} frame={{ minHeight: 44 }} /></Section><Section title="标签">{tags.length ? tags.map(tag => { const selected = currentTags.some(x => x.id === tag.id); return <Button key={tag.id} title={(selected ? '移除 ' : '添加 ') + tag.name} action={() => { void tagChange(tag, !selected) }} disabled={busy || preview || uncertain} frame={{ minHeight: 44 }} /> }) : <Text foregroundStyle="secondaryLabel">暂无标签，请先在管理页创建。</Text>}</Section></List>
}

export function ContactsView({ preview = false }: { preview?: boolean }) {
  const [contacts, setContacts] = useState<Contact[]>([]); const [query, setQuery] = useState(''); const [email, setEmail] = useState(''); const [name, setName] = useState(''); const [loading, setLoading] = useState(false); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [uncertain, setUncertain] = useState(false); const lock = useRef(false)
  async function refresh() { if (preview) return; setLoading(true); setError(''); try { setContacts(await listContacts(query)) } catch (e) { setError(message(e)) } finally { setLoading(false) } }
  useEffect(() => { if (!preview) void refresh() }, [])
  async function write(action: () => Promise<void>) { if (preview || lock.current || uncertain) return; lock.current = true; setBusy(true); setError(''); try { await action(); await refresh() } catch (e) { setError(message(e)); if (isUncertain(e)) setUncertain(true) } finally { lock.current = false; setBusy(false) } }
  async function unlock() { if (await Dialog.confirm({ title: '已核对网页记录？', message: '只在确认服务端没有执行上一操作时解锁。', confirmLabel: '解锁', cancelLabel: '保持锁定' })) { setUncertain(false); setError('') } }
  return <List navigationTitle="联系人" navigationBarTitleDisplayMode="inline" tint={accent} refreshable={() => refresh()}>{error ? <Section><Text foregroundStyle="secondaryLabel">{error}</Text></Section> : null}<UncertainNotice locked={uncertain} onUnlock={() => { void unlock() }} /><Section title="搜索"><TextField title="搜索姓名或邮箱" value={query} onChanged={setQuery} onSubmit={() => { void refresh() }} autocorrectionDisabled textInputAutocapitalization="never" disabled={busy || preview} /><Button title="搜索联系人" action={() => { void refresh() }} disabled={busy || preview} frame={{ minHeight: 44 }} /></Section><Section title="新建联系人"><TextField title="邮箱" value={email} onChanged={setEmail} keyboardType="emailAddress" autocorrectionDisabled textInputAutocapitalization="never" disabled={busy || preview} /><TextField title="姓名（可选）" value={name} onChanged={setName} disabled={busy || preview} /><Button title="添加联系人" action={() => { void write(async () => { await createContact({ email, name }); setEmail(''); setName('') }) }} disabled={busy || preview || uncertain || !email.trim()} frame={{ minHeight: 44 }} /></Section><Section title="联系人列表">{loading ? <ProgressView /> : null}{contacts.length ? contacts.map(contact => <ContactEditor key={contact.id} contact={contact} disabled={busy || preview || uncertain} onSave={input => { void write(() => updateContact(contact.id, input)) }} onDelete={() => { void doubleConfirm('删除联系人？', `将删除 ${contact.email} 的联系人记录。`, '删除联系人').then(ok => { if (ok) void write(() => deleteContact(contact.id)) }) }} />) : <Text foregroundStyle="secondaryLabel">暂无联系人。</Text>}</Section></List>
}
function ContactEditor({ contact, disabled, onSave, onDelete }: { contact: Contact; disabled: boolean; onSave: (input: { email?: string; name?: string }) => void; onDelete: () => void }) { const [email, setEmail] = useState(contact.email); const [name, setName] = useState(contact.name || ''); return <VStack alignment="leading" spacing={5} padding={{ vertical: 8 }}><TextField title="邮箱" value={email} onChanged={setEmail} keyboardType="emailAddress" autocorrectionDisabled disabled={disabled} /><TextField title="姓名" value={name} onChanged={setName} disabled={disabled} /><HStack spacing={8}><Button title="保存联系人" action={() => onSave({ email, name })} disabled={disabled || !email.trim()} frame={{ minHeight: 44 }} /><Button title="删除" role="destructive" action={onDelete} disabled={disabled} frame={{ minHeight: 44 }} /></HStack><Text font="caption" foregroundStyle="secondaryLabel">最近联系：{contact.lastContactAt ? dateLabel(contact.lastContactAt) : '—'}</Text></VStack> }

function AutomationHome({ boxes, preview }: { boxes: Mailbox[]; preview: boolean }) { return <List navigationTitle="规则与签名" navigationBarTitleDisplayMode="inline" tint={accent}><Section><NavigationLink title="过滤规则" destination={<FilterView preview={preview} />} /><NavigationLink title="签名" destination={<SignatureView boxes={boxes} preview={preview} />} /></Section></List> }
export function FilterView({ preview = false }: { preview?: boolean }) {
  const [filters, setFilters] = useState<MailFilter[]>([]); const [name, setName] = useState(''); const [conditions, setConditions] = useState('{}'); const [actions, setActions] = useState('{}'); const [loading, setLoading] = useState(false); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [uncertain, setUncertain] = useState(false); const lock = useRef(false)
  async function refresh() { if (preview) return; setLoading(true); setError(''); try { setFilters(await listFilters()) } catch (e) { setError(message(e)) } finally { setLoading(false) } }
  useEffect(() => { if (!preview) void refresh() }, [])
  async function write(action: () => Promise<void>) { if (preview || lock.current || uncertain) return; lock.current = true; setBusy(true); setError(''); try { await action(); await refresh() } catch (e) { setError(message(e)); if (isUncertain(e)) setUncertain(true) } finally { lock.current = false; setBusy(false) } }
  async function saveFilter(filter: MailFilter, input: Partial<{ name: string; conditions: Record<string, unknown>; actions: Record<string, unknown>; isActive: boolean }>) {
    if (input.isActive) {
      if (preview || lock.current || uncertain) return
      lock.current = true; setBusy(true); setError('')
      try {
        if (!await Dialog.confirm({ title: '启用过滤规则？', message: `保存处于启用状态的「${input.name || filter.name}」后，服务器会按条件与动作 JSON 自动处理之后到达的邮件，可能移动、加标签、删除或转发。本客户端不解释这些字段的含义，请先在网页端核对影响。`, confirmLabel: '启用并保存', cancelLabel: '取消' })) return
        await updateFilter(filter.id, input); await refresh()
      } catch (e) { setError(message(e)); if (isUncertain(e)) setUncertain(true) } finally { lock.current = false; setBusy(false) }
      return
    }
    void write(() => updateFilter(filter.id, input))
  }
  async function unlock() { if (await Dialog.confirm({ title: '已核对网页记录？', message: '规则写入结果不明时不要重复提交。', confirmLabel: '解锁', cancelLabel: '保持锁定' })) { setUncertain(false); setError('') } }
  return <List navigationTitle="过滤规则" navigationBarTitleDisplayMode="inline" tint={accent} refreshable={() => refresh()}>{error ? <Section><Text foregroundStyle="secondaryLabel">{error}</Text></Section> : null}<UncertainNotice locked={uncertain} onUnlock={() => { void unlock() }} /><Section header={<Text>新建规则</Text>} footer={<Text>conditions/actions 的键由官方业务规则定义，本客户端只提供 JSON 编辑器，不猜测字段。新规则默认关闭，请保存后到网页端核对含义。</Text>}><TextField title="规则名称" value={name} onChanged={setName} disabled={busy || preview} /><TextField title="匹配条件 JSON" axis="vertical" value={conditions} onChanged={setConditions} lineLimit={{ min: 4, max: 10 }} disabled={busy || preview} /><TextField title="执行动作 JSON" axis="vertical" value={actions} onChanged={setActions} lineLimit={{ min: 4, max: 10 }} disabled={busy || preview} /><Button title="创建（默认关闭）" action={() => { void write(async () => { await createFilter({ name, conditions: parseObject(conditions, '匹配条件'), actions: parseObject(actions, '执行动作'), isActive: false }); setName('') }) }} disabled={busy || preview || uncertain || !name.trim()} frame={{ minHeight: 44 }} /></Section><Section title="已有规则">{loading ? <ProgressView /> : null}{filters.length ? filters.map(filter => <FilterEditor key={filter.id} filter={filter} disabled={busy || preview || uncertain} onSave={input => { void saveFilter(filter, input) }} onDelete={() => { void doubleConfirm('删除过滤规则？', `将删除「${filter.name}」。`, '删除规则').then(ok => { if (ok) void write(() => deleteFilter(filter.id)) }) }} />) : <Text foregroundStyle="secondaryLabel">暂无过滤规则。</Text>}</Section></List>
}
function FilterEditor({ filter, disabled, onSave, onDelete }: { filter: MailFilter; disabled: boolean; onSave: (input: Partial<{ name: string; conditions: Record<string, unknown>; actions: Record<string, unknown>; isActive: boolean }>) => void; onDelete: () => void }) { const [name, setName] = useState(filter.name); const [conditions, setConditions] = useState(jsonText(filter.conditions)); const [actions, setActions] = useState(jsonText(filter.actions)); const [active, setActive] = useState(Boolean(filter.isActive)); return <VStack alignment="leading" spacing={5} padding={{ vertical: 8 }}><Text font="headline">{filter.name}</Text><TextField title="名称" value={name} onChanged={setName} disabled={disabled} /><TextField title="匹配条件 JSON" axis="vertical" value={conditions} onChanged={setConditions} lineLimit={{ min: 3, max: 8 }} disabled={disabled} /><TextField title="执行动作 JSON" axis="vertical" value={actions} onChanged={setActions} lineLimit={{ min: 3, max: 8 }} disabled={disabled} /><Toggle title="启用规则" value={active} onChanged={setActive} disabled={disabled} /><HStack spacing={8}><Button title="保存规则" action={() => { try { onSave({ name, conditions: parseObject(conditions, '匹配条件'), actions: parseObject(actions, '执行动作'), isActive: active }) } catch (e) { void Dialog.alert({ title: 'JSON 无效', message: message(e), buttonLabel: '知道了' }) } }} disabled={disabled || !name.trim()} frame={{ minHeight: 44 }} /><Button title="删除" role="destructive" action={onDelete} disabled={disabled} frame={{ minHeight: 44 }} /></HStack><Text font="caption" foregroundStyle="secondaryLabel">条件与动作字段由服务器解释，本客户端不猜测其语义；启用前请先在网页端核对。</Text><Text font="caption" foregroundStyle="secondaryLabel">优先级：{valueLabel(filter.priority)} · 创建：{dateLabel(filter.createdAt)}</Text></VStack> }

export function SignatureView({ boxes = [], preview = false }: { boxes?: Mailbox[]; preview?: boolean }) {
  const [signatures, setSignatures] = useState<Signature[]>([]); const [name, setName] = useState(''); const [content, setContent] = useState(''); const [loading, setLoading] = useState(false); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [uncertain, setUncertain] = useState(false); const [mailbox, setMailbox] = useState(0); const lock = useRef(false)
  async function refresh() { if (preview) return; setLoading(true); setError(''); try { setSignatures(await listSignatures()) } catch (e) { setError(message(e)) } finally { setLoading(false) } }
  useEffect(() => { if (!preview) void refresh() }, [])
  async function write(action: () => Promise<void>) { if (preview || lock.current || uncertain) return; lock.current = true; setBusy(true); setError(''); try { await action(); await refresh() } catch (e) { setError(message(e)); if (isUncertain(e)) setUncertain(true) } finally { lock.current = false; setBusy(false) } }
  async function unlock() { if (await Dialog.confirm({ title: '已核对网页记录？', message: '签名写入结果不明时不要重复提交。', confirmLabel: '解锁', cancelLabel: '保持锁定' })) { setUncertain(false); setError('') } }
  return <List navigationTitle="签名" navigationBarTitleDisplayMode="inline" tint={accent} refreshable={() => refresh()}>{error ? <Section><Text foregroundStyle="secondaryLabel">{error}</Text></Section> : null}<UncertainNotice locked={uncertain} onUnlock={() => { void unlock() }} /><Section title="新建签名"><TextField title="名称" value={name} onChanged={setName} disabled={busy || preview} /><TextField title="纯文本内容" axis="vertical" value={content} onChanged={setContent} lineLimit={{ min: 4, max: 12 }} disabled={busy || preview} /><Picker title="关联邮箱（可选）" value={mailbox} onChanged={(v: number) => setMailbox(v)} disabled={busy || preview}><Text tag={0}>不关联</Text>{boxes.map(box => <Text key={box.id} tag={box.id}>{box.address}</Text>)}</Picker><Button title="创建签名" action={() => { void write(async () => { await createSignature({ name, contentText: content, mailboxId: mailbox || undefined }); setName(''); setContent('') }) }} disabled={busy || preview || uncertain || !name.trim() || !content.trim()} frame={{ minHeight: 44 }} /></Section><Section title="已有签名">{loading ? <ProgressView /> : null}{signatures.length ? signatures.map(signature => <SignatureEditor key={signature.id} signature={signature} boxes={boxes} disabled={busy || preview || uncertain} onSave={input => { void write(() => updateSignature(signature.id, input)) }} onDelete={() => { void doubleConfirm('删除签名？', `将删除「${signature.name}」。`, '删除签名').then(ok => { if (ok) void write(() => deleteSignature(signature.id)) }) }} />) : <Text foregroundStyle="secondaryLabel">暂无签名。</Text>}</Section></List>
}
function SignatureEditor({ signature, boxes, disabled, onSave, onDelete }: { signature: Signature; boxes: Mailbox[]; disabled: boolean; onSave: (input: Partial<{ name: string; contentText: string; mailboxId?: number; isDefault: boolean }>) => void; onDelete: () => void }) { const [name, setName] = useState(signature.name); const [content, setContent] = useState(signature.contentText); const [mailbox, setMailbox] = useState(signature.mailboxId || 0); const [active, setActive] = useState(Boolean(signature.isDefault)); return <VStack alignment="leading" spacing={5} padding={{ vertical: 8 }}><Text font="headline">{signature.name}</Text><TextField title="名称" value={name} onChanged={setName} disabled={disabled} /><TextField title="纯文本内容" axis="vertical" value={content} onChanged={setContent} lineLimit={{ min: 4, max: 10 }} disabled={disabled} /><Picker title="关联邮箱" value={mailbox} onChanged={(v: number) => setMailbox(v)} disabled={disabled}><Text tag={0}>保留原关联 / 不指定</Text>{boxes.map(box => <Text key={box.id} tag={box.id}>{box.address}</Text>)}</Picker><Toggle title="设为默认签名" value={active} onChanged={setActive} disabled={disabled} /><HStack spacing={8}><Button title="保存签名" action={() => onSave({ name, contentText: content, mailboxId: mailbox || undefined, isDefault: active })} disabled={disabled || !name.trim() || !content.trim()} frame={{ minHeight: 44 }} /><Button title="删除" role="destructive" action={onDelete} disabled={disabled} frame={{ minHeight: 44 }} /></HStack><Text font="caption" foregroundStyle="secondaryLabel">更新时间：{dateLabel(signature.updatedAt || signature.createdAt)}</Text></VStack> }

export function AttachmentUploadView({ preview = false }: { preview?: boolean }) {
  const [picked, setPicked] = useState<{ name: string; size: number; contentType: string } | null>(null)
  const [bytes, setBytes] = useState<Data | null>(null)
  const [status, setStatus] = useState(''); const [error, setError] = useState(''); const [busy, setBusy] = useState(false); const [uncertain, setUncertain] = useState(false); const [done, setDone] = useState(false)
  const readLock = useRef(false); const uploadLock = useRef(false)
  async function choose() {
    if (preview || readLock.current || uploadLock.current || uncertain) return
    readLock.current = true; setBusy(true); setError(''); setStatus(''); setDone(false)
    try {
      const paths = await DocumentPicker.pickFiles({ allowsMultipleSelection: false })
      if (!paths || !paths.length) { setStatus('未选择文件。'); return }
      const path = paths[0]
      if (!FileManager.isFileSync(path)) throw new Error('所选项目不是单个可读取文件，请重新选择。')
      const stat = FileManager.statSync(path)
      if (!stat || !Number.isSafeInteger(stat.size) || stat.size < 0) throw new Error('无法确认文件信息，请重新选择。')
      if (!(stat.size > 0)) throw new Error('文件为空，无法上传。')
      if (stat.size > ATTACHMENT_MEMORY_LIMIT) throw new Error(`文件 ${byteLabel(stat.size)}，超过本客户端 25 MiB 内存上限。`)
      const name = safeFilename(path.split('/').pop() || 'attachment')
      const contentType = FileManager.mimeType(path) || 'application/octet-stream'
      const data = Data.fromFile(path)
      if (!data || !data.size) throw new Error('文件读取失败，请重新选择。')
      if (data.size > ATTACHMENT_MEMORY_LIMIT || data.size !== stat.size) throw new Error('文件大小超过上限或读取期间发生变化，请重新选择。')
      setBytes(data); setPicked({ name, size: data.size, contentType }); setStatus('文件已读入本次页面内存；不另存路径或内容，关闭页面后释放内存。')
    } catch (e) { setPicked(null); setBytes(null); setError(message(e)) } finally { readLock.current = false; setBusy(false) }
  }
  async function upload() {
    if (preview || !picked || !bytes || uploadLock.current || readLock.current || uncertain) return
    uploadLock.current = true; setBusy(true); setError(''); setStatus('')
    try {
      const size = byteLabel(picked.size)
      if (!await Dialog.confirm({ title: '上传到 Seek 服务器？', message: `文件：${picked.name}\n大小：${size}\n目的：将文件交给 Seek 附件上传接口；后续用途由官方服务决定。\n\n注意：不会附加到任何邮件，也不会随发信发送；官方响应没有可引用的附件标识；上传可能占用账户存储空间。`, confirmLabel: '确认上传', cancelLabel: '取消' })) return
      await uploadAttachment(bytes, picked.name, picked.contentType)
      setDone(true); setStatus('上传请求已完成。服务器未返回可引用的附件标识，无法附加到邮件。'); setBytes(null); setPicked(null)
    } catch (e) { setError(message(e)); if (isUncertain(e)) setUncertain(true) } finally { uploadLock.current = false; setBusy(false) }
  }
  async function unlock() {
    if (preview) return
    if (await Dialog.confirm({ title: '已核对服务器记录？', message: '只在网页端确认上次上传没有成功时解锁。文件仍保留在内存中，解锁后仍需手动点击上传，不会自动重试。', confirmLabel: '解锁', cancelLabel: '保持锁定' })) { setUncertain(false); setError('') }
  }
  return <List navigationTitle="独立上传附件" navigationBarTitleDisplayMode="inline" tint={accent}>
    <Section footer={<Text>{preview ? '界面预览 · 不会选择文件，也不会联网或读写 Storage' : '文件仅保留在当前页面的内存中，不会写入 Storage'}</Text>}>
      <Text font="subheadline">上传到 Seek 服务器，不会附加到邮件；官方没有定义可引用的附件标识，/send 也没有附件字段。</Text>
      <Text font="caption" foregroundStyle="secondaryLabel">上传可能占用账户存储空间；网络或服务端异常时不会自动重试。</Text>
      <Button title={busy ? '处理中…' : '选择单个文件'} action={() => { void choose() }} disabled={preview || busy || uncertain} frame={{ minHeight: 44 }} />
    </Section>
    {picked ? <Section title="待上传"><Text>文件名：{picked.name}</Text><Text>大小：{byteLabel(picked.size)}</Text><Text>类型：{picked.contentType}</Text><Text>内存上限：{byteLabel(ATTACHMENT_MEMORY_LIMIT)}</Text><Button title="上传到 Seek 服务器" action={() => { void upload() }} disabled={preview || busy || uncertain || !bytes} frame={{ minHeight: 44 }} /><Button title="丢弃内存中的文件" role="destructive" action={() => { if (preview || busy) return; setBytes(null); setPicked(null); setStatus('已丢弃内存中的文件。') }} disabled={preview || busy} frame={{ minHeight: 44 }} /></Section> : <Section><Text foregroundStyle="secondaryLabel">{done ? '上传后文件已从内存清除。' : '尚未选择文件。'}</Text></Section>}
    {status ? <Section><Text foregroundStyle="secondaryLabel">{status}</Text></Section> : null}
    {error ? <Section><Text foregroundStyle="secondaryLabel">{error}</Text></Section> : null}
    <UncertainNotice locked={uncertain} onUnlock={() => { void unlock() }} />
    <Section footer={<Text>本页不提供下载，也不会把上传结果当作发信附件。</Text>}><Text font="caption" foregroundStyle="secondaryLabel">上传通常需要 attachment:write 权限；失败时请先在网页端核对。</Text></Section>
  </List>
}

export function StorageView({ preview = false }: { preview?: boolean }) {
  const [usage, setUsage] = useState<StorageUsage | null>(null); const [quota, setQuota] = useState<Quota | null>(null); const [loading, setLoading] = useState(false); const [error, setError] = useState('')
  async function refresh() { if (preview) return; setLoading(true); setError(''); try { const [u, q] = await Promise.all([getStorageUsage(), getQuotas()]); setUsage(u); setQuota(q) } catch (e) { setError(message(e)) } finally { setLoading(false) } }
  useEffect(() => { if (!preview) void refresh() }, [])
  const used = quota?.storage?.used ?? usage?.storageUsed; const limit = quota?.storage?.quota ?? usage?.effectiveQuota ?? usage?.storageQuota; const source = quota?.storage?.quotaSource || usage?.quotaSource
  return <List navigationTitle="存储与配额" navigationBarTitleDisplayMode="inline" tint={accent} refreshable={() => refresh()}>{loading ? <Section><ProgressView /></Section> : null}{error ? <Section><Text foregroundStyle="secondaryLabel">{error}</Text></Section> : null}<Section footer={<Text>{preview ? '界面预览 · 配额数据不会联网' : '下拉刷新用量'}</Text>}><Button title="刷新用量" action={() => { void refresh() }} disabled={loading || preview} frame={{ minHeight: 44 }} /><Text font="title2">{byteLabel(used)} / {source === 'unlimited' ? '无限' : byteLabel(limit)}</Text><Text>使用比例：{valueLabel(quota?.storage?.usagePercent ?? usage?.usagePercent)}%</Text><Text>配额来源：{valueLabel(source)}</Text></Section><Section title="账户摘要"><Text>邮箱数量：{valueLabel(quota?.mailboxes?.count ?? usage?.mailboxCount)}</Text><Text>用户名：{valueLabel(usage?.username)}</Text><Text>用户 ID：{valueLabel(usage?.userId)}</Text></Section><Section footer={<Text>这是只读信息。客户端不会自动清理邮件或附件来释放空间。</Text>}><Text font="subheadline">配额不足时，请在网页端调整账户或清理内容后再重试。</Text></Section></List>
}
