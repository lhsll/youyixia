export interface ReadingPreferences { rich: boolean; remoteImages: boolean }
const READING_KEY = 'seek-mail.reading-preferences'

/** Legacy implicit opt-in is not consent under the new image privacy policy. */
export function normalizeReadingPreferences(value: unknown): ReadingPreferences {
  const item = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  return { rich: item.rich !== false, remoteImages: item.imagePrivacyVersion === 2 && item.remoteImages === true }
}
export function getReadingPreferences(): ReadingPreferences {
  try { return normalizeReadingPreferences(Storage.get<unknown>(READING_KEY)) }
  catch { return { rich: true, remoteImages: false } }
}

export function saveReadingPreferences(value: ReadingPreferences): void {
  const ok = Storage.set(READING_KEY, { rich: Boolean(value.rich), remoteImages: Boolean(value.remoteImages), imagePrivacyVersion: 2 })
  if (!ok) throw new Error('无法保存阅读偏好，请稍后重试。')
}

export function safeFilename(value: string): string {
  const cleaned = (typeof value === 'string' ? value : '').replace(/["\/\\\u0000-\u001f\u007f:\u202a-\u202e\u2066-\u2069]/g, '_').replace(/^\.+/, '').trim()
  return cleaned.slice(0, 180) || 'attachment'
}

export function byteLabel(value?: number): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—'
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`
}
