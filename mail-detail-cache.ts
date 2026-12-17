// Memory only: no filesystem, Storage, Keychain, network or logging.
export class MemoryDetailCache<T> {
  private scope: string | undefined
  private generation = 0
  private entries = new Map<string, { value: T; until: number; size: number }>()
  private pending = new Map<string, Promise<T>>()
  constructor(private readonly options: { ttlMs: number; maxEntries: number; maxBytes: number; sizeOf: (value: T) => number; clone: (value: T) => T; now?: () => number }) {}
  clear(): void { this.generation++; this.scope = undefined; this.entries.clear(); this.pending.clear() }
  private rotate(scope: string): void { if (scope !== this.scope) { this.clear(); this.scope = scope } }
  invalidate(key: string): void { this.entries.delete(key); this.pending.delete(key) }
  async read(scope: string, key: string, loader: () => Promise<T>, force = false): Promise<T> {
    this.rotate(scope)
    const now = this.options.now || Date.now
    for (const [id, item] of this.entries) if (item.until <= now()) this.entries.delete(id)
    if (force) this.invalidate(key)
    const hit = this.entries.get(key)
    if (hit) { this.entries.delete(key); this.entries.set(key, hit); return this.options.clone(hit.value) }
    let task = this.pending.get(key)
    if (!task) {
      const generation = this.generation
      // Deferral makes the in-flight identity available even for synchronous loaders.
      const work: Promise<T> = Promise.resolve().then(loader).then(value => {
        if (generation !== this.generation || scope !== this.scope || this.pending.get(key) !== work) throw new Error('邮件读取上下文已变更，请重新打开邮件。')
        const size = this.options.sizeOf(value)
        if (Number.isFinite(size) && size >= 0 && size <= this.options.maxBytes) {
          this.entries.set(key, { value: this.options.clone(value), size, until: now() + this.options.ttlMs })
          let bytes = Array.from(this.entries.values()).reduce((sum, item) => sum + item.size, 0)
          while (this.entries.size > this.options.maxEntries || bytes > this.options.maxBytes) {
            const oldest = this.entries.keys().next().value
            if (oldest === undefined) break
            bytes -= this.entries.get(oldest)!.size; this.entries.delete(oldest)
          }
        }
        return value
      }).finally(() => { if (this.pending.get(key) === work) this.pending.delete(key) })
      task = work; this.pending.set(key, work)
    }
    return this.options.clone(await task)
  }
}
