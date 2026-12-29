// UTF-16 units, matching DSH delta lengths. Sample independently of provider chunk boundaries.
const minPeriod = 1024;
const maxPeriod = 8192;
const copies = 3;
const windowSize = maxPeriod * copies;
const checkInterval = 256;

/** One transient window per reasoning block. Only the stop decision leaves the child scope. */
export class ReasoningLoop {
  private readonly window = new Uint16Array(windowSize);
  private readonly borders = new Uint16Array(windowSize);
  private count = 0;

  push(text: string): boolean {
    for (let i = 0; i < text.length; i++) {
      this.window[this.count % windowSize] = text.charCodeAt(i);
      this.count++;
      if (this.count % checkInterval === 0 && this.repeating()) return true;
    }
    return false;
  }

  /** Check an unaligned tail once before discarding the block. */
  finish(): boolean {
    const loop = this.count % checkInterval !== 0 && this.repeating();
    this.count = 0;
    this.window.fill(0);
    return loop;
  }

  private recent(offset: number): number {
    return this.window[(this.count - 1 - offset) % windowSize];
  }

  private repeating(): boolean {
    const size = Math.min(this.count, windowSize);
    if (size < copies * minPeriod) return false;
    // Compute the KMP prefix function backwards so every prefix is a suffix of the stream.
    // Its shortest period must divide a full copy, including when the copy itself repeats.
    let matched = 0;
    for (let i = 1; i < size; i++) {
      const unit = this.recent(i);
      while (matched && unit !== this.recent(matched)) matched = this.borders[matched - 1];
      if (unit === this.recent(matched)) matched++;
      this.borders[i] = matched;
      const length = i + 1;
      if (length < copies * minPeriod || length % copies !== 0) continue;
      const period = length - matched;
      if ((length / copies) % period === 0) return true;
    }
    return false;
  }
}
