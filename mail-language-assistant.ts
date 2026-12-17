/** Scripting AI adapter. Stores account/model identifiers only, never text or results. */
import type { AbortSignal } from 'scripting'
import { languageConfigStore, requestCloudLanguage } from './mail-language-service'
import type { CloudLanguageConfig } from './mail-language-service'

export type ScriptingLanguageConfig = { kind: 'scripting'; providerID: string; modelId: string }
export type LanguageAISelection = ScriptingLanguageConfig | { kind: 'custom' }
export type LanguageAIConfig = CloudLanguageConfig | ScriptingLanguageConfig
export type LanguageAssistantPort = Pick<typeof Assistant, 'getProviders' | 'requestStreaming'>
type AssistantStream = Awaited<ReturnType<typeof Assistant.requestStreaming>>
type AssistantReader = ReturnType<AssistantStream['getReader']>

const MESSAGES = {
  config: '请在「设置 → 翻译与写作」选择并保存 AI 模型；未发送文字。',
  storage: 'AI 接入配置暂不可读或未能保存，原记录不会自动覆盖。请重开设置，或明确移除本机配置后重试。',
  unavailable: '所选 Scripting 账号或文字模型已不可用。请在设置中重新选择；未切换到其他服务。',
  changed: 'AI 配置已在其他页面变化，本次未覆盖该配置。请重新打开设置后再试。',
  network: 'Scripting AI 请求未完成，请检查网络、服务登录状态与模型权限；未重试或切换服务。',
  timeout: 'Scripting AI 请求超时，已停止接收结果；未重试或切换服务。',
  cancelled: '本次 AI 请求已停止，迟到结果不会应用。',
  response: 'AI 未返回可用的完整文字结果，请重试；未切换服务。',
} as const
export class ScriptingLanguageError extends Error {
  constructor(public readonly code: keyof typeof MESSAGES) { super(MESSAGES[code]); this.name = 'ScriptingLanguageError' }
}
function fail(code: keyof typeof MESSAGES): never { throw new ScriptingLanguageError(code) }
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value) }
function identifier(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512 || !/^[\x21-\x7e]+$/.test(value)) fail('config')
  return value
}
export function normalizeLanguageAISelection(value: unknown): LanguageAISelection {
  if (!record(value)) fail('config')
  if (value.kind === 'custom' && Object.keys(value).length === 1) return { kind: 'custom' }
  if (value.kind !== 'scripting' || Object.keys(value).length !== 3) fail('config')
  return { kind: 'scripting', providerID: identifier(value.providerID), modelId: identifier(value.modelId) }
}

/** Fail closed on unreadable/corrupt records; no implicit account or service fallback. */
export class LanguageAISelectionStore {
  constructor(private readonly io: { read(): string | null; write(value: string): boolean; remove(): boolean }) {}
  load(): LanguageAISelection | null {
    try {
      const raw = this.io.read()
      if (raw === null) return null
      if (typeof raw !== 'string' || raw.length > 4096) fail('storage')
      const parsed: unknown = JSON.parse(raw)
      if (!record(parsed) || parsed.version !== 1) fail('storage')
      const { version: _, ...selection } = parsed
      return normalizeLanguageAISelection(selection)
    } catch { fail('storage') }
  }
  save(value: LanguageAISelection): void {
    const safe = normalizeLanguageAISelection(value)
    this.load() // Corruption must be explicitly cleared, not silently replaced.
    try {
      if (!this.io.write(JSON.stringify({ version: 1, ...safe }))) fail('storage')
      if (JSON.stringify(this.load()) !== JSON.stringify(safe)) fail('storage')
    } catch { fail('storage') }
  }
  clear(): void {
    try { this.io.remove(); if (this.io.read() !== null) fail('storage') } catch { fail('storage') }
  }
}
const SELECTION_KEY = ['seek-mail', 'language', 'ai-selection', 'v1'].join('.')
export const languageAISelectionStore = new LanguageAISelectionStore({
  read: () => {
    const raw: unknown = Keychain.get(SELECTION_KEY, { synchronizable: false })
    if (typeof raw === 'string') return raw
    if ((raw === null || raw === undefined) && Keychain.contains(SELECTION_KEY, { synchronizable: false }) === false) return null
    fail('storage')
  },
  write: raw => Keychain.set(SELECTION_KEY, raw, { synchronizable: false, accessibility: 'first_unlock_this_device' }),
  remove: () => Keychain.remove(SELECTION_KEY, { synchronizable: false }),
})
export function isScriptingLanguageConfig(config: LanguageAIConfig): config is ScriptingLanguageConfig { return 'kind' in config && config.kind === 'scripting' }
/** Old custom configurations keep working until the user explicitly selects another connection. */
export function loadLanguageAIConfig(): LanguageAIConfig | null {
  const selection = languageAISelectionStore.load()
  return selection?.kind === 'scripting' ? selection : languageConfigStore.load()
}

/** getProviders() reads Scripting's configured model metadata locally; it exposes no credentials. */
export function resolveScriptingLanguageModel(config: ScriptingLanguageConfig, providers: Assistant.ProviderInfo[]): Assistant.ProviderInfo {
  const safe = normalizeLanguageAISelection(config)
  if (safe.kind !== 'scripting' || !Array.isArray(providers)) fail('unavailable')
  const matches = providers.filter(item => item.providerID === safe.providerID)
  if (matches.length !== 1) fail('unavailable')
  const provider = matches[0]
  if (!Object.prototype.hasOwnProperty.call(provider.models, safe.modelId) || provider.models[safe.modelId]?.imageOnly === true) fail('unavailable')
  return provider
}
/** A first-time suggestion only. It is never saved or used for a request without an explicit save. */
export function suggestScriptingLanguageModel(providers: Assistant.ProviderInfo[]): ScriptingLanguageConfig | null {
  const provider = providers[0]
  if (!provider) return null
  const suggestion: ScriptingLanguageConfig = { kind: 'scripting', providerID: provider.providerID, modelId: provider.modelId }
  try { resolveScriptingLanguageModel(suggestion, providers); return suggestion } catch { return null }
}

export async function requestScriptingLanguage(
  config: ScriptingLanguageConfig, system: string, user: string,
  options?: { signal?: AbortSignal; current?: () => boolean; assistant?: LanguageAssistantPort; timeoutMs?: number },
): Promise<string> {
  const selection = normalizeLanguageAISelection(config)
  if (selection.kind !== 'scripting' || typeof system !== 'string' || !system.trim() || typeof user !== 'string' || !user.trim()) fail('config')
  const port = options?.assistant ?? Assistant
  const signal = options?.signal
  let reader: AssistantReader | null = null
  let stopped = false, timedOut = false
  let rejectDeadline: (error: ScriptingLanguageError) => void = () => {}
  const deadline = new Promise<never>((_, reject) => { rejectDeadline = reject })
  void deadline.catch(() => {})
  function cancelReader(value: AssistantReader | null) { try { if (value) void value.cancel().catch(() => {}) } catch { /* best effort */ } }
  function discardStream(stream: AssistantStream) {
    try { const late = stream.getReader(); cancelReader(late); try { late.releaseLock() } catch { /* best effort */ } } catch { /* best effort */ }
  }
  const cancel = () => { stopped = true; cancelReader(reader); rejectDeadline(new ScriptingLanguageError('cancelled')) }
  const assertCurrent = () => {
    if (timedOut) fail('timeout')
    if (stopped) fail('cancelled')
    let current = true
    try { current = (!options?.current || options.current() === true) && signal?.aborted !== true } catch { current = false }
    if (!current) { cancel(); fail('cancelled') }
  }
  const timeout = options?.timeoutMs ?? 80_000
  const timer = setTimeout(() => { timedOut = true; stopped = true; cancelReader(reader); rejectDeadline(new ScriptingLanguageError('timeout')) }, Math.max(1, Math.min(timeout, 80_000)))
  try {
    assertCurrent()
    signal?.addEventListener('abort', cancel)
    assertCurrent()
    const providers = await Promise.race([port.getProviders(), deadline])
    assertCurrent()
    resolveScriptingLanguageModel(selection, providers)
    // Explicit account and model: deleted IDs reject, never use a global default.
    // Non-empty systemPrompt disables Assistant Tools; messages contain only this task's data.
    const pending = port.requestStreaming({ providerID: selection.providerID, modelId: selection.modelId, systemPrompt: system, messages: { role: 'user', content: user } })
    void pending.then(stream => { if (stopped) discardStream(stream) }, () => {})
    const stream = await Promise.race([pending, deadline])
    try { assertCurrent() } catch (error) { discardStream(stream); throw error }
    reader = stream.getReader()
    let result = '', received = 0
    for (;;) {
      assertCurrent()
      const step = await Promise.race([reader.read(), deadline])
      assertCurrent()
      if (step.done) break
      const chunk = step.value
      if (chunk.type === 'text' || chunk.type === 'reasoning') {
        if (typeof chunk.content !== 'string') fail('response')
        received += chunk.content.length
        if (received > 200_000) fail('response')
        if (chunk.type === 'text') result += chunk.content
      } else if (chunk.type !== 'usage') fail('response')
    }
    assertCurrent()
    if (!result.trim()) fail('response')
    return result
  } catch (error) {
    stopped = true; cancelReader(reader)
    if (error instanceof ScriptingLanguageError) throw error
    throw new ScriptingLanguageError('network')
  } finally {
    clearTimeout(timer)
    try { signal?.removeEventListener('abort', cancel) } catch { /* best effort */ }
    try { reader?.releaseLock() } catch { /* best effort */ }
  }
}

/** Explicit online probe: fixed synthetic text only, no mail, history, tools or persistence. */
export async function verifyLanguageAI(config: LanguageAIConfig, options?: { signal?: AbortSignal; current?: () => boolean }): Promise<void> {
  const system = 'This is a connection test. Reply with exactly OK and no other text.'
  const user = 'Seek Mail connection test.'
  const answer = isScriptingLanguageConfig(config)
    ? await requestScriptingLanguage(config, system, user, options)
    : await requestCloudLanguage(config, system, user, options)
  if (answer.trim() !== 'OK') fail('response')
}
