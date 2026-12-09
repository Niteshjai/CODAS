import { createHash } from 'node:crypto'

// Seeded PRNG (sfc32) so synthetic data is identical for the same seed on every machine and run.
// Not for anything security-related.
export class Rng {
  private a: number
  private b: number
  private c: number
  private d: number

  constructor(seed: string) {
    const h = createHash('sha256').update(seed).digest()
    this.a = h.readUInt32LE(0); this.b = h.readUInt32LE(4); this.c = h.readUInt32LE(8); this.d = h.readUInt32LE(12)
    for (let i = 0; i < 12; i++) this.next()
  }

  /** Uniform in [0, 1). */
  next(): number {
    this.a >>>= 0; this.b >>>= 0; this.c >>>= 0; this.d >>>= 0
    const t = (this.a + this.b | 0) + this.d | 0
    this.d = this.d + 1 | 0
    this.a = this.b ^ this.b >>> 9
    this.b = this.c + (this.c << 3) | 0
    this.c = (this.c << 21 | this.c >>> 11)
    this.c = this.c + t | 0
    return (t >>> 0) / 4294967296
  }

  /** Integer in [min, max]. */
  int(min: number, max: number): number { return min + Math.floor(this.next() * (max - min + 1)) }
  chance(p: number): boolean { return this.next() < p }
  pick<T>(items: readonly T[]): T { return items[Math.floor(this.next() * items.length)] }
  /** base ± pct, rounded to `round` rupees. */
  around(base: number, pct: number, round = 1): number {
    const v = base * (1 + (this.next() * 2 - 1) * pct)
    return Math.max(round, Math.round(v / round) * round)
  }
  /** n pseudo-random bytes (test corpora). */
  bytes(n: number): Buffer { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b[i] = Math.floor(this.next() * 256); return b }
  digits(n: number): string { return Array.from({ length: n }, (_, i) => (i === 0 ? this.int(1, 9) : this.int(0, 9))).join('') }
}
