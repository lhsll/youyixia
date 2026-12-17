import { Navigation, NavigationStack, List, Section, Text, TextField, Picker, Button, Toggle, HStack, VStack, ProgressView, useState, useMemo, useRef, useEffect } from 'scripting'
import { LANGUAGES, LANGUAGE_ACTIONS, MAX_LANGUAGE_INPUT, validateLanguageRequest } from './mail-language-core'
import type { LanguageAction, LanguageEngine, LanguageRequest, LanguageResult } from './mail-language-core'
import { loadLanguageAIConfig } from './mail-language-assistant'
import type { LanguageAIConfig } from './mail-language-assistant'
import { MailLanguageTask, onDeviceWritingAvailable } from './mail-language-runtime'
import { MailLanguageSpeech } from './mail-language-speech'
import { DEFAULT_LANGUAGE_PREFERENCES, getMailLanguagePreferences } from './mail-language-preferences'
import { MailLanguageSettings } from './mail-language-settings'
import { spark } from './spark-theme'

type WorkbenchProps = { text: string; mode: 'reading' | 'writing'; preview?: boolean; current?: () => boolean; onApply?: (text: string) => boolean; previewResult?: boolean }
const STALE = '邮件、账户或撰写内容已变化，请关闭此页后重新打开。'
const ENGINE_TITLES: Record<LanguageEngine, string> = { apple: 'Apple 系统翻译', device: '端侧写作', cloud: '云端 AI' }
function languageTitle(id: string) { return id === 'auto' ? '自动识别' : LANGUAGES.find(item => item.id === id)?.title || id }
export function MailLanguageWorkbench({ text, mode, preview = false, current = () => true, onApply, previewResult = false }: WorkbenchProps) {
  const dismiss = Navigation.useDismiss()
  const translation = useMemo(() => new Translation(), [])
  const [source, setSource] = useState(DEFAULT_LANGUAGE_PREFERENCES.source), [target, setTarget] = useState(DEFAULT_LANGUAGE_PREFERENCES.target)
  const [engine, setEngine] = useState<LanguageEngine>(mode === 'reading' ? 'apple' : 'device')
  const [action, setAction] = useState<LanguageAction>(mode === 'reading' ? 'translate' : 'polish')
  const [scope, setScope] = useState('all'), [paragraph, setParagraph] = useState(0), [custom, setCustom] = useState('')
  const [showOriginal, setShowOriginal] = useState(true), [showPrevious, setShowPrevious] = useState(false)
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState(''), [speaking, setSpeaking] = useState(false)
  const [deviceAvailable, setDeviceAvailable] = useState(preview)
  const paragraphs = useMemo(() => text.replace(/\r\n?/g, '\n').split(/\n[ \t]*\n+/).filter(value => value.trim()).slice(0, 200), [text])
  const input = scope === 'all' ? text : scope === 'paragraph' ? paragraphs[paragraph] || '' : custom
  const request: LanguageRequest = { engine, action, text: input, source, target }
  const stamp = JSON.stringify([engine, action, input, source, target, scope])
  type ShownResult = { stamp: string; result: LanguageResult; target: string; sourceText: string }
  const [output, setOutput] = useState<ShownResult | null>(() => preview && previewResult ? { stamp, target, sourceText: input, result: { engine, action, text: '你好，团队。\n\n请在周五之前确认会议时间，感谢。', paragraphs: [{ original: 'Hello team.', translated: '你好，团队。' }, { original: 'Please confirm the meeting time by Friday. Thank you.', translated: '请在周五之前确认会议时间，感谢。' }] } } : null)
  const [previous, setPrevious] = useState<ShownResult | null>(null)
  const shown = output?.stamp === stamp ? output : null
  const mounted = useRef(true), pending = useRef(false), job = useRef(0), task = useRef<MailLanguageTask | null>(null)
  const applyLock = useRef(false), speechPrompt = useRef(false)
  const speech = useMemo(() => new MailLanguageSpeech({ speak: (value, options) => Speech.speak(value, options), stop: () => Speech.stop(), isSpeaking: () => Speech.isSpeaking, addListener: (event, listener) => { if (event === 'finish') Speech.addListener('finish', listener); else Speech.addListener('cancel', listener) }, removeListener: (event, listener) => { if (event === 'finish') Speech.removeListener('finish', listener); else Speech.removeListener('cancel', listener) } }, value => { if (mounted.current) setSpeaking(value) }), [])
  const active = useRef({ stamp, current }); active.current = { stamp, current }
  function pageCurrent() { try { return mounted.current && active.current.current() } catch { return false } }
  function valid(token: number, key: string) { return pageCurrent() && job.current === token && active.current.stamp === key }
  useEffect(() => {
    mounted.current = true
    if (!preview) { const value = getMailLanguagePreferences(); setSource(value.source); setTarget(value.target); setDeviceAvailable(onDeviceWritingAvailable()) }
    return () => { mounted.current = false; job.current++; task.current?.cancel(); speech.dispose() }
  }, [preview])
  function stopSpeech() { void speech.stop() }
  function cancel() { job.current++; task.current?.cancel(); task.current = null; pending.current = false; setBusy(false); setNotice('已停止接收结果，不会应用迟到结果。已发出的请求可能仍在处理，无法撤回已发送的文字或计费。') }
  function chooseAction(value: string) {
    if (pending.current) return
    const next = LANGUAGE_ACTIONS.find(item => item.id === value)?.id
    if (!next) return
    stopSpeech(); setAction(next); setNotice('')
    if (next !== 'translate' && engine === 'apple') setEngine('device')
    if (next === 'translate' && engine === 'device') setEngine('apple')
  }
  function chooseEngine(value: string) {
    if (pending.current || !['apple', 'device', 'cloud'].includes(value)) return
    stopSpeech(); setEngine(value as LanguageEngine); setNotice('')
    if (value === 'apple') setAction('translate')
    if (value === 'device' && action === 'translate') setAction('polish')
  }
  async function generate() {
    if (pending.current) return
    if (!pageCurrent()) { setNotice(STALE); return }
    if (!input.trim()) { setNotice('请先选择正文段落，或填入要处理的文字。'); return }
    if (input.length > MAX_LANGUAGE_INPUT) { setNotice('文字超过 12,000 个字符，请改选一段或输入选文；不会静默截断正文。'); return }
    if (action === 'explain' && input.length > 1500) { setNotice('词句释义最多处理 1,500 个字符，请选择短句或单词。'); return }
    if (engine === 'device' && input.length > 2400) { setNotice('端侧写作最多处理 2,400 个字符，请改选短段落；不会静默截断。'); return }
    try { validateLanguageRequest(request) }
    catch { setNotice('当前文字不符合处理上限或引擎要求：最多 48 个处理块，端侧单段最多 1,800 个字符。请缩短选文、重新选择语言或处理方式。'); return }
    pending.current = true; setBusy(true); setNotice(''); stopSpeech()
    const token = ++job.current, key = stamp
    let running: MailLanguageTask | null = null
    try {
      if (preview) {
        const value = action === 'translate' ? '离线合成译文：请在周五之前确认会议时间。' : '离线合成写作结果：请于周五前确认会议时间，谢谢。'
        setPrevious(output); setOutput({ stamp: key, target, sourceText: input, result: { engine, action, text: value, paragraphs: [{ original: input, translated: value }] } }); setNotice('仅离线合成示例，未调用模型或系统翻译。'); return
      }
      let cloud: LanguageAIConfig | null = null
      if (engine === 'cloud') {
        cloud = loadLanguageAIConfig()
        if (!cloud) { setNotice('请先在右上角「设置」中选择并保存 AI 模型；未发送任何文字。'); return }
      }
      if (!valid(token, key)) return
      running = new MailLanguageTask(); task.current = running
      const result = await running.run(request, translation, cloud, () => valid(token, key))
      if (valid(token, key)) { setPrevious(output); setShowPrevious(false); setOutput({ stamp: key, result, target, sourceText: input }) }
      else if (mounted.current && job.current === token) setNotice(STALE)
    } catch (error) {
      if (mounted.current && job.current === token) setNotice(!pageCurrent() ? STALE : error instanceof Error ? error.message : '处理未完成。未自动重试或切换服务。')
    } finally {
      if (task.current === running) task.current = null
      if (job.current === token) { pending.current = false; if (mounted.current) setBusy(false) }
    }
  }
  async function copy() {
    if (!shown || pending.current || !pageCurrent()) { setNotice(STALE); return }
    if (preview) { setNotice('离线预览不会写入剪贴板。'); return }
    try {
      await Pasteboard.setItems([{ 'public.plain-text': shown.result.text } as Pasteboard.Item], { localOnly: true, expirationDate: new Date(Date.now() + 60_000) })
      if (mounted.current) setNotice('已复制 · 仅本机，1 分钟后由系统到期。')
    } catch { if (mounted.current) setNotice('复制失败，未改用无保护的剪贴板。') }
  }
  async function speak() {
    if (speaking || speech.active) { stopSpeech(); return }
    if (speechPrompt.current) return
    if (!shown || pending.current || !pageCurrent()) { setNotice(STALE); return }
    if (preview) { setNotice('离线预览不会朗读或操作音频。'); return }
    if (shown.result.text.length > 2400) { setNotice('单次朗读限 2,400 个字符，请先处理一个短段落。'); return }
    const key = stamp, token = job.current
    speechPrompt.current = true
    let approved = false
    try { approved = await Dialog.confirm({ title: '朗读处理结果？', message: '文字可能包含敏感邮件内容，请注意扬声器与周围环境。将使用系统语音；此处不调用云端 AI 服务。', confirmLabel: '朗读', cancelLabel: '取消' }) } finally { speechPrompt.current = false }
    if (!approved || !valid(token, key)) return
    try {
      const started = await speech.start(shown.result.text, { isMarkdown: false, isSSML: false, voiceLanguage: shown.result.action === 'translate' || shown.result.action === 'explain' ? shown.target : undefined }, () => valid(token, key))
      if (!started && mounted.current) setNotice(valid(token, key) ? '上一段朗读正在停止，请稍后再试。' : STALE)
    } catch (error) { if (mounted.current) setNotice(error instanceof Error ? error.message : '系统朗读未完成，请检查可用语音。') }
  }
  async function apply() {
    if (!shown || !onApply || scope !== 'all' || action === 'explain' || pending.current || !pageCurrent()) { setNotice(STALE); return }
    if (preview) { setNotice('离线预览不会改动写信内容。'); return }
    if (applyLock.current) return
    applyLock.current = true
    let applied = false
    try {
      const token = job.current, key = stamp
      if (!await Dialog.confirm({ title: '用结果替换写信正文？', message: '只替换本地编辑器中的正文，不改动收发件人或主题，也不会发送邮件。请先核对数字、日期、地址和语气。', confirmLabel: '替换正文', cancelLabel: '继续对照' }) || !valid(token, key)) return
      applied = onApply(shown.result.text)
      if (applied) { stopSpeech(); dismiss() } else setNotice(STALE)
    } finally { if (!applied) applyLock.current = false }
  }
  async function settings() {
    if (pending.current) return
    stopSpeech()
    await Navigation.present(<NavigationStack><MailLanguageSettings preview={preview} standalone /></NavigationStack>)
    if (mounted.current && !preview) { const value = getMailLanguagePreferences(); setSource(value.source); setTarget(value.target); setDeviceAvailable(onDeviceWritingAvailable()) }
  }
  const previousComparable = previous && previous.sourceText === input && previous.target === target
  return <NavigationStack><List navigationTitle={mode === 'reading' ? '邮件翻译' : '写作助手'} navigationBarTitleDisplayMode="inline" listStyle="insetGroup" tint={spark.blue} translationHost={translation} toolbar={{ cancellationAction: <Button title="关闭" action={() => { task.current?.cancel(); stopSpeech(); dismiss() }} />, primaryAction: <Button title="设置" action={() => { void settings() }} disabled={busy} /> }}>
    <Section footer={<Text>{preview ? '离线合成示例，不调用真实服务。' : '按需处理当前文字，不扫描其他邮件。正文自身可能包含敏感信息。'}</Text>}>
      <Picker title="处理方式" value={action} onChanged={chooseAction} disabled={busy}>{LANGUAGE_ACTIONS.map(item => <Text key={item.id} tag={item.id}>{item.title}</Text>)}</Picker>
      <Picker title="引擎" value={engine} onChanged={chooseEngine} disabled={busy}><Text tag="apple">Apple 系统翻译</Text><Text tag="device">端侧写作{deviceAvailable ? '' : '（不可用）'}</Text><Text tag="cloud">云端 AI · 使用已保存模型</Text></Picker>
      {action === 'translate' || action === 'explain' ? <Picker title="原文语言" value={source} onChanged={(value: string) => { stopSpeech(); setSource(value) }} disabled={busy}><Text tag="auto">自动识别</Text>{LANGUAGES.map(item => <Text key={item.id} tag={item.id}>{item.title}</Text>)}</Picker> : null}
      {action === 'translate' || action === 'explain' ? <Picker title="目标语言" value={target} onChanged={(value: string) => { stopSpeech(); setTarget(value) }} disabled={busy}>{LANGUAGES.map(item => <Text key={item.id} tag={item.id}>{item.title}</Text>)}</Picker> : null}
      {action !== 'translate' && action !== 'explain' ? <Text font="caption" foregroundStyle="secondaryLabel">写作保持原文语言，只改表达、不代拟承诺。如需另一种语言，请选择「翻译」。</Text> : null}
    </Section>
    <Section header={<Text>处理范围</Text>} footer={<Text>{`${input.length.toLocaleString()} 个字符 · ${engine === 'device' ? '端侧上限 2,400' : '单次上限 12,000'}。词句释义上限 1,500，最多 48 个处理块；端侧单段上限 1,800，系统/AI 长段会分块。超限请选段，不会静默截断。`}</Text>}>
      <Picker title="文字来源" value={scope} onChanged={(value: string) => { stopSpeech(); setScope(value); setNotice('') }} disabled={busy}><Text tag="all">当前完整正文</Text><Text tag="paragraph">选择一个段落</Text><Text tag="custom">输入或粘贴选文</Text></Picker>
      {scope === 'paragraph' ? <Picker title="段落" value={paragraph} onChanged={(value: number) => { stopSpeech(); setParagraph(value) }} disabled={busy}>{paragraphs.map((value, index) => <Text key={index} tag={index}>{`${index + 1} · ${value.replace(/\s+/g, ' ').slice(0, 48)}`}</Text>)}</Picker> : null}
      {scope === 'custom' ? <TextField title="填入需要翻译或解释的选文…" axis="vertical" value={custom} onChanged={value => { stopSpeech(); setCustom(value) }} lineLimit={{ min: 4, max: 10 }} disabled={busy} /> : <Text font="subheadline" foregroundStyle="secondaryLabel" textSelection fixedSize={{ horizontal: false, vertical: true }}>{input.slice(0, 400) + (input.length > 400 ? '\n…（这里只预览开头，处理范围不变）' : '') || '当前没有可处理的文字。'}</Text>}
      {scope === 'paragraph' && paragraphs.length >= 200 ? <Text font="caption" foregroundStyle="secondaryLabel">段落菜单只列出前 200 段；后续内容可用选文方式处理。</Text> : null}
    </Section>
    <Section footer={engine === 'cloud' ? <Text>点击即发送上方选定文字与处理指令，使用设置中保存的账号和模型，不再弹出确认。不附带邮箱凭据、收发件人表单、图片或附件；正文仍可能含个人信息，服务商可能留存内容并计费。</Text> : undefined}>
      <Button title={busy ? '正在处理…' : engine === 'cloud' ? '开始 AI 处理' : action === 'translate' ? '开始系统翻译' : '开始端侧处理'} systemImage={action === 'translate' ? 'character.bubble' : 'pencil.line'} action={() => { void generate() }} disabled={busy || !input.trim() || engine === 'device' && !deviceAvailable} frame={{ minHeight: 44 }} />
      {busy ? <HStack spacing={10}><ProgressView /><Button title="停止接收结果" action={cancel} frame={{ minHeight: 44 }} /></HStack> : null}
      {notice ? <Text font="subheadline" foregroundStyle="secondaryLabel" textSelection accessibilityIdentifier="seek-language-notice">{notice}</Text> : null}
    </Section>
    {shown ? <Section key="language-result" header={<Text>{`${ENGINE_TITLES[shown.result.engine]} · ${shown.result.action === 'translate' ? languageTitle(source) + ' → ' + languageTitle(target) : LANGUAGE_ACTIONS.find(item => item.id === shown.result.action)?.title}`}</Text>} footer={<Text>结果可能有误，请以原文为准。生成的文字不会打开链接或执行指令；只保留在当前页面。</Text>}>
      {shown.result.action === 'translate' ? <Toggle title="双语对照" value={showOriginal} onChanged={setShowOriginal} /> : null}
      {shown.result.action === 'translate' ? shown.result.paragraphs.map((item, index) => <VStack key={index} alignment="leading" spacing={8} padding={{ vertical: 8 }} frame={{ maxWidth: 'infinity', alignment: 'leading' }}>{showOriginal ? <Text font="subheadline" foregroundStyle="secondaryLabel" textSelection fixedSize={{ horizontal: false, vertical: true }}>{item.original}</Text> : null}<Text font="body" textSelection fixedSize={{ horizontal: false, vertical: true }}>{item.translated}</Text></VStack>) : <Text font="body" textSelection fixedSize={{ horizontal: false, vertical: true }}>{shown.result.text}</Text>}
      <Button title="复制结果" systemImage="doc.on.doc" action={() => { void copy() }} disabled={busy} frame={{ minHeight: 44 }} />
      <Button title={speaking ? '停止朗读' : '朗读结果…'} systemImage={speaking ? 'stop.circle' : 'speaker.wave.2'} action={() => { void speak() }} disabled={busy} frame={{ minHeight: 44 }} />
      {mode === 'writing' && onApply && scope === 'all' && shown.result.action !== 'explain' ? <Button title="核对后替换写信正文…" systemImage="arrow.uturn.backward" action={() => { void apply() }} disabled={busy} frame={{ minHeight: 44 }} /> : null}
      {mode === 'writing' && scope !== 'all' ? <Text font="caption" foregroundStyle="secondaryLabel">选段结果仅供对照与复制，不会替换整篇写信正文。</Text> : null}
    </Section> : null}
    {shown && previousComparable ? <Section header={<Text>上次结果对照</Text>}><Toggle title="显示上次处理结果" value={showPrevious} onChanged={setShowPrevious} />{showPrevious ? <Text font="body" textSelection>{`${ENGINE_TITLES[previous.result.engine]}\n${previous.result.text}`}</Text> : null}</Section> : null}
    <Section><Text font="caption" foregroundStyle="secondaryLabel">Apple 系统翻译可能提示下载语言包；端侧写作取决于 Apple Intelligence。云端 AI 配置一次后直接处理，失败不自动重试或切换服务。关闭页面即丢弃结果。</Text></Section>
  </List></NavigationStack>
}
