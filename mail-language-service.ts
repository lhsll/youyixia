/**
 * 云端语言模型配置与请求模块。
 *
 * 安全边界：
 * - 配置整体作为一条版本化 JSON 记录保存在本脚本 Keychain，不跨设备同步。
 * - 只接受 HTTPS、无凭据/查询/哈希/百分号歧义的 /chat/completions 端点。
 * - API Key 不回显、不打印、不拼进错误信息；错误只使用固定安全文案。
 * - 请求拒绝所有重定向，只允许配置的规范化端点；不自动重试或降级。
 * - 响应正文有界读取，全部字节收齐后一次性解码，避免流式多字节乱码。
 */
import { AbortController, fetch } from 'scripting'
import type { AbortSignal, Response } from 'scripting'

export type CloudLanguageConfig = { endpoint: string; model: string; apiKey: string }

/** 预设只用于表单预填，不构成网络白名单；自定义主机同样受端点校验约束。 */
export const CLOUD_LANGUAGE_PRESETS: readonly { id: string; title: string; endpoint: string; model: string }[] = [
  { id: 'openai', title: 'OpenAI', endpoint: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o-mini' },
  { id: 'deepseek', title: 'DeepSeek', endpoint: 'https://api.deepseek.com/chat/completions', model: 'deepseek-chat' },
  { id: 'openrouter', title: 'OpenRouter', endpoint: 'https://openrouter.ai/api/v1/chat/completions', model: 'openai/gpt-4o-mini' },
  { id: 'custom', title: '自定义', endpoint: '', model: '' },
]

const STORE_KEY = ['seek-mail', 'language', 'cloud', 'v1'].join('.')
const STORE_VERSION = 1
const MAX_ENDPOINT_LENGTH = 1024
const MAX_MODEL_LENGTH = 160
const MAX_KEY_LENGTH = 4096
const MAX_RECORD_LENGTH = 32 * 1024
const ENDPOINT_PATH = '/chat/completions'
const MAX_RESPONSE_BYTES = 256 * 1024
const NATIVE_TIMEOUT_SECONDS = 75
const TOTAL_TIMEOUT_MS = 80 * 1000

/* ------------------------------------------------------------------ */
/* 固定错误                                                            */
/* ------------------------------------------------------------------ */

const ERROR_MESSAGES = {
  config: '语言模型配置无效，请检查接口地址、模型和 API Key。',
  storage: '无法安全保存语言模型配置，请稍后重试。',
  network: '无法连接语言模型服务，请检查网络后重试。',
  timeout: '语言模型请求超时，请稍后重试。',
  redirect: '语言模型接口返回了重定向，已拒绝跟随。',
  endpoint: '语言模型接口返回了不匹配的地址，已停止处理。',
  auth: 'API Key 无效或已失效，请检查配置。',
  permission: '当前 API Key 没有调用该模型的权限。',
  rate: '请求过于频繁，请稍后再试。',
  http: '语言模型服务返回了错误，请稍后重试。',
  response: '语言模型返回了无法使用的结果，请稍后重试。',
  cancelled: '本次语言模型请求已取消。',
} as const

export class LanguageServiceError extends Error {
  constructor(public readonly code: keyof typeof ERROR_MESSAGES) {
    super(ERROR_MESSAGES[code])
    this.name = 'LanguageServiceError'
  }
}

function configError(): never { throw new LanguageServiceError('config') }
function storageError(): never { throw new LanguageServiceError('storage') }

/* ------------------------------------------------------------------ */
/* 校验与规范化                                                        */
/* ------------------------------------------------------------------ */

/**
 * 只接受可直接比较的 HTTPS 端点：ASCII 可打印字符、无 userinfo、查询、哈希、
 * 百分号转义、反斜杠、端口仅允许 443（显式或省略）、路径以 /chat/completions 结尾。
 * 返回的字符串是后续存储与响应 URL 比较的唯一规范形式。
 */
function canonicalEndpoint(raw: unknown): string {
  if (typeof raw !== 'string') configError()
  const input = raw
  if (input.length === 0 || input.length > MAX_ENDPOINT_LENGTH) configError()
  if (!input.startsWith('https://')) configError()
  // 端点只使用 URL 结构所需的安全 ASCII；这同时拒绝空白、控制字符、反斜杠、
  // '%'、'?'、'#'、'@' 与任何可能引起转义/凭据歧义的字符。
  if (!/^[A-Za-z0-9._~:/\[\]-]+$/.test(input)) configError()
  // 在 URL 归一化之前拒绝原始路径里的点段与空段，避免 /v1/../chat/completions
  // 被解析器折叠成合法路径。
  const afterScheme = input.slice('https://'.length)
  if (afterScheme.includes('//') || afterScheme.includes('/./') || afterScheme.includes('/../')) configError()

  let parsed: URL
  try { parsed = new URL(input) } catch { configError() }
  if (parsed.protocol !== 'https:') configError()
  if (parsed.username !== '' || parsed.password !== '') configError()
  if (parsed.search !== '' || parsed.hash !== '') configError()
  if (parsed.port !== '' && parsed.port !== '443') configError()

  let host = parsed.hostname.toLowerCase()
  if (host.length === 0 || host.length > 253) configError()
  if (host.startsWith('[') && host.endsWith(']')) {
    const inner = host.slice(1, -1)
    if (inner.length === 0 || !inner.includes(':') || !/^[0-9a-f:.]+$/i.test(inner)) configError()
  } else {
    if (!/^[a-z0-9.-]+$/.test(host)) configError()
    if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) configError()
    for (const label of host.split('.')) {
      if (label.length === 0 || label.length > 63) configError()
      if (label.startsWith('-') || label.endsWith('-')) configError()
    }
  }

  const path = parsed.pathname
  if (!path.startsWith('/') || path.length > 512) configError()
  if (!path.endsWith(ENDPOINT_PATH)) configError()
  if (path.includes('//') || path.includes('/./') || path.includes('/../')) configError()

  return `https://${host}${path}`
}

function cleanModel(raw: unknown): string {
  if (typeof raw !== 'string') configError()
  const model = raw.trim()
  if (model.length === 0 || model.length > MAX_MODEL_LENGTH) configError()
  // 安全可打印的模型标识字符；不含空白、控制、引号或路径逃逸字符。
  if (!/^[A-Za-z0-9@][A-Za-z0-9@._:/+-]*$/.test(model)) configError()
  return model
}

function cleanApiKey(raw: unknown, allowEmpty: boolean): string {
  if (typeof raw !== 'string') configError()
  const key = raw.trim()
  if (key.length > MAX_KEY_LENGTH) configError()
  if (!allowEmpty && key.length === 0) configError()
  for (let index = 0; index < key.length; index++) {
    const code = key.charCodeAt(index)
    if (code < 0x21 || code > 0x7e) configError()
  }
  return key
}

export function validateCloudLanguageConfig(value: CloudLanguageConfig): CloudLanguageConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) configError()
  return {
    endpoint: canonicalEndpoint(value.endpoint),
    model: cleanModel(value.model),
    apiKey: cleanApiKey(value.apiKey, false),
  }
}

/* ------------------------------------------------------------------ */
/* 配置存储                                                            */
/* ------------------------------------------------------------------ */

interface StoredConfig { version: 1; endpoint: string; model: string; apiKey: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export class LanguageConfigStore {
  constructor(private readonly io: {
    read(): string | null
    write(raw: string): boolean
    remove(): boolean
  }) {}

  /** 缺失返回 null；存在但损坏/不可读时抛错，须明确清除，绝不自动覆盖。 */
  load(): CloudLanguageConfig | null {
    let raw: string | null
    try { raw = this.io.read() } catch { throw new LanguageServiceError('storage') }
    if (raw === null) return null
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_RECORD_LENGTH) storageError()
    try {
      const parsed: unknown = JSON.parse(raw)
      if (!isRecord(parsed) || parsed.version !== STORE_VERSION) storageError()
      const keys = Object.keys(parsed)
      if (keys.length !== 4) storageError()
      if (!keys.includes('version') || !keys.includes('endpoint') || !keys.includes('model') || !keys.includes('apiKey')) storageError()
      return validateCloudLanguageConfig({
        endpoint: parsed.endpoint as string,
        model: parsed.model as string,
        apiKey: parsed.apiKey as string,
      })
    } catch { storageError() }
  }

  /**
   * 准备验证或保存，仅读不写。空白 Key 仅在端点与已保存记录完全一致时沿用；
   * 更换主机或路径绝不迁移 Key。save() 写入后回读核对，失败抛固定安全错误。
   */
  prepare(input: CloudLanguageConfig): CloudLanguageConfig {
    if (!input || typeof input !== 'object' || Array.isArray(input)) configError()
    const endpoint = canonicalEndpoint(input.endpoint)
    const model = cleanModel(input.model)
    let apiKey = cleanApiKey(input.apiKey, true)
    const saved = this.load() // Read failure/corruption must not be overwritten, even with a new key.
    if (apiKey.length === 0) {
      if (!saved || saved.endpoint !== endpoint) configError()
      apiKey = saved.apiKey
    }
    return validateCloudLanguageConfig({ endpoint, model, apiKey })
  }

  save(input: CloudLanguageConfig): void {
    const safe = this.prepare(input)
    const record: StoredConfig = {
      version: STORE_VERSION,
      endpoint: safe.endpoint,
      model: safe.model,
      apiKey: safe.apiKey,
    }
    const raw = JSON.stringify(record)
    let written: boolean
    try { written = this.io.write(raw) } catch { storageError() }
    if (!written) storageError()
    let verified: CloudLanguageConfig | null
    try { verified = this.load() } catch { storageError() }
    if (!verified || verified.endpoint !== safe.endpoint || verified.model !== safe.model || verified.apiKey !== safe.apiKey) storageError()
  }

  /** 清除并回读确认；不把 remove() 的返回值当作唯一证据。 */
  clear(): void {
    try { this.io.remove() } catch { storageError() }
    let raw: string | null
    try { raw = this.io.read() } catch { storageError() }
    if (raw !== null) storageError()
  }
}

function nativeRead(): string | null {
  const raw: unknown = Keychain.get(STORE_KEY, { synchronizable: false })
  if (typeof raw === 'string') return raw
  // Only independently confirmed absence is treated as an empty native record.
  if ((raw === null || raw === undefined) && Keychain.contains(STORE_KEY, { synchronizable: false }) === false) return null
  throw new LanguageServiceError('storage')
}

// 惰性驱动：模块导入本身不读 Keychain、不发网络请求。
export const languageConfigStore = new LanguageConfigStore({
  read: nativeRead,
  write: raw => Keychain.set(STORE_KEY, raw, { synchronizable: false, accessibility: 'first_unlock_this_device' }),
  remove: () => Keychain.remove(STORE_KEY, { synchronizable: false }),
})

/* ------------------------------------------------------------------ */
/* 请求                                                                */
/* ------------------------------------------------------------------ */

function abortQuietly(controller: AbortController): void {
  try { controller.abort() } catch { /* ignore */ }
}

function chunkBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value
  const candidate = value as { toUint8Array?: () => Uint8Array | null } | null
  const bytes = candidate && typeof candidate.toUint8Array === 'function' ? candidate.toUint8Array() : null
  if (bytes instanceof Uint8Array) return bytes
  throw new LanguageServiceError('response')
}

export async function requestCloudLanguage(
  config: CloudLanguageConfig,
  system: string,
  user: string,
  options?: { signal?: AbortSignal; current?: () => boolean; fetcher?: typeof fetch },
): Promise<string> {
  const safe = validateCloudLanguageConfig(config)
  if (typeof system !== 'string') configError()
  if (typeof user !== 'string' || user.length === 0) configError()

  const signal = options?.signal
  let preAborted = false
  try { preAborted = signal?.aborted === true } catch { throw new LanguageServiceError('network') }
  if (preAborted) throw new LanguageServiceError('cancelled')
  const current = options?.current
  const transport = options?.fetcher ?? fetch

  const controller = new AbortController()
  let timedOut = false
  let cancelled = false
  const cancel = () => { cancelled = true; abortQuietly(controller); deadlineReject(new LanguageServiceError('cancelled')) }
  const onExternalAbort = () => cancel()
  let deadlineReject: (reason: LanguageServiceError) => void = () => {}
  const deadline = new Promise<never>((_, reject) => { deadlineReject = reject })
  void deadline.catch(() => {}) // Immediate abort before the first race must not be unhandled.
  // Race both headers and body reads so a stalled reader cannot outlive the deadline.
  const timer = setTimeout(() => { timedOut = true; abortQuietly(controller); deadlineReject(new LanguageServiceError('timeout')) }, TOTAL_TIMEOUT_MS)

  const assertCurrent = (): void => {
    if (timedOut) throw new LanguageServiceError('timeout')
    if (cancelled) throw new LanguageServiceError('cancelled')
    let alive = true
    if (current) {
      try { alive = current() === true } catch { alive = false }
    }
    if (!alive) { cancelled = true; abortQuietly(controller); throw new LanguageServiceError('cancelled') }
  }

  try {
    assertCurrent()
    if (signal) {
      try { signal.addEventListener('abort', onExternalAbort) } catch { throw new LanguageServiceError('network') }
      // 监听注册与已中止状态之间存在竞态时，立刻按取消处理。
      let lateAbort = false
      try { lateAbort = signal.aborted === true } catch { lateAbort = true }
      if (lateAbort) { cancel(); throw new LanguageServiceError('cancelled') }
    }

    let response: Response
    try {
      response = await Promise.race([transport(safe.endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${safe.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          model: safe.model,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
          temperature: 0.2,
          stream: false,
          max_tokens: 6000,
        }),
        signal: controller.signal,
        timeout: NATIVE_TIMEOUT_SECONDS,
        handleRedirect: async () => null,
      }), deadline])
    } catch (error) {
      if (error instanceof LanguageServiceError) throw error
      if (timedOut) throw new LanguageServiceError('timeout')
      if (cancelled) throw new LanguageServiceError('cancelled')
      throw new LanguageServiceError('network')
    }

    assertCurrent()

    let status: number
    let ok: boolean
    let returnedUrl: string
    let isRedirected: boolean
    try {
      status = response.status
      ok = response.ok
      returnedUrl = typeof response.url === 'string' ? response.url : ''
      isRedirected = (response as Response & { redirected?: boolean }).redirected === true
    } catch { throw new LanguageServiceError('response') }

    if ((status >= 300 && status < 400) || isRedirected) {
      abortQuietly(controller)
      throw new LanguageServiceError('redirect')
    }

    if (returnedUrl.length > 0) {
      let normalized: string
      try { normalized = canonicalEndpoint(returnedUrl) } catch { throw new LanguageServiceError('endpoint') }
      if (normalized !== safe.endpoint) throw new LanguageServiceError('endpoint')
    }

    if (!ok) {
      abortQuietly(controller)
      if (status === 401) throw new LanguageServiceError('auth')
      if (status === 403) throw new LanguageServiceError('permission')
      if (status === 429) throw new LanguageServiceError('rate')
      throw new LanguageServiceError('http')
    }

    let contentType: string
    let declaredHeader: string | null
    let expected: number | undefined
    try {
      contentType = response.headers.get('content-type') ?? ''
      declaredHeader = response.headers.get('content-length')
      expected = response.expectedContentLength
    } catch { throw new LanguageServiceError('response') }
    const mime = contentType.split(';')[0].trim().toLowerCase()
    if (mime !== 'application/json') {
      abortQuietly(controller)
      throw new LanguageServiceError('response')
    }

    if (declaredHeader !== null) {
      const trimmed = declaredHeader.trim()
      if (!/^\d+$/.test(trimmed)) { abortQuietly(controller); throw new LanguageServiceError('response') }
      const declared = Number(trimmed)
      if (!Number.isSafeInteger(declared) || declared > MAX_RESPONSE_BYTES) { abortQuietly(controller); throw new LanguageServiceError('response') }
    }
    // Apple's expectedContentLength is -1 when the length is unknown; only a
    // positive value is a declared length that can be enforced.
    if (typeof expected === 'number' && expected > 0) {
      if (!Number.isSafeInteger(expected) || expected > MAX_RESPONSE_BYTES) { abortQuietly(controller); throw new LanguageServiceError('response') }
    }

    let body: Response['body']
    try { body = response.body } catch { abortQuietly(controller); throw new LanguageServiceError('response') }
    if (!body || typeof body.getReader !== 'function') { abortQuietly(controller); throw new LanguageServiceError('response') }
    let reader: ReturnType<typeof body.getReader>
    try { reader = body.getReader() } catch { abortQuietly(controller); throw new LanguageServiceError('response') }
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        assertCurrent()
        const step = await Promise.race([reader.read(), deadline])
        if (step.done) break
        assertCurrent()
        const bytes = chunkBytes(step.value)
        total += bytes.byteLength
        if (total > MAX_RESPONSE_BYTES) throw new LanguageServiceError('response')
        chunks.push(bytes)
      }
      assertCurrent()
    } catch (error) {
      try { await reader.cancel() } catch { /* ignore */ }
      if (error instanceof LanguageServiceError) throw error
      if (timedOut) throw new LanguageServiceError('timeout')
      if (cancelled) throw new LanguageServiceError('cancelled')
      throw new LanguageServiceError('response')
    } finally {
      try { reader.releaseLock() } catch { /* ignore */ }
    }

    let text: string
    try {
      const all = new Uint8Array(total)
      let offset = 0
      for (const bytes of chunks) { all.set(bytes, offset); offset += bytes.byteLength }
      // 只在这里解码一次：运行时 TextDecoder 的流式解码会拆坏多字节字符。
      text = new TextDecoder('utf-8', { fatal: false }).decode(all)
    } catch { throw new LanguageServiceError('response') }

    assertCurrent()
    if (text.trim().length === 0) throw new LanguageServiceError('response')

    let parsed: unknown
    try { parsed = JSON.parse(text) } catch { throw new LanguageServiceError('response') }

    assertCurrent()
    if (!isRecord(parsed)) throw new LanguageServiceError('response')
    if ('error' in parsed && parsed.error !== undefined && parsed.error !== null) throw new LanguageServiceError('response')
    const choices = parsed.choices
    if (!Array.isArray(choices) || choices.length === 0) throw new LanguageServiceError('response')
    const choice = choices[0]
    if (!isRecord(choice)) throw new LanguageServiceError('response')

    const finish = choice.finish_reason
    if (finish !== undefined && finish !== null && finish !== '' && finish !== 'stop') {
      throw new LanguageServiceError('response')
    }

    const message = choice.message
    if (!isRecord(message)) throw new LanguageServiceError('response')
    if ('refusal' in message && message.refusal !== undefined && message.refusal !== null && message.refusal !== '') {
      throw new LanguageServiceError('response')
    }
    if (message.tool_calls != null || message.function_call != null) throw new LanguageServiceError('response')
    const content = message.content
    if (typeof content !== 'string' || content.trim().length === 0) throw new LanguageServiceError('response')

    assertCurrent()
    return content
  } catch (error) {
    abortQuietly(controller)
    if (error instanceof LanguageServiceError) throw error
    throw new LanguageServiceError(timedOut ? 'timeout' : cancelled ? 'cancelled' : 'response')
  } finally {
    clearTimeout(timer)
    if (signal) { try { signal.removeEventListener('abort', onExternalAbort) } catch { /* ignore */ } }
  }
}
