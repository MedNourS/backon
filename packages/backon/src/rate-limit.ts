import type { Context, Next } from "hono";
import type { Env } from "./types";
import { AppError } from "./error";
import { logger } from "./logger";
import { extractForwardedIp, RateLimiter } from "./rate-limit-core";

export interface RateLimitOptions {
  /** Window size in ms. Defaults to 60_000 (1 minute). */
  windowMs?: number;
  /** Max requests allowed per key within the window. Defaults to 60. */
  max?: number;
  /**
   * Trust `X-Forwarded-For` / `X-Real-IP` when deriving the default key. Off
   * by default because a client can send those headers itself. Turn it on
   * behind a proxy that overwrites them (Vercel does), and leave it off when
   * clients connect directly. Behind a proxy with this off, every request
   * arrives from the proxy's address and shares one bucket.
   */
  trustProxy?: boolean;
  /** How to derive the bucket key from a request. Defaults to the caller's IP (see `trustProxy`). */
  keyGenerator?: (c: Context<Env>) => string | Promise<string>;
}

const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_MAX = 60;

/**
 * In-memory token-bucket rate limiter. Throws AppError(429, "rate_limited")
 * once a key exceeds `max` requests in the current window, with a
 * Retry-After header set to when the window resets.
 *
 * NOTE: per-process state — resets on restart, and doesn't share counts
 * across multiple instances or serverless invocations. Fine for a single
 * long-running server; for anything horizontally scaled, swap in a
 * Redis-backed limiter instead.
 *
 * Apply per-route or per-group, not necessarily globally — a login route
 * usually wants a tighter limit than the rest of the API:
 *
 *   auth.use("/login", rateLimit({ windowMs: 60_000, max: 5 }));
 */
export function rateLimit(options: RateLimitOptions = {}) {
  const limiter = new RateLimiter(options.windowMs ?? DEFAULT_WINDOW_MS, options.max ?? DEFAULT_MAX);
  const trustProxy = options.trustProxy ?? false;
  let warnedSharedBucket = false;
  const warnSharedBucketOnce = () => {
    if (warnedSharedBucket) return;
    warnedSharedBucket = true;
    // Nothing identifies the client here: a runtime that doesn't expose the
    // connection (Vercel's serverless handler, for one) and no trusted
    // header. One shared key beats crashing, but a single client can then
    // use up everyone's allowance, so say so, once per limiter.
    logger.warn(
      "rateLimit() could not tell clients apart, so every request shares one bucket. Behind a proxy that sets X-Forwarded-For (Vercel does), pass { trustProxy: true }, or provide a keyGenerator."
    );
  };
  const keyGenerator = options.keyGenerator ?? ((c) => defaultKey(c, trustProxy, warnSharedBucketOnce));

  return async function rateLimitMiddleware(c: Context<Env>, next: Next) {
    const key = await keyGenerator(c);
    const result = limiter.check(key);
    if (!result.allowed) {
      c.header("Retry-After", String(Math.ceil(result.retryAfterMs / 1000)));
      throw new AppError(429, "rate_limited", "Too many requests", {
        retryAfterMs: result.retryAfterMs,
      });
    }
    await next();
  };
}

/**
 * The address of whoever opened the connection, when the runtime exposes it.
 * Bun passes its server as the second argument to fetch(), which Hono stores
 * as `c.env` (older Hono versions nest it under `c.env.server`);
 * @hono/node-server puts the Node request under `c.env.incoming`. Read
 * directly instead of through hono/bun's getConnInfo(), which throws on
 * import under Node.
 */
function connectionAddress(c: Context<Env>): string | undefined {
  const env = c.env as unknown as
    | {
        server?: { requestIP?: (req: Request) => { address?: string } | null };
        requestIP?: (req: Request) => { address?: string } | null;
        incoming?: { socket?: { remoteAddress?: string } };
      }
    | undefined;
  const server = env?.server ?? env;
  const fromBun = server?.requestIP?.(c.req.raw)?.address;
  if (fromBun) return fromBun;
  return env?.incoming?.socket?.remoteAddress || undefined;
}

function defaultKey(c: Context<Env>, trustProxy: boolean, warnSharedBucketOnce: () => void): string {
  if (trustProxy) {
    const forwarded = extractForwardedIp(c.req.header("x-forwarded-for"), c.req.header("x-real-ip"));
    if (forwarded) return forwarded;
  }

  const address = connectionAddress(c);
  if (address) return address;

  warnSharedBucketOnce();
  return "unknown";
}
