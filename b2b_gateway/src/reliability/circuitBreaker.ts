// Circuit breaker and timeout for outbound vendor calls (LLM today; AA, KYC and land-record
// vendors when they are integrated). After `failureThreshold` consecutive failures the circuit
// opens and calls fail fast with CircuitOpenError for `coolDownMs`; then one trial call is let
// through (half-open): success closes the circuit, failure opens it again. Callers fall back to
// deterministic behaviour instead of waiting on a failing vendor.
//
// State is per process. With several gateway instances each trips independently, which is the
// intended behaviour (a bad network path on one instance should not stop the others).

export class CircuitOpenError extends Error {
  constructor(readonly vendor: string) { super(`Circuit open for ${vendor}`); this.name = 'CircuitOpenError' }
}
export class TimeoutError extends Error {
  constructor(readonly ms: number) { super(`Timed out after ${ms} ms`); this.name = 'TimeoutError' }
}

export async function withTimeout<T>(op: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const controller = new AbortController()
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      op(controller.signal),
      new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new TimeoutError(ms)) }, ms) }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export type CircuitState = 'closed' | 'open' | 'half_open'

export class CircuitBreaker {
  private failures = 0
  private openedAt = 0
  private trialInFlight = false
  private stateValue: CircuitState = 'closed'

  constructor(
    readonly vendor: string,
    private readonly opts: { failureThreshold: number; coolDownMs: number; now?: () => number } = { failureThreshold: 5, coolDownMs: 30_000 },
  ) {}

  private now(): number { return this.opts.now ? this.opts.now() : Date.now() }

  get state(): CircuitState {
    if (this.stateValue === 'open' && this.now() - this.openedAt >= this.opts.coolDownMs) this.stateValue = 'half_open'
    return this.stateValue
  }

  async run<T>(op: () => Promise<T>): Promise<T> {
    const state = this.state
    if (state === 'open' || (state === 'half_open' && this.trialInFlight)) throw new CircuitOpenError(this.vendor)
    if (state === 'half_open') this.trialInFlight = true
    try {
      const result = await op()
      this.failures = 0
      this.stateValue = 'closed'
      return result
    } catch (err) {
      this.failures++
      if (state === 'half_open' || this.failures >= this.opts.failureThreshold) {
        this.stateValue = 'open'
        this.openedAt = this.now()
      }
      throw err
    } finally {
      if (state === 'half_open') this.trialInFlight = false
    }
  }
}

const breakers = new Map<string, CircuitBreaker>()
/** The shared breaker for a vendor. */
export function breakerFor(vendor: string): CircuitBreaker {
  let b = breakers.get(vendor)
  if (!b) { b = new CircuitBreaker(vendor); breakers.set(vendor, b) }
  return b
}
/** Tests only. */
export function resetBreakers(): void { breakers.clear() }
