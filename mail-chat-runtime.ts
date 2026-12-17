import { AbortController } from 'scripting'
import type { AbortSignal } from 'scripting'
import type { UnifiedMail } from './aggregate-inbox'
import { MAIL_CHAT_LIMITS, MAIL_CHAT_FOLDER_LABELS, MAIL_CHAT_PLAN_SYSTEM, MAIL_CHAT_ANSWER_SYSTEM, mailChatQuestion, mailChatHistory, parseMailChatPlan, resolveMailChatPlan, mailChatReference, mailChatAnswerData } from './mail-chat-core'
import type { MailChatPlan, MailChatTurn, MailChatReply, MailChatSelection } from './mail-chat-core'
import { mailChatGlobalAction, mailChatPendingAction, mailChatActionProposalText } from './mail-chat-action-core'

export interface MailChatPort {
  scope: string
  request(system: string, user: string, options: { signal: AbortSignal; current: () => boolean }): Promise<string>
  lookup(plan: MailChatPlan, current: () => boolean): Promise<{ items: UnifiedMail[]; notes: string[] }>
  read(item: UnifiedMail, current: () => boolean): Promise<string>
}
const ERRORS = {
  cancelled: '已停止接收结果。已发出的文字与服务端计费无法撤回。',
  stale: '邮箱账户或邮件状态已变化，请关闭 AI 助理后重新打开。',
  timeout: '本次查询超时，已停止接收结果。可以缩小范围后重试。',
  busy: '当前问题正在处理，请等待完成或先停止。',
  model: 'AI 请求未完成，请检查已保存模型、网络和服务权限；未重试或切换 AI 服务。',
  lookup: '邮件检索未完成，请先回收件箱确认账户连接，再重试。',
  response: 'AI 没有返回可用的文字回答，请重试。',
} as const
export class MailChatError extends Error {
  constructor(public readonly code: keyof typeof ERRORS) { super(ERRORS[code]); this.name = 'MailChatError' }
}
/** One-shot coordinator. IO is injected so offline tests cannot reach mail or models. */
export class MailChatTask {
  private controller = new AbortController()
  private cancelled = false
  private timedOut = false
  private started = false
  private rejectStop: (error: MailChatError) => void = () => {}
  cancel() {
    this.cancelled = true
    try { this.controller.abort() } catch {}
    this.rejectStop(new MailChatError('cancelled'))
  }
  async run(questionValue: string, history: MailChatTurn[], port: MailChatPort, current: () => boolean, stage: (text: string) => void = () => {}, timeoutMs = 150_000, selection: MailChatSelection = { folder: 'auto', depth: 'auto' }): Promise<MailChatReply> {
    if (this.started) throw new MailChatError('busy')
    this.started = true
    const question = mailChatQuestion(questionValue)
    if (!['auto', 'inbox', 'archive', 'trash', 'all'].includes(selection.folder) || !['auto', 'recent', 'history'].includes(selection.depth)) throw new Error('邮件检索范围无效，请重新选择。')
    const stop = new Promise<never>((_, reject) => { this.rejectStop = reject })
    void stop.catch(() => {})
    const assertCurrent = () => {
      if (this.timedOut) throw new MailChatError('timeout')
      if (this.cancelled) throw new MailChatError('cancelled')
      let valid = false; try { valid = current() === true } catch {}
      if (!valid) throw new MailChatError('stale')
    }
    const alive = () => { try { assertCurrent(); return true } catch { return false } }
    const wait = async <T,>(work: () => Promise<T>): Promise<T> => {
      assertCurrent()
      const result = await Promise.race([work(), stop])
      assertCurrent(); return result
    }
    const timer = setTimeout(() => {
      this.timedOut = true
      try { this.controller.abort() } catch {}
      this.rejectStop(new MailChatError('timeout'))
    }, Math.max(1, Math.min(timeoutMs, 150_000)))
    const model = async (system: string, data: string): Promise<string> => {
      try { return await wait(() => port.request(system, data, { signal: this.controller.signal, current: alive })) }
      catch (error) { assertCurrent(); if (error instanceof MailChatError) throw error; throw new MailChatError('model') }
    }
    try {
      assertCurrent(); stage('正在理解问题…')
      const previousTurn = [...history].reverse().find(turn => turn.role === 'assistant')
      const previousRefs = previousTurn?.referencesStale ? [] : previousTurn?.references?.slice(0, MAIL_CHAT_LIMITS.candidates) || []
      const rawPlan = await model(MAIL_CHAT_PLAN_SYSTEM, JSON.stringify({ question, history: mailChatHistory(history), searchSelection: selection, availableReferences: previousRefs.map((ref, index) => ({ source: index + 1, subject: ref.item.subject.slice(0, 300), account: ref.item.accountLabel.slice(0, 160), location: ref.item.folderLabel?.slice(0, 160), from: ref.item.fromAddress.slice(0, 240), receivedAt: ref.item.receivedAt?.slice(0, 64) })) }))
      const parsed = parseMailChatPlan(rawPlan)
      // A model cannot broaden an explicit UI selection.
      const plan: MailChatPlan = resolveMailChatPlan(parsed, question, selection)
      if (plan.operation && (mailChatGlobalAction(plan.operation.kind) || plan.operation.target === 'previous')) {
        const action = mailChatPendingAction(plan.operation, previousRefs)
        assertCurrent()
        return { text: mailChatActionProposalText(action), references: action.references, notes: ['待确认操作仅绑定下方列出的邮件；尚未执行。'], action }
      }
      assertCurrent(); stage(`正在查找${MAIL_CHAT_FOLDER_LABELS[plan.folder]}${plan.depth === 'history' ? '的历史邮件' : '邮件'}…`)
      let found: Awaited<ReturnType<MailChatPort['lookup']>>
      try { found = await wait(() => port.lookup(plan, alive)) }
      catch (error) { assertCurrent(); if (error instanceof MailChatError) throw error; throw new MailChatError('lookup') }
      const sourceNotes = found.notes.filter(note => typeof note === 'string' && !!note.trim())
      // Failure/omission disclosures outrank cache and de-dup detail at the prompt budget.
      const important = (note: string) => /未能|不可用|失败|未完成|未猜测|不能据此断言|重复|未查询|未覆盖|未采用|未返回|预算|仍有更多|仍有.*历史|另有.*未查询|没有可查询/.test(note)
      const orderedNotes = [...sourceNotes.slice(0, 1), ...sourceNotes.slice(1).filter(important), ...sourceNotes.slice(1).filter(note => !important(note))]
      const notes = orderedNotes.slice(0, MAIL_CHAT_LIMITS.coverage - 4)
      if (history.length > 6) notes.push('仅参考当前对话最近 6 条消息；更早内容未随本次请求发送。')
      const refs = found.items.slice(0, MAIL_CHAT_LIMITS.candidates).map(item => mailChatReference(item))
      if (!refs.length) return { text: '在本次已检索范围内未找到匹配邮件。这不代表整个邮箱不存在。请查看下方覆盖说明：连接失败、未扫描的文件夹或分页预算都可能导致遗漏；可换用产品名（例如 TestFlight）或发件人重试，或进入「邮箱文件夹」核对。未执行任何邮件操作。', references: [], notes }
      if (plan.operation) {
        const action = mailChatPendingAction(plan.operation, refs)
        assertCurrent()
        return { text: mailChatActionProposalText(action), references: action.references, notes, action }
      }
      if (plan.intent !== 'search') {
        stage('正在阅读相关邮件…')
        let failures = 0
        for (let index = 0; index < Math.min(refs.length, MAIL_CHAT_LIMITS.bodies); index++) {
          try { refs[index] = mailChatReference(refs[index].item, await wait(() => port.read(refs[index].item, alive))) }
          catch (error) { assertCurrent(); if (error instanceof MailChatError) throw error; failures++ }
        }
        if (failures) notes.push(`${failures} 封正文未能读取；对应来源仅有摘要，不能据此确认正文细节。`)
      }
      notes.unshift(`本次选取 ${refs.length} 封相关邮件，读取 ${refs.filter(ref => ref.bodyAvailable).length} 封正文；每封正文最多 ${MAIL_CHAT_LIMITS.bodyChars.toLocaleString()} 字符。`)
      if (refs.some(ref => ref.truncated)) notes.push('部分长正文已截断，请打开来源核对完整内容。')
      assertCurrent(); stage('正在整理回答…')
      const text = await model(MAIL_CHAT_ANSWER_SYSTEM, mailChatAnswerData(question, history, refs, port.scope, notes, new Date().toISOString()))
      if (typeof text !== 'string' || !text.trim() || text.length > MAIL_CHAT_LIMITS.answer) throw new MailChatError('response')
      assertCurrent()
      return { text: text.trim(), references: refs, notes }
    } finally {
      clearTimeout(timer); this.rejectStop = () => {}
      try { this.controller.abort() } catch {}
    }
  }
}
