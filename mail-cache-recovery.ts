/** Only call from an explicitly confirmed local-cache clear action. No account credentials. */
export interface UnopenedCacheResetIO {
  removeFiles(): Promise<void>
  filesAbsent(): boolean
  removeKey(): boolean
  keyAbsent(): boolean
}
export async function resetUnopenedMailCache(io: UnopenedCacheResetIO): Promise<void> {
  // Do not destroy the only decryption key while files may still remain.
  await io.removeFiles()
  if (!io.filesAbsent()) throw new Error('本地缓存文件仍存在，未删除缓存密钥。')
  if (!io.removeKey() || !io.keyAbsent()) throw new Error('缓存文件已移除，但本机缓存密钥清理未能确认。请解锁设备后重试。')
}
