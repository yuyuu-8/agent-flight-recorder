/**
 * Maps wall-clock time to "active time": idle stretches longer than `cap` are
 * squeezed to `cap`, so a session that spans days of waiting stays readable.
 */
export class TimeScale {
  /** Sorted activity timestamps and the active-time position of each. */
  private readonly ts: number[];
  private readonly v: number[];
  /** Idle stretches that were squeezed, by position, with their real length. */
  readonly breaks: { v: number; ms: number }[] = [];
  readonly total: number;

  constructor(
    timestamps: number[],
    private readonly cap = 60_000,
    breakOver = 5 * 60_000,
  ) {
    this.ts = [...new Set(timestamps)].sort((a, b) => a - b);
    this.v = new Array<number>(this.ts.length);
    let position = 0;
    this.ts.forEach((t, i) => {
      if (i > 0) {
        const gap = t - this.ts[i - 1]!;
        if (gap > breakOver) this.breaks.push({ v: position + cap / 2, ms: gap });
        position += Math.min(gap, cap);
      }
      this.v[i] = position;
    });
    this.total = position;
  }

  /** Index of the last element of `arr` that is <= x, or 0. */
  private floor(arr: number[], x: number): number {
    let lo = 0;
    let hi = arr.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (arr[mid]! <= x) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  toV(ts: number): number {
    if (this.ts.length === 0) return 0;
    const i = this.floor(this.ts, ts);
    return this.v[i]! + Math.max(0, Math.min(ts - this.ts[i]!, this.cap));
  }

  toTs(v: number): number {
    if (this.ts.length === 0) return 0;
    const i = this.floor(this.v, v);
    return this.ts[i]! + Math.max(0, v - this.v[i]!);
  }
}
