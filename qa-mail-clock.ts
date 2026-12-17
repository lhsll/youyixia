// Deterministic test-only clock. It never changes global Date or timer functions.
export class FakeMailClock {
  private time = 0
  private nextId = 0
  private timers = new Map<number, { at: number; callback: () => void }>()
  now() { return this.time }
  setTimeout(callback: () => void, delay: number): ReturnType<typeof setTimeout> {
    const id = ++this.nextId
    this.timers.set(id, { at: this.time + Math.max(0, delay), callback })
    return id as unknown as ReturnType<typeof setTimeout>
  }
  clearTimeout(timer: ReturnType<typeof setTimeout>) { this.timers.delete(timer as unknown as number) }
  get pendingCount() { return this.timers.size }
  async flush() { for (let i = 0; i < 400; i++) await Promise.resolve() }
  /** Advance virtual time, firing due timers in order and leaving later ones armed. */
  async advance(ms: number) {
    const target = this.time + Math.max(0, ms)
    await this.flush()
    for (let steps = 0; steps < 10_000; steps++) {
      let next: { id: number; at: number; callback: () => void } | undefined
      for (const [id, timer] of this.timers) if (timer.at <= target && (!next || timer.at < next.at || (timer.at === next.at && id < next.id))) next = { id, ...timer }
      if (!next) { this.time = Math.max(this.time, target); return }
      this.time = next.at; this.timers.delete(next.id); next.callback(); await this.flush()
    }
    throw new Error('fixture timer loop')
  }
  async runUntil(done: () => boolean, limit = 150_000) {
    await this.flush()
    for (let steps = 0; !done(); steps++) {
      if (steps >= 10_000) throw new Error('fixture timer loop')
      let next: { id: number; at: number; callback: () => void } | undefined
      for (const [id, timer] of this.timers) if (!next || timer.at < next.at || (timer.at === next.at && id < next.id)) next = { id, ...timer }
      if (!next || next.at > limit) throw new Error('fixture did not settle inside virtual deadline')
      this.time = next.at; this.timers.delete(next.id); next.callback(); await this.flush()
    }
  }
}
