/** The speech Promise acknowledges enqueueing, NOT playback completion. */
export type MailSpeechOptions = { isMarkdown: false; isSSML: false; voiceLanguage?: string }
export interface MailSpeechPort {
  speak(text: string, options: MailSpeechOptions): Promise<void>
  stop(): Promise<unknown>
  isSpeaking(): Promise<boolean>
  addListener(event: 'finish' | 'cancel', listener: () => void): void
  removeListener(event: 'finish' | 'cancel', listener: () => void): void
}
/** One page's owned utterance; no model, storage, timers or native IO in this module. */
export class MailLanguageSpeech {
  private generation = 0
  private owned = false
  private starting = false
  private disposed = false
  private cleanup: (() => void) | null = null
  private stopping: Promise<void> = Promise.resolve()
  constructor(private port: MailSpeechPort, private changed: (active: boolean) => void) {}
  get active() { return this.owned }
  private detach() { const cleanup = this.cleanup; this.cleanup = null; cleanup?.() }
  private async stopNative(): Promise<void> {
    const attempt = this.stopping.then(async () => { try { await this.port.stop() } catch {} })
    this.stopping = attempt
    await attempt
  }
  async stop(): Promise<void> {
    this.generation++
    const wasOwned = this.owned
    this.owned = false; this.detach(); this.changed(false)
    if (wasOwned) await this.stopNative()
  }
  dispose(): void { this.disposed = true; void this.stop() }
  async start(text: string, options: MailSpeechOptions, current: () => boolean): Promise<boolean> {
    if (this.disposed || this.starting || this.owned || !text.trim()) return false
    this.starting = true
    const token = ++this.generation
    const valid = () => { try { return !this.disposed && token === this.generation && current() } catch { return false } }
    let enqueued = false
    try {
      await this.stopping
      if (!valid()) return false
      // Do not append sensitive mail to somebody else's system speech queue.
      if (await this.port.isSpeaking()) throw new Error('系统已有朗读任务，请先停止其他朗读后再试。')
      if (!valid()) return false
      const complete = () => {
        void this.port.isSpeaking().then(speaking => {
          // A delayed finish/cancel from an earlier stop cannot release a newer utterance.
          if (token !== this.generation || !this.owned || speaking) return
          this.owned = false; this.detach(); this.changed(false)
        }).catch(() => {})
      }
      this.cleanup = () => { try { this.port.removeListener('finish', complete) } catch {}; try { this.port.removeListener('cancel', complete) } catch {} }
      this.port.addListener('finish', complete)
      this.port.addListener('cancel', complete)
      this.owned = true; this.changed(true)
      enqueued = true
      await this.port.speak(text, options)
      if (!valid()) { if (token === this.generation) await this.stop(); else await this.stopNative(); return false }
      // Keep ownership until the native finish/cancel event, or explicit stop/dispose.
      return true
    } catch (error) {
      if (token === this.generation) await this.stop()
      else if (enqueued) await this.stopNative()
      if (error instanceof Error && error.message === '系统已有朗读任务，请先停止其他朗读后再试。') throw error
      throw new Error('系统朗读未完成，请检查可用语音。')
    } finally { this.starting = false }
  }
}
