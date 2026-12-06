/**
 * Plain in-memory token-bucket limiter, shared by the Hono and Express
 * rate-limit middleware — the bucket bookkeeping is identical, only how
 * each framework reads a request and reports 429 differs.
 *
 * NOTE: this is per-process state. It resets on restart and does not share
 * counts across multiple instances (a multi-dyno deploy, serverless
 * functions, etc). Fine for a single long-running server; for anything
 * horizontally scaled, back this with Redis instead — this class exists to
 * make that swap easy (same `check()` contract), not to rule it out.
 */

interface Bucket {
  count: number;
  resetAt: number;
}

export interface RateLimitCheckResult {
  allowed: boolean;
  /** Milliseconds until this key's window resets. Only meaningful when allowed is false. */
  retryAfterMs: number;
}

const DEFAULT_MAX_KEYS = 10_000;

/** Extracts the leftmost non-empty client IP from proxy headers, ignoring blank values. */
export function extractForwardedIp(
  forwardedFor: string | undefined,
  realIp: string | undefined
): string | undefined {
  const firstForwarded = forwardedFor
    ?.split(",")
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  if (firstForwarded) return firstForwarded;
  const trimmedRealIp = realIp?.trim();
  return trimmedRealIp || undefined;
}

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private checksSinceSweep = 0;

  constructor(
    private readonly windowMs: number,
    private readonly max: number,
    private readonly maxKeys: number = DEFAULT_MAX_KEYS
  ) {}

  check(key: string, now: number = Date.now()): RateLimitCheckResult {
    this.maybeSweep(now);

    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      if (!bucket && this.buckets.size >= this.maxKeys) {
        this.sweepExpired(now);
        // If still at capacity after sweeping expired entries, evict the oldest key to keep memory bounded.
        if (this.buckets.size >= this.maxKeys) {
          const oldestKey = this.buckets.keys().next().value;
          if (oldestKey !== undefined) this.buckets.delete(oldestKey);
        }
      }
      bucket = { count: 0, resetAt: now + this.windowMs };
      this.buckets.set(key, bucket);
    }

    bucket.count += 1;

    if (bucket.count > this.max) {
      return { allowed: false, retryAfterMs: bucket.resetAt - now };
    }
    return { allowed: true, retryAfterMs: 0 };
  }

  /** Opportunistic cleanup so long-lived processes don't accumulate one bucket per distinct key forever. */
  private maybeSweep(now: number): void {
    this.checksSinceSweep += 1;
    if (this.checksSinceSweep < 1000) return;
    this.checksSinceSweep = 0;
    this.sweepExpired(now);
  }

  private sweepExpired(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
  }
}
