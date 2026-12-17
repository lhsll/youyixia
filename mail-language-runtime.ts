import { AbortController } from 'scripting'
import { runLanguageRequest, LanguageRequestError } from './mail-language-core'
import type { LanguageRequest, LanguageResult } from './mail-language-core'
import { requestCloudLanguage, LanguageServiceError } from './mail-language-service'
import { isScriptingLanguageConfig, requestScriptingLanguage, ScriptingLanguageError } from './mail-language-assistant'
import type { LanguageAIConfig } from './mail-language-assistant'

export function onDeviceWritingAvailable(): boolean {
  try { return LanguageModelSession.isAvailable === true } catch { return false }
}
/** A single explicitly-started task; construction does not read storage or use the network. */
export class MailLanguageTask {
  private cancelled = false
  private started = false
  private controller = new AbortController()
  private session: LanguageModelSession | null = null
  cancel(): void { this.cancelled = true; this.controller.abort(); this.session?.dispose(); this.session = null }
  async run(request: LanguageRequest, translation: Translation, cloud: LanguageAIConfig | null, current: () => boolean): Promise<LanguageResult> {
    if (this.started) throw new Error('本次任务已经启动，请勿重复提交。')
    this.started = true
    const valid = () => !this.cancelled && current()
    let timer: ReturnType<typeof setTimeout> | undefined
    let failureMessage = ''
    const assertCurrent = () => { if (!valid()) throw new Error('页面或账户状态已变化，本次结果已丢弃。') }
    try {
      assertCurrent()
      const execution = runLanguageRequest(request, {
        apple: async (texts, source, target) => {
          assertCurrent()
          try {
            const result = await translation.translateBatch({ texts, source: source === 'auto' ? undefined : source, target })
            assertCurrent(); return result
          } catch { failureMessage = valid() ? '系统翻译暂不可用。请检查语言包，或指定原文语言后重试；未改用云端。' : '本次任务已停止。'; throw new Error(failureMessage) }
        },
        device: async (system, user) => {
          assertCurrent()
          if (!onDeviceWritingAvailable()) { failureMessage = '此设备的端侧写作模型不可用；未改用云端。'; throw new Error(failureMessage) }
          try {
            this.session = new LanguageModelSession({ instructions: system })
            const result = await this.session.respond(user, { temperature: 0.2, maxResponseTokens: 1600 })
            assertCurrent(); return result.content
          } catch { failureMessage = valid() ? '端侧写作未完成，可能是不支持的语言或模型上下文限制。可缩短文字后重试；未改用云端。' : '本次任务已停止。'; throw new Error(failureMessage) }
        },
        cloud: async (system, user) => {
          assertCurrent()
          if (!cloud) throw new Error('请先在「设置 → 翻译与写作」配置 AI 服务。')
          try {
            const options = { signal: this.controller.signal, current: valid }
            return isScriptingLanguageConfig(cloud)
              ? await requestScriptingLanguage(cloud, system, user, options)
              : await requestCloudLanguage(cloud, system, user, options)
          } catch (error) { if (error instanceof LanguageServiceError || error instanceof ScriptingLanguageError) failureMessage = error.message; throw new Error('Cloud language request failed') }
        },
      }, valid)
      const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => { this.cancel(); reject(new Error('处理超过 90 秒，已停止接收结果。未自动重试，请缩短文字后再试。')) }, 90_000) })
      const result = await Promise.race([execution, deadline])
      assertCurrent(); return result
    } catch (error) {
      if (error instanceof LanguageRequestError && error.code === 'failed' && failureMessage) throw new Error(failureMessage)
      throw error
    } finally { if (timer !== undefined) clearTimeout(timer); this.session?.dispose(); this.session = null }
  }
}
