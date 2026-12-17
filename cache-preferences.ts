export interface MailCachePreferences { enabled: boolean; maxMiB: number; bodyDays: number; backfill: boolean }
export const defaultMailCachePreferences: MailCachePreferences = { enabled: true, maxMiB: 256, bodyDays: 30, backfill: true }
const KEY = 'seek-mail.local-cache-preferences.v1'
export const cacheCapacityChoices = [64, 128, 256, 512, 1024]
export const cacheBodyDayChoices = [7, 30, 90, 365]
export function normalizeMailCachePreferences(value: unknown): MailCachePreferences {
  const input = value && typeof value === 'object' ? value as Partial<MailCachePreferences> : {}
  return { enabled: input.enabled !== false, maxMiB: cacheCapacityChoices.includes(input.maxMiB || 0) ? input.maxMiB! : 256, bodyDays: cacheBodyDayChoices.includes(input.bodyDays || 0) ? input.bodyDays! : 30, backfill: input.backfill !== false }
}
export function getMailCachePreferences(): MailCachePreferences {
  try { return normalizeMailCachePreferences(Storage.get(KEY)) } catch { return { ...defaultMailCachePreferences } }
}
export function saveMailCachePreferences(value: MailCachePreferences): MailCachePreferences {
  const normalized = normalizeMailCachePreferences(value)
  if (!Storage.set(KEY, normalized)) throw new Error('无法保存本地缓存设置。原设置未被替换。')
  return normalized
}
