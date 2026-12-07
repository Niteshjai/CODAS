// Consecutive-failure circuit breaker, used by the edge router (per upstream) and the service client (per target).

export type CircuitState = 'closed' | 'open' | 'half_open'

export class CircuitBreaker {
  private failures = 0
  private openedAt = 0
  private probing = false
  state: CircuitState = 'closed'

  constructor(private readonly threshold: number, private readonly cooldownMs: number, private readonly onTransition?: (to: CircuitState) => void) {}

  /** May a request go to the upstream now? Otherwise fail fast; retryAfterSec says when to retry. */
  allow(now = Date.now()): { ok: true } | { ok: false; retryAfterSec: number } {
    if (this.state === 'closed') return { ok: true }
    if (this.state === 'open') {
      const left = this.cooldownMs - (now - this.openedAt)
      if (left > 0) return { ok: false, retryAfterSec: Math.max(1, Math.ceil(left / 1000)) }
      this.set('half_open')
      this.probing = true
      return { ok: true } // the single probe
    }
    // half_open: one probe is already in flight
    if (this.probing) return { ok: false, retryAfterSec: 1 }
    this.probing = true
    return { ok: true }
  }

  success() {
    this.failures = 0
    this.probing = false
    if (this.state !== 'closed') this.set('closed')
  }

  failure(now = Date.now()) {
    this.probing = false
    if (this.state === 'half_open') return this.trip(now)
    if (this.state === 'closed' && ++this.failures >= this.threshold) this.trip(now)
  }

  /** A probe that ended without a verdict (e.g. client aborted) must not wedge half-open. */
  release() { this.probing = false }

  private trip(now: number) {
    this.openedAt = now
    this.failures = 0
    this.set('open')
  }

  private set(to: CircuitState) {
    if (this.state === to) return
    this.state = to
    this.onTransition?.(to)
  }
}
