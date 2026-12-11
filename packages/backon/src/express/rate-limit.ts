import type { Request, Response, NextFunction } from "express";
import { AppError } from "../error";
import { extractForwardedIp, RateLimiter } from "../rate-limit-core";

export interface RateLimitOptions {
  /** Window size in ms. Defaults to 60_000 (1 minute). */
  windowMs?: number;
  /** Max requests allowed per key within the window. Defaults to 60. */
  max?: number;
  /**
   * Trust `X-Forwarded-For` / `X-Real-IP` headers when deriving the default key.
   * Off by default because untrusted clients can spoof those headers; enable
   * only when running behind a reverse proxy that sets/overwrites them.
   */
  trustProxy?: boolean;
  /** How to derive the bucket key from a request. Defaults to the caller's IP. */
  keyGenerator?: (req: Request) => string | Promise<string>;
}

const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_MAX = 60;

/**
 * Express equivalent of the Hono rateLimit(): same in-memory token-bucket
 * limiter, same per-process caveat (see rate-limit-core.ts), calls
 * next(AppError(429, "rate_limited")) once a key exceeds `max` requests in
 * the current window, with a Retry-After header set to when it resets.
 */
export function rateLimit(options: RateLimitOptions = {}) {
  const limiter = new RateLimiter(options.windowMs ?? DEFAULT_WINDOW_MS, options.max ?? DEFAULT_MAX);
  const trustProxy = options.trustProxy ?? false;
  const keyGenerator = options.keyGenerator ?? ((req) => defaultKey(req, trustProxy));

  return function rateLimitMiddleware(req: Request, res: Response, next: NextFunction): void {
    void Promise.resolve()
      .then(() => keyGenerator(req))
      .then((key) => {
        const result = limiter.check(key);
        if (!result.allowed) {
          res.setHeader("Retry-After", String(Math.ceil(result.retryAfterMs / 1000)));
          next(new AppError(429, "rate_limited", "Too many requests", { retryAfterMs: result.retryAfterMs }));
          return;
        }
        next();
      })
      .catch(next);
  };
}

function defaultKey(req: Request, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = extractForwardedIp(req.header("x-forwarded-for"), req.header("x-real-ip"));
    if (forwarded) return forwarded;
  }
  return req.ip || "unknown";
}
