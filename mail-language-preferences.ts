import { LANGUAGES } from './mail-language-core'
export type MailLanguagePreferences = { source: string; target: string }
const KEY = ['seek-mail', 'language', 'preferences', 'v1'].join('.')
export const DEFAULT_LANGUAGE_PREFERENCES: MailLanguagePreferences = { source: 'auto', target: 'zh-Hans' }
export function normalizeMailLanguagePreferences(value: unknown): MailLanguagePreferences {
  const item = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  const supported = (v: unknown): v is string => typeof v === 'string' && LANGUAGES.some(language => language.id === v)
  return { source: item.source === 'auto' || supported(item.source) ? item.source : 'auto', target: supported(item.target) ? item.target : 'zh-Hans' }
}
export function getMailLanguagePreferences(): MailLanguagePreferences {
  try { return normalizeMailLanguagePreferences(Storage.get<unknown>(KEY)) } catch { return { ...DEFAULT_LANGUAGE_PREFERENCES } }
}
export function saveMailLanguagePreferences(value: MailLanguagePreferences): void {
  if (!Storage.set(KEY, normalizeMailLanguagePreferences(value))) throw new Error('语言偏好未能保存，请重试。')
}
