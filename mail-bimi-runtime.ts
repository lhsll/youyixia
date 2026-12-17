import { AppEvents, fetch } from 'scripting'
import { BimiResolver } from './mail-bimi-service'
const KEY = ['seek', 'mail', 'bimi', 'enabled', 'v1'].join('.')
export const BIMI_PRIVACY = '自动查询发件人域名的 default BIMI DNS 记录，并下载记录指定的 HTTPS Logo。Cloudflare DNS 与图片站点可能获知域名、网络地址和查询时间；不发送完整邮箱地址、正文、附件或邮箱凭据。Logo 仅用于辨认域名，不代表这封邮件已通过身份认证。'
export type BimiSnapshot = { enabled: boolean; foreground: boolean; revision: number }
let enabled = false, foreground = true, revision = 0
const listeners = new Set<(value: BimiSnapshot) => void>()
let network: { at: number; value: Promise<boolean> } | undefined
export function normalizeBimiEnabled(value: unknown): boolean { return value === null || value === undefined || value === true }
export function getBimiEnabled(): boolean {
  try { return normalizeBimiEnabled(Storage.get<unknown>(KEY)) } catch { return false }
}
function snapshot(): BimiSnapshot { return { enabled,foreground,revision } }
function emit() { revision++; for (const listener of listeners) listener(snapshot()) }
export async function bimiNetworkAllowed(): Promise<boolean> {
  if (!enabled || !foreground) return false
  if (!network || Date.now() - network.at > 1000) {
    network = { at:Date.now(), value:Device.getNetworkState().then(state => state.status === 'satisfied' && !state.isConstrained && !state.isExpensive && !state.interfaces.includes('cellular')).catch(() => false) }
  }
  return await network.value && enabled && foreground
}
export const bimiResolver = new BimiResolver({ now: () => Date.now(), fetch: async (url,init) => {
  // Recheck at every stage, not only when a row first appears.
  if (!await bimiNetworkAllowed() || init?.signal?.aborted) throw new Error('BIMI_PAUSED')
  return fetch(url,init)
} })
function phaseChanged(phase: 'active' | 'inactive' | 'background') {
  foreground = phase === 'active'; network = undefined
  if (!foreground) bimiResolver.cancelPending()
  emit()
}
export function observeBimi(listener: (value: BimiSnapshot) => void): () => void {
  if (!listeners.size) { enabled = getBimiEnabled(); foreground = true; AppEvents.scenePhase.addListener(phaseChanged) }
  listeners.add(listener); listener(snapshot())
  return () => {
    listeners.delete(listener)
    if (!listeners.size) { AppEvents.scenePhase.removeListener(phaseChanged); bimiResolver.cancelPending() }
  }
}
export function saveBimiEnabled(value: boolean) {
  if (!Storage.set(KEY,!!value)) throw new Error('无法保存 BIMI 设置，请稍后重试。')
  enabled = !!value; network = undefined
  if (!enabled) bimiResolver.clear()
  emit()
}
export function clearBimiCache() { bimiResolver.clear(); emit() }
