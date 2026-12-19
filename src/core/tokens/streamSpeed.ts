/** Per run, sampled on existing IPC flushes. Treat a packet as text, never as one token.
 * The first packet has no measured interval, so it only starts the clock. */
export class StreamSpeed {
  private start?: number
  private last?: number
  private pending = ''
  private samples: Array<{ tokens: number; ms: number }> = []

  constructor(private readonly count: (text: string) => number) {}

  reset() {
    this.start = this.last = undefined
    this.pending = ''
    this.samples.length = 0
  }

  update(text: string, now: number): number | undefined {
    if (!text) return
    if (this.start === undefined || this.last === undefined || now < this.last
      || now - this.last > 2000 || this.pending.length + text.length > 8192) {
      this.reset()
      this.start = this.last = now
      return
    }
    this.last = now
    this.pending += text
    const elapsed = now - this.start
    if (elapsed < 250) return
    this.samples.push({ tokens: this.count(this.pending), ms: elapsed })
    this.start = now
    this.pending = ''
    let tokens = 0
    let ms = 0
    for (let i = this.samples.length - 1; i >= 0; i--) {
      tokens += this.samples[i].tokens
      ms += this.samples[i].ms
      if (ms >= 2400) {
        this.samples.splice(0, i)
        break
      }
    }
    return Math.round(tokens * 10_000 / ms) / 10
  }
}
