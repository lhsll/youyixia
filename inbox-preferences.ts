export type InboxAppearance = 'system' | 'light' | 'dark'
export type InboxListStyle = 'simple' | 'avatars'
export interface InboxPreferences {
  appearance: InboxAppearance
  listStyle: InboxListStyle
  emphasizeStars: boolean
}
const KEY = 'seek-mail.spark-inbox-preferences'
export const defaultInboxPreferences: InboxPreferences = {
  appearance: 'system',
  listStyle: 'simple',
  emphasizeStars: false,
}

export function normalizeInboxPreferences(value: unknown): InboxPreferences {
  const raw = value && typeof value === 'object' ? value as Partial<InboxPreferences> : {}
  return {
    appearance: raw.appearance === 'light' || raw.appearance === 'dark' ? raw.appearance : 'system',
    listStyle: raw.listStyle === 'avatars' ? 'avatars' : 'simple',
    emphasizeStars: raw.emphasizeStars === true,
  }
}

export interface InboxPreferenceStore {
  read: () => unknown
  write: (value: InboxPreferences) => boolean
}
const nativeStore: InboxPreferenceStore = {
  read: () => Storage.get<InboxPreferences>(KEY),
  write: value => Storage.set(KEY, value),
}

export function getInboxPreferences(store: InboxPreferenceStore = nativeStore): InboxPreferences {
  try { return normalizeInboxPreferences(store.read()) }
  catch { return { ...defaultInboxPreferences } }
}

export function saveInboxPreferences(value: InboxPreferences, store: InboxPreferenceStore = nativeStore): void {
  const normalized = normalizeInboxPreferences(value)
  if (!store.write(normalized)) throw new Error('无法保存收件箱偏好，请稍后重试。')
}
