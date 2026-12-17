/** Opt-in literal search smoke test, through Seek Mail project scope only. No AI/body/write calls. */
import { Script } from 'scripting'
import { getKey, getMailboxes } from './api'
import type { Mailbox } from './api'
import { listAggregateExternalAccounts } from './aggregate-inbox'
import { MailChatSource } from './mail-chat-source'
import { initializeMailCache } from './mail-cache-bridge'
import { MailChatError } from './mail-chat-runtime'
import { ExternalMailError } from './external-types'
export async function runTestFlightReadOnly() {
  if (Script.name !== 'Seek Mail') return { suite: 'mail-chat-testflight-live-readonly', completed: false, reason: 'requires_Seek_Mail_project_scope', liveModelCalls: 0, bodyReads: 0, mailMutations: 0, configWrites: 0 }
  let valid = true
  let stage = 'initializing', externalAccountCount = 0, seekMailboxCount = 0
  const started = Date.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => { valid = false; reject(new Error('readonly deadline')) }, 140_000) })
  try {
    const work = async () => {
      stage = 'cache-initialize'
      await initializeMailCache()
      stage = 'account-discovery'
      const accounts = listAggregateExternalAccounts()
      externalAccountCount = accounts.length
      let boxes: Mailbox[] = [], seekUnavailable = false
      stage = 'seek-account-list'
      try { if (getKey()) boxes = await getMailboxes() } catch { seekUnavailable = true }
      seekMailboxCount = boxes.length
      if (!valid) throw new Error('readonly deadline')
      const source = new MailChatSource({ items: [], boxes, accounts, sourceFilter: 'all' })
      stage = 'literal-search'
      const result = await source.lookup({ query: 'TestFlight', filter: 'all', intent: 'search', folder: 'all', depth: 'history' }, () => valid)
      const providers = [...new Set(result.items.map(item => item.provider || item.sourceKind))]
      // Whitelist: no subjects, sender/recipient addresses, opaque IDs, credentials or bodies.
      return { suite: 'mail-chat-testflight-live-readonly', completed: true, queriedAccounts: boxes.length + accounts.length, selectedMatches: result.items.length, matchingProviders: providers, notes: [...(seekUnavailable ? ['Seek 账户列表未能读取，对应账户未验证；其余健康外部邮箱仍继续搜索。'] : []), ...result.notes], liveModelCalls: 0, bodyReads: 0, mailMutations: 0, configWrites: 0, containsPrivateHeaders: false, resultIsCapped: true }
    }
    return await Promise.race([work(), deadline])
  } catch (error) {
    return { suite: 'mail-chat-testflight-live-readonly', completed: false, stage, externalAccountCount, seekMailboxCount, elapsedMs: Date.now() - started, errorCode: error instanceof MailChatError || error instanceof ExternalMailError ? error.code : 'unclassified', reason: '只读连接或检索未完成；未披露底层账户错误，请回邮箱核对连接。', liveModelCalls: 0, bodyReads: 0, mailMutations: 0, configWrites: 0 }
  } finally { valid = false; if (timer) clearTimeout(timer) }
}
