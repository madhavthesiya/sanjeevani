/**
 * An error that says how long to wait before asking again: GitHub's rate limits, for one.
 * Shared so code that only sees an error (the security scan, the sync) can tell "wait" from
 * "broken" without importing the client that raised it.
 */
export interface RateLimited {
  readonly retryAfterMs: number
}

export function isRateLimited(error: unknown): error is Error & RateLimited {
  if (!(error instanceof Error)) return false
  const retryAfterMs = (error as Partial<RateLimited>).retryAfterMs
  return typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs)
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
