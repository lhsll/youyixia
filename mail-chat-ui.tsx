import { Navigation, NavigationStack, List, Section, ScrollView, ScrollViewReader, VStack, HStack, Text, TextField, Button, Image, ProgressView, Spacer, Toolbar, ToolbarItem, ToolbarItemGroup, useState, useRef, useEffect } from 'scripting'
import type { ScrollViewProxy } from 'scripting'
import { loadLanguageAIConfig, isScriptingLanguageConfig, requestScriptingLanguage } from './mail-language-assistant'
import { requestCloudLanguage } from './mail-language-service'
import { MailLanguageSettings } from './mail-language-settings'
import { MAIL_CHAT_LIMITS, mailChatQuestion } from './mail-chat-core'
import type { MailChatTurn, MailChatReference, MailChatSelection } from './mail-chat-core'
import { MailChatTask } from './mail-chat-runtime'
import type { MailChatPort } from './mail-chat-runtime'
import { spark } from './spark-theme'
import { MailChatHeader } from './mail-chat-header'
import { MAIL_CHAT_ACTION_LABELS } from './mail-chat-action-core'
import type { MailChatPendingAction, MailChatActionOutcome } from './mail-chat-action-core'

type Session = { id: number; turns: MailChatTurn[] }
type Props = { source?: Pick<MailChatPort, 'scope' | 'lookup' | 'read'>; current?: () => boolean; preview?: boolean; previewPort?: MailChatPort; previewTurns?: MailChatTurn[]; appearance?: 'light' | 'dark'; onOpenMail?: (reference: MailChatReference, current: () => boolean) => Promise<void>; onAction?: (action: MailChatPendingAction, current: () => boolean) => Promise<MailChatActionOutcome> }
function ChatHistory({ sessions, selected, choose }: { sessions: Session[]; selected: number; choose: (id: number) => void }) {
  const dismiss = Navigation.useDismiss()
  return <NavigationStack><List navigationTitle="本次使用的对话" navigationBarTitleDisplayMode="inline" listStyle="insetGroup" toolbar={{ cancellationAction: <Button title="关闭" action={dismiss} /> }}><Section footer={<Text>仅保留在当前 AI 助理页面。关闭助理后，所有对话历史都会丢弃，不写入本机磁盘。</Text>}>{sessions.slice().reverse().map(session => <Button key={session.id} action={() => { choose(session.id); dismiss() }} buttonStyle="plain"><HStack spacing={12} frame={{ minHeight: 44 }}><VStack alignment="leading" spacing={5}><Text font="body" lineLimit={2}>{session.turns.find(turn => turn.role === 'user')?.text || '新对话'}</Text><Text font="caption" foregroundStyle="secondaryLabel">{`${session.turns.filter(turn => turn.role === 'user').length} 个问题`}</Text></VStack><Spacer />{session.id === selected ? <Image systemName="checkmark" foregroundStyle={spark.blue} /> : null}</HStack></Button>)}</Section></List></NavigationStack>
}
function ChatSourceExcerpt({ reference }: { reference: MailChatReference }) {
  const dismiss = Navigation.useDismiss(), item = reference.item
  return <NavigationStack><List navigationTitle="邮件来源" navigationBarTitleDisplayMode="inline" listStyle="insetGroup" toolbar={{ cancellationAction: <Button title="关闭" action={dismiss} /> }}><Section><Text font="headline" textSelection>{item.subject || '（无主题）'}</Text><Text font="subheadline" textSelection>{`${item.fromName || item.fromAddress}\n${item.fromAddress}\n${item.accountLabel}\n${item.folderLabel || '位置未核实'}\n${item.receivedAt || '日期未知'}`}</Text></Section><Section header={<Text>{reference.bodyAvailable ? '本次使用的正文' : '仅有邮件摘要'}</Text>} footer={<Text>{reference.truncated ? '内容已截断，并非完整正文。' : '这是生成回答时的只读文本快照。'}</Text>}><Text font="body" textSelection fixedSize={{ horizontal: false, vertical: true }}>{reference.excerpt || '没有可读取的正文。'}</Text></Section></List></NavigationStack>
}
export function MailChatAssistant({ source, current = () => true, preview = false, previewPort, previewTurns = [], appearance, onOpenMail, onAction }: Props) {
  const dismiss = Navigation.useDismiss()
  const [sessions, setSessions] = useState<Session[]>([{ id: 1, turns: preview ? previewTurns : [] }])
  const sessionRef = useRef(sessions), selected = useRef(1), serial = useRef(1), turnSerial = useRef(100)
  const [activeID, setActiveID] = useState(1), [input, setInput] = useState(''), [busy, setBusy] = useState(false), [stage, setStage] = useState(''), [notice, setNotice] = useState(''), [executing, setExecuting] = useState(false)
  const mounted = useRef(true), pending = useRef(false), modal = useRef(false), job = useRef(0), task = useRef<MailChatTask | null>(null), scroll = useRef<ScrollViewProxy | null>(null)
  const [folder, setFolder] = useState<MailChatSelection['folder']>('auto'), [depth, setDepth] = useState<MailChatSelection['depth']>('auto')
  const selection = useRef<MailChatSelection>({ folder: 'auto', depth: 'auto' })
  const host = useRef(current); host.current = current
  const turns = sessions.find(session => session.id === activeID)?.turns || []
  function pageCurrent() { try { return mounted.current && host.current() } catch { return false } }
  function commit(next: Session[]) { sessionRef.current = next; setSessions(next) }
  function replaceTurns(id: number, values: MailChatTurn[]) { commit(sessionRef.current.map(session => session.id === id ? { ...session, turns: values } : session)) }
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; job.current++; task.current?.cancel() } }, [])
  useEffect(() => {
    const timer = setTimeout(() => { if (mounted.current) scroll.current?.scrollTo('chat-end', 'bottom') }, 70)
    return () => clearTimeout(timer)
  }, [turns.length, busy, notice, activeID])
  function stop() {
    job.current++; task.current?.cancel(); task.current = null; pending.current = false; setBusy(false); setStage(''); setNotice('已停止接收结果。已发出的文字与服务端计费无法撤回。')
  }
  function newChat() {
    if (pending.current || modal.current) return
    if (!sessionRef.current.find(session => session.id === selected.current)?.turns.length) { setInput(''); setNotice(''); return }
    if (sessionRef.current.length >= MAIL_CHAT_LIMITS.sessions) { setNotice('本次最多保留 8 个对话；关闭助理后可重新开始。'); return }
    const id = ++serial.current
    commit([...sessionRef.current, { id, turns: [] }]); selected.current = id; setActiveID(id); setInput(''); setNotice('')
  }
  async function history() {
    if (pending.current || modal.current) return
    modal.current = true
    try { await Navigation.present(<ChatHistory sessions={sessionRef.current} selected={selected.current} choose={id => { if (!mounted.current) return; selected.current = id; setActiveID(id); setInput(''); setNotice('') }} />) }
    finally { modal.current = false }
  }
  async function settings() {
    if (pending.current || modal.current) return
    modal.current = true
    try { await Navigation.present(<NavigationStack><MailLanguageSettings standalone preview={preview} /></NavigationStack>) }
    finally { modal.current = false }
  }
  async function openReference(reference: MailChatReference) {
    if (pending.current || modal.current) return
    if (!pageCurrent()) { setNotice('账户或邮件状态已变化，请关闭助理后重新打开。'); return }
    modal.current = true
    try { if (onOpenMail) await onOpenMail(reference, pageCurrent); else await Navigation.present(<ChatSourceExcerpt reference={reference} />) }
    catch { if (mounted.current) setNotice('邮件来源暂不可用，请回收件箱刷新后重试。') }
    finally { modal.current = false }
  }
  async function executeAction(turn: MailChatTurn) {
    if (pending.current || modal.current || !turn.action || !onAction) return
    if (!pageCurrent()) { setNotice('账户或邮件状态已变化，请重新打开助理后定位邮件。'); return }
    const id = selected.current, action = turn.action
    // Claim before the confirmation dialog; no double taps or model-triggered execution.
    pending.current = true; modal.current = true; setExecuting(true); setNotice('')
    try {
      const result = await onAction(action, () => mounted.current && selected.current === id && host.current())
      if (!mounted.current) return
      if (result.consumed) {
        // A write invalidates prior snapshots; do not offer them as new action targets.
        commit(sessionRef.current.map(session => ({ ...session, turns: session.turns.map(value => ({ ...value, ...(result.invalidateReferences ? { action: undefined, referencesStale: true } : {}), ...(session.id === id && value.id === turn.id ? { action: undefined, text: `${value.text}\n\n${result.text}` } : {}) })) })))
      }
      setNotice(result.text)
    } catch {
      if (mounted.current) {
        commit(sessionRef.current.map(session => ({ ...session, turns: session.turns.map(value => ({ ...value, action: undefined, referencesStale: true })) })))
        setNotice('操作结果未能确认，请先在服务商核对，不要重复提交。旧操作卡片已失效。')
      }
    }
    finally { pending.current = false; modal.current = false; if (mounted.current) setExecuting(false) }
  }
  function selectFolder(value: MailChatSelection['folder']) {
    if (pending.current || modal.current) return
    selection.current = { ...selection.current, folder: value }; setFolder(value); setNotice('')
  }
  function selectDepth(value: MailChatSelection['depth']) {
    if (pending.current || modal.current) return
    selection.current = { ...selection.current, depth: value }; setDepth(value); setNotice('')
  }
  async function send() {
    if (pending.current || modal.current) return
    if (!pageCurrent()) { setNotice('账户或邮件状态已变化，请关闭助理后重新打开。'); return }
    let question: string
    try { question = mailChatQuestion(input) } catch (error) { setNotice(error instanceof Error ? error.message : '请检查问题长度。'); return }
    const searchSelection = { ...selection.current }
    const id = selected.current, previous = sessionRef.current.find(session => session.id === id)?.turns || []
    if (previous.length + 2 > MAIL_CHAT_LIMITS.turns) { setNotice(`这个对话最多保留 ${MAIL_CHAT_LIMITS.turns} 条消息，请点击右上角新建对话。`); return }
    // Claim synchronously before configuration reads or any await: no duplicate submissions.
    pending.current = true; setBusy(true); setNotice('')
    const token = ++job.current
    const valid = () => pageCurrent() && job.current === token && selected.current === id
    let running: MailChatTask | null = null
    try {
      let port: MailChatPort
      if (preview) {
        if (!previewPort) { setNotice('当前为离线界面预览，不连接真实邮箱或 AI 模型。'); return }
        port = previewPort
      } else {
        const config = loadLanguageAIConfig()
        if (!config) { setNotice('请点「AI 模型」选择并保存模型，再发送问题；尚未上传任何内容。'); return }
        if (!source) { setNotice('没有可用的邮件范围，请回收件箱重新打开助理。'); return }
        port = { ...source, request: (system, user, options) => isScriptingLanguageConfig(config) ? requestScriptingLanguage(config, system, user, options) : requestCloudLanguage(config, system, user, options) }
      }
      if (!valid()) return
      const asked: MailChatTurn = { id: ++turnSerial.current, role: 'user', text: question }
      replaceTurns(id, [...previous, asked]); setInput('')
      running = new MailChatTask(); task.current = running
      const reply = await running.run(question, previous, port, valid, text => { if (valid()) setStage(text) }, 150_000, searchSelection)
      if (valid()) replaceTurns(id, [...previous, asked, { id: ++turnSerial.current, role: 'assistant', ...reply }])
    } catch (error) {
      if (mounted.current && job.current === token) setNotice(error instanceof Error ? error.message : '处理未完成，请稍后重试。')
    } finally {
      if (task.current === running) task.current = null
      if (job.current === token) { pending.current = false; if (mounted.current) { setBusy(false); setStage('') } }
    }
  }
  const suggestions = ['查找 TestFlight 相关的邮件', '总结最近的未读邮件', '把 TestFlight 相关邮件标为已读', '打开邮箱文件夹']
  // Native toolbar owns its glass; do not nest opaque fills or another glass layer inside it.
  return <NavigationStack preferredColorScheme={appearance} tint={spark.blue}><VStack spacing={0} frame={{ maxWidth: 'infinity', maxHeight: 'infinity' }} background={spark.background} navigationTitle="AI 助理" navigationBarTitleDisplayMode="inline" safeAreaInset={{ top: { spacing: 0, content: <MailChatHeader scope={preview ? '离线合成演示' : source?.scope || '当前账户'} folder={folder} depth={depth} busy={busy || executing} settings={() => { void settings() }} selectFolder={selectFolder} selectDepth={selectDepth} /> } }} toolbar={<Toolbar>
    <ToolbarItem placement="cancellationAction"><Button title="关闭 AI 助理" systemImage="xmark" labelStyle="iconOnly" foregroundStyle="label" disabled={executing} action={() => { if (executing) return; job.current++; task.current?.cancel(); dismiss() }} accessibilityLabel="关闭 AI 助理" accessibilityIdentifier="seek-chat-close" /></ToolbarItem>
    <ToolbarItemGroup placement="primaryAction">
      <Button title="新建对话" systemImage="square.and.pencil" labelStyle="iconOnly" action={newChat} disabled={busy || executing} accessibilityLabel="新建对话" accessibilityIdentifier="seek-chat-new" />
      <Button title="查看本次对话历史" systemImage="clock.arrow.circlepath" labelStyle="iconOnly" action={() => { void history() }} disabled={busy || executing} accessibilityLabel="查看本次对话历史" accessibilityIdentifier="seek-chat-history" />
    </ToolbarItemGroup>
  </Toolbar>}>
    <ScrollViewReader>{proxy => { scroll.current = proxy; return <ScrollView defaultScrollAnchor="bottom" scrollDismissesKeyboard="interactively" frame={{ maxHeight: 'infinity' }}><VStack alignment="leading" spacing={24} padding={{ horizontal: 20, top: 16, bottom: 12 }} frame={{ maxWidth: 'infinity', alignment: 'leading' }}>
      {!turns.length ? <VStack alignment="leading" spacing={16} padding={{ top: 24 }}><Text font="title3" fontWeight="semibold">您好，欢迎使用 AI 助理！</Text><Text font="body" foregroundStyle="secondaryLabel" fixedSize={{ horizontal: false, vertical: true }}>我可以搜索全部已连接邮箱的可访问文件夹，查找历史邮件、阅读正文并整理要点；也可以帮你标记、星标、归档、删除，或进入回复、转发、写信与邮箱管理。修改前会列明邮件，由你确认。尝试问我：</Text>{suggestions.map(text => <Button key={text} action={() => { selectFolder('auto'); selectDepth('auto'); setInput(text); setNotice('') }} buttonStyle="plain" accessibilityHint="填入问题，点击发送后开始查询"><Text font="subheadline" foregroundStyle="label" padding={{ horizontal: 14, vertical: 12 }} frame={{ minHeight: 44, alignment: 'leading' }} background={{ style: spark.field, shape: { type: 'rect', cornerRadius: 18 } }} fixedSize={{ horizontal: false, vertical: true }}>{text}</Text></Button>)}<Text font="caption" foregroundStyle="secondaryLabel" fixedSize={{ horizontal: false, vertical: true }}>默认在全部已连接邮箱和可访问文件夹进行服务端历史搜索，不仅搜索当前列表。每位置最多3页，受账户、目录和总分页预算限制；覆盖说明会披露失败或未扫描范围，不能保证穷尽。相关邮件文字与近期对话会交给已保存模型，可能产生费用。操作仅针对列明来源；外部账户的任意移动、恢复及永久删除受服务商能力限制。回复与转发进入编辑器，发送仍需你确认。正文沿用加密缓存，关闭此页即丢弃对话。</Text></VStack> : null}
      {turns.map(turn => <VStack key={turn.id} alignment={turn.role === 'user' ? 'trailing' : 'leading'} spacing={10} frame={{ maxWidth: 'infinity', alignment: turn.role === 'user' ? 'trailing' : 'leading' }}>
        {turn.role === 'user' ? <Text font="body" textSelection padding={14} background={{ style: spark.field, shape: { type: 'rect', cornerRadius: 18 } }} fixedSize={{ horizontal: false, vertical: true }}>{turn.text}</Text> : <Text font="body" textSelection fixedSize={{ horizontal: false, vertical: true }}>{turn.text}</Text>}
        {turn.references?.length ? <VStack alignment="leading" spacing={0}>{turn.references.map((ref, index) => <Button key={ref.item.key} action={() => { void openReference(ref) }} disabled={busy || executing} buttonStyle="plain" accessibilityLabel={`${onOpenMail ? '查看完整邮件' : '打开来源'} ${index + 1}：${ref.item.subject}`} accessibilityHint={onOpenMail ? '只读打开完整正文，返回后保留当前对话' : '查看本次 AI 使用的摘录'}><HStack spacing={8} padding={{ vertical: 8 }} frame={{ minHeight: 44 }}><Image systemName="envelope" foregroundStyle={spark.blue} /><VStack alignment="leading" spacing={3}><Text font="subheadline" foregroundStyle={spark.blue} lineLimit={2}>{`[${index + 1}] ${ref.item.subject || '（无主题）'}`}</Text>{onOpenMail ? <Text font="caption" foregroundStyle={spark.blue}>查看完整邮件</Text> : null}<Text font="caption" foregroundStyle="secondaryLabel" lineLimit={2}>{`${ref.item.folderLabel || '位置未核实'} · ${ref.item.fromName || ref.item.fromAddress} · ${ref.item.receivedAt?.slice(0, 10) || '日期未知'}`}</Text></VStack><Spacer /><Image systemName="chevron.right" font="caption" foregroundStyle="secondaryLabel" /></HStack></Button>)}</VStack> : null}
        {turn.referencesStale && turn.references?.length ? <Text font="caption" foregroundStyle="secondaryLabel">这些是操作前的邮件来源，位置或状态可能已变化；可打开核对，重新操作前请先搜索。</Text> : null}
        {turn.action ? <Button title={`${MAIL_CHAT_ACTION_LABELS[turn.action.kind]} · 核对后继续`} action={() => { void executeAction(turn) }} disabled={busy || executing || !onAction} accessibilityHint="仅针对这张卡片列出的来源；下一步核对具体影响，模型不能自行执行" accessibilityIdentifier="seek-chat-confirm-action" /> : null}
        {turn.notes?.length ? <Text font="caption" foregroundStyle="secondaryLabel" fixedSize={{ horizontal: false, vertical: true }}>{turn.notes.join('\n')}</Text> : null}
      </VStack>)}
      {executing ? <HStack spacing={10}><ProgressView /><Text font="subheadline" foregroundStyle="secondaryLabel">正在核对并处理操作，请勿重复提交…</Text></HStack> : null}
      {busy ? <HStack spacing={10}><ProgressView /><Text font="subheadline" foregroundStyle="secondaryLabel">{stage || '正在准备…'}</Text></HStack> : null}
      {notice ? <Text font="subheadline" foregroundStyle="secondaryLabel" textSelection accessibilityIdentifier="seek-chat-notice" fixedSize={{ horizontal: false, vertical: true }}>{notice}</Text> : null}
      <Text key="chat-end" font="caption2" accessibilityHidden foregroundStyle="clear"> </Text>
    </VStack></ScrollView> }}</ScrollViewReader>
    <VStack spacing={6} padding={{ horizontal: 16, top: 8, bottom: 8 }} background={spark.background}><HStack alignment="bottom" spacing={8} padding={{ leading: 16, trailing: 5, top: 6, bottom: 6 }} background={{ style: spark.field, shape: { type: 'rect', cornerRadius: 26 } }}>
      <TextField title="随便问问" value={input} onChanged={setInput} axis="vertical" lineLimit={{ min: 1, max: 5 }} autofocus={!preview} disabled={busy || executing} autocorrectionDisabled textInputAutocapitalization="never" font="body" frame={{ minHeight: 44 }} accessibilityLabel="向 AI 助理提问" />
      <Button action={() => { if (busy) stop(); else void send() }} disabled={executing || !busy && !input.trim()} buttonStyle="plain" accessibilityLabel={busy ? '停止回答' : '发送问题'} accessibilityIdentifier="seek-chat-send"><Image systemName={busy ? 'stop.circle.fill' : 'arrow.up.circle.fill'} font="largeTitle" foregroundStyle={spark.blue} frame={{ width: 44, height: 44 }} /></Button>
    </HStack>{input.length > MAIL_CHAT_LIMITS.question ? <Text font="caption" foregroundStyle="systemRed">问题超过 2,000 个字符，请缩短。</Text> : null}<Text font="caption2" foregroundStyle="secondaryLabel">AI 可能出错，请核对邮件来源 · 对话历史仅本次可见</Text></VStack>
  </VStack></NavigationStack>
}
export default MailChatAssistant
