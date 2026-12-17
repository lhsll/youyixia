import { Navigation, List, Section, Text, TextField, SecureField, Picker, Button, ProgressView, AbortController, useState, useEffect, useRef } from 'scripting'
import { LANGUAGES } from './mail-language-core'
import { CLOUD_LANGUAGE_PRESETS, languageConfigStore, LanguageServiceError } from './mail-language-service'
import { languageAISelectionStore, normalizeLanguageAISelection, resolveScriptingLanguageModel, suggestScriptingLanguageModel, isScriptingLanguageConfig, verifyLanguageAI, ScriptingLanguageError } from './mail-language-assistant'
import type { ScriptingLanguageConfig, LanguageAISelection } from './mail-language-assistant'
import { DEFAULT_LANGUAGE_PREFERENCES, getMailLanguagePreferences, saveMailLanguagePreferences } from './mail-language-preferences'
import { onDeviceWritingAvailable } from './mail-language-runtime'
import { spark } from './spark-theme'

/** Reads this feature's configuration only after mounting; discovery is local, validation is explicit. */
export function MailLanguageSettings({ preview = false, standalone = false }: { preview?: boolean; standalone?: boolean }) {
  const dismiss = Navigation.useDismiss()
  const [preferences, setPreferences] = useState(DEFAULT_LANGUAGE_PREFERENCES)
  const [connection, setConnection] = useState<'scripting' | 'custom'>('scripting')
  const [selection, setSelection] = useState<ScriptingLanguageConfig | null>(preview ? { kind: 'scripting', providerID: 'synthetic', modelId: 'gpt-4o-mini' } : null)
  const [providers, setProviders] = useState<Assistant.ProviderInfo[]>([])
  const [preset, setPreset] = useState('custom')
  const [endpoint, setEndpoint] = useState(''), [model, setModel] = useState(''), [key, setKey] = useState('')
  const [saved, setSaved] = useState(false), [ready, setReady] = useState(preview), [choiceReady, setChoiceReady] = useState(preview)
  const [available, setAvailable] = useState(preview), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false)
  const lock = useRef(false), mounted = useRef(true), modelTouched = useRef(false), validation = useRef<AbortController | null>(null)
  useEffect(() => {
    mounted.current = true
    if (!preview) {
      setPreferences(getMailLanguagePreferences()); setAvailable(onDeviceWritingAvailable())
      let stored: LanguageAISelection | null = null
      try {
        stored = languageAISelectionStore.load()
        if (stored) { setConnection(stored.kind); if (stored.kind === 'scripting') setSelection(stored) }
        setChoiceReady(true)
      } catch { setNotice('AI 接入选择暂不可读，原记录未清除；请重开此页，或明确移除本机配置。') }
      try {
        const config = languageConfigStore.load()
        if (config) { setEndpoint(config.endpoint); setModel(config.model); setSaved(true); if (!stored) setConnection('custom') }
        setReady(true)
      } catch { setNotice(value => value || '自配 AI 配置暂不可读，原记录未清除。Scripting 接入可独立使用；如需自配服务，请重开此页或明确移除配置。') }
      // Metadata only: getProviders never fetches remote models or exposes a key.
      void Assistant.getProviders().then(items => {
        if (!mounted.current) return
        setProviders(items)
        if (stored?.kind !== 'scripting' && !modelTouched.current && !lock.current) setSelection(suggestScriptingLanguageModel(items))
      }).catch(() => { if (mounted.current) setNotice(value => value || '未能读取 Scripting 模型列表，请检查 App 内的 AI 服务配置后重新选择。') })
    }
    return () => { mounted.current = false; validation.current?.abort() }
  }, [preview])
  function choosePreset(id: string) {
    if (lock.current) return
    const item = CLOUD_LANGUAGE_PRESETS.find(value => value.id === id)
    setPreset(id); setKey(''); setNotice('配置尚未保存。')
    if (item) { setEndpoint(item.endpoint); setModel(item.model) }
  }
  function changeLanguage(field: 'source' | 'target', value: string) {
    if (lock.current) return
    const next = { ...preferences, [field]: value }
    try { if (!preview) saveMailLanguagePreferences(next); setPreferences(next); setNotice(preview ? '仅离线预览，未保存。' : '语言偏好已保存。') }
    catch { setNotice('语言偏好未能保存，请重试。') }
  }
  async function chooseModel() {
    if (lock.current || preview || !choiceReady) return
    lock.current = true; modelTouched.current = true; setBusy(true); setNotice('')
    try {
      const available = await Assistant.getProviders()
      if (!mounted.current) return
      let initial = selection
      if (initial) { try { resolveScriptingLanguageModel(initial, available) } catch { initial = null } }
      // An obsolete saved ID must not prevent opening the picker to replace it.
      const picked = await Assistant.presentModelPicker(initial ? { providerID: initial.providerID, modelId: initial.modelId } : undefined)
      if (!picked || !mounted.current) return
      const next = { kind: 'scripting' as const, providerID: picked.providerID, modelId: picked.modelId }
      const items = await Assistant.getProviders()
      resolveScriptingLanguageModel(next, items)
      if (mounted.current) { setProviders(items); setSelection(next); setNotice('模型已选择，请验证并保存。不会改变 Scripting 的全局默认模型。') }
    } catch { if (mounted.current) setNotice('模型选择未完成。请先在 Scripting 中配置可用的 AI 账号与文字模型，再重新选择。') }
    finally { lock.current = false; if (mounted.current) setBusy(false) }
  }
  async function save(verifyFirst: boolean) {
    if (lock.current || !choiceReady || connection === 'custom' && !ready || preview) return
    lock.current = true; setBusy(true); setNotice(verifyFirst ? '正在使用固定测试文字联网验证，不包含邮件内容…' : '')
    const controller = new AbortController(); validation.current = controller
    try {
      const originalSelection = JSON.stringify(languageAISelectionStore.load())
      const originalCustom = connection === 'custom' ? JSON.stringify(languageConfigStore.load()) : null
      const config = connection === 'scripting' ? normalizeLanguageAISelection(selection) : languageConfigStore.prepare({ endpoint, model, apiKey: key })
      if ('kind' in config && config.kind === 'custom') throw new ScriptingLanguageError('config')
      if (isScriptingLanguageConfig(config)) {
        const items = await Assistant.getProviders()
        resolveScriptingLanguageModel(config, items)
        if (mounted.current) setProviders(items)
      }
      if (!mounted.current) return
      if (verifyFirst) await verifyLanguageAI(config, { signal: controller.signal, current: () => mounted.current })
      if (!mounted.current) return
      if (JSON.stringify(languageAISelectionStore.load()) !== originalSelection || originalCustom !== null && JSON.stringify(languageConfigStore.load()) !== originalCustom) throw new ScriptingLanguageError('changed')
      if (isScriptingLanguageConfig(config)) languageAISelectionStore.save(config)
      else { languageConfigStore.save(config); languageAISelectionStore.save({ kind: 'custom' }); setSaved(true) }
      setKey(''); setNotice(verifyFirst ? '联网验证成功，配置已保存。之后点击「开始 AI 处理」直接使用该账号与模型，不再重复确认。' : 'AI 配置已保存，未联网验证。之后点击「开始 AI 处理」直接使用已保存模型，不再重复确认。')
    } catch (error) {
      if (mounted.current) setNotice(error instanceof ScriptingLanguageError || error instanceof LanguageServiceError ? error.message : '配置未能验证或保存，请检查连接与模型。未自动重试或切换服务。')
    } finally { if (validation.current === controller) validation.current = null; lock.current = false; if (mounted.current) setBusy(false) }
  }
  async function clear() {
    if (lock.current || preview) return
    lock.current = true; setBusy(true)
    try {
      if (!await Dialog.confirm({ title: '移除本机 AI 配置？', message: '移除本脚本保存的账号/模型选择及自配服务地址、模型和密钥。不影响邮箱账户，也不会删除 Scripting 中的服务账号或撤销服务商密钥。', confirmLabel: '移除配置', cancelLabel: '取消' }) || !mounted.current) return
      // Clear legacy credentials first, so clearing the selector cannot reactivate them.
      languageConfigStore.clear(); languageAISelectionStore.clear(); modelTouched.current = true
      if (mounted.current) { setKey(''); setEndpoint(''); setModel(''); setSaved(false); setReady(true); setChoiceReady(true); setSelection(null); setConnection('scripting'); setNotice('本机 AI 配置已移除。使用云端 AI 前需重新选择并保存模型。') }
    } catch { if (mounted.current) setNotice('AI 配置未能确认移除，请稍后重试。') }
    finally { lock.current = false; if (mounted.current) setBusy(false) }
  }
  const providerName = preview ? '示例 Scripting 账号' : providers.find(item => item.providerID === selection?.providerID)?.name
  const disabled = busy || !choiceReady || connection === 'custom' && !ready || preview
  return <List navigationTitle="翻译与写作" navigationBarTitleDisplayMode="inline" listStyle="insetGroup" tint={spark.blue} toolbar={standalone ? { cancellationAction: <Button title="关闭" action={() => dismiss()} disabled={busy} /> } : undefined}>
    <Section header={<Text>默认语言</Text>} footer={<Text>仅保存原文与目标语言，不保存选文、邮件或处理结果。</Text>}>
      <Picker title="原文语言" value={preferences.source} onChanged={(value: string) => changeLanguage('source', value)} disabled={busy}><Text tag="auto">自动识别</Text>{LANGUAGES.map(item => <Text key={item.id} tag={item.id}>{item.title}</Text>)}</Picker>
      <Picker title="目标语言" value={preferences.target} onChanged={(value: string) => changeLanguage('target', value)} disabled={busy}>{LANGUAGES.map(item => <Text key={item.id} tag={item.id}>{item.title}</Text>)}</Picker>
    </Section>
    <Section header={<Text>云端 AI</Text>} footer={<Text>配置一次后直接使用，不再逐次确认。联网验证只发送固定测试文字，不含邮件，可能产生少量费用；验证失败不会保存或改用其他服务。</Text>}>
      <Picker title="接入方式" value={connection} onChanged={(value: string) => { if (lock.current || value !== 'scripting' && value !== 'custom') return; setConnection(value); setKey(''); setNotice('接入方式尚未保存。') }} disabled={busy || !choiceReady || preview}><Text tag="scripting">Scripting AI（推荐）</Text><Text tag="custom">自配 OpenAI 兼容服务</Text></Picker>
      {connection === 'scripting' ? <Text font="subheadline" foregroundStyle="secondaryLabel" textSelection fixedSize={{ horizontal: false, vertical: true }}>{selection ? `${providerName || '已选 Scripting 账号'}\n模型：${selection.modelId}` : '尚未选择模型。请先在 Scripting 中配置 AI 服务，再从这里选择。'}</Text> : null}
      {connection === 'scripting' ? <Button title="选择 Scripting 模型…" action={() => { void chooseModel() }} disabled={busy || !choiceReady || preview} frame={{ minHeight: 44 }} /> : null}
      {connection === 'scripting' ? <Text font="caption" foregroundStyle="secondaryLabel">自动读取 Scripting 已配置的账号与模型列表，密钥由 Scripting 管理，本脚本不读取或另存。只记住所选账号与模型，不改变全局默认设置；账号或模型移除后需重新选择，不自动替换。</Text> : null}
    </Section>
    {connection === 'custom' ? <Section header={<Text>OpenAI 兼容连接</Text>} footer={<Text>配置只存本脚本的本机 Keychain，不回填已有密钥。留空只会保留完全相同地址的已有密钥；更换地址必须重新输入。仅支持 HTTPS 标准端口的 chat/completions 接口。</Text>}>
      <Picker title="服务预设" value={preset} onChanged={choosePreset} disabled={busy || !ready}>{CLOUD_LANGUAGE_PRESETS.map(item => <Text key={item.id} tag={item.id}>{item.title}</Text>)}</Picker>
      <TextField title="完整 HTTPS chat/completions 地址" value={endpoint} onChanged={value => { setEndpoint(value); setKey('') }} keyboardType="URL" textInputAutocapitalization="never" autocorrectionDisabled disabled={busy || !ready || preview} />
      <TextField title="模型名称" value={model} onChanged={setModel} textInputAutocapitalization="never" autocorrectionDisabled disabled={busy || !ready || preview} />
      <SecureField title={saved ? '新密钥（同地址留空保留）' : 'API Key'} value={key} onChanged={setKey} textInputAutocapitalization="never" autocorrectionDisabled disabled={busy || !ready || preview} />
    </Section> : null}
    <Section>
      <Button title={busy ? '正在处理…' : '验证并保存 AI 配置'} action={() => { void save(true) }} disabled={disabled || connection === 'scripting' && !selection} frame={{ minHeight: 44 }} />
      <Button title="仅保存配置（不联网）" action={() => { void save(false) }} disabled={disabled || connection === 'scripting' && !selection} frame={{ minHeight: 44 }} />
      <Button title="移除本机 AI 配置" role="destructive" action={() => { void clear() }} disabled={busy || preview} frame={{ minHeight: 44 }} />
      {busy ? <ProgressView /> : null}
      {notice ? <Text font="subheadline" foregroundStyle="secondaryLabel" accessibilityIdentifier="seek-language-settings-notice">{notice}</Text> : null}
    </Section>
    <Section header={<Text>设备上的能力</Text>}>
      <Text font="body">Apple 系统翻译：按需翻译正文或选段，支持双语对照。缺少语言包时由系统提示下载。</Text>
      <Text font="body">{available ? '端侧写作：可用。支持纠错、润色、精简、正式表达与短选文释义。' : '端侧写作：当前设备模型不可用。不会自动切换到云端。'}</Text>
      <Text font="caption" foregroundStyle="secondaryLabel">不会自动翻译、扫描其他邮件或请求图片和附件。系统可用语言不一定覆盖所有菜单语言。</Text>
    </Section>
    <Section header={<Text>文字与结果</Text>}>
      <Text font="body">点击「开始 AI 处理」即发送当前工作台选定的文字与处理指令。不附带邮箱凭据、收发件人表单、图片或附件；正文自身仍可能包含敏感信息。</Text>
      <Text font="caption" foregroundStyle="secondaryLabel">服务商可能留存文字、产生费用，详情以其政策为准。结果只留在当前页面，不自动复制、应用或发送邮件。模型可能改错数字或承诺，务必核对。失败不自动重试或切换服务。</Text>
      <Text font="caption" foregroundStyle="secondaryLabel">功能理念参考 Duo Translator，使用原生界面独立实现；不是浏览器扩展移植。网页规则、视频字幕、快捷键与云同步不在此邮箱内启用。</Text>
      {preview ? <Text font="caption" foregroundStyle="secondaryLabel">离线合成预览 · 未访问 Keychain、Storage 或任何模型。</Text> : null}
    </Section>
  </List>
}
