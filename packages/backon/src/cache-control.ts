import type { Context, Next } from "hono";
import { buildCacheControlHeader, type CacheControlOptions } from "./cache-control-core";

export type { CacheControlOptions };

/**
 * Sets `Cache-Control` headers on public or private routes (e.g. Vercel Edge
 * `s-maxage` + `stale-while-revalidate`) unless the handler already set one.
 */
export function cacheControl(options: CacheControlOptions) {
  const headerValue = buildCacheControlHeader(options);
  return async function cacheControlMiddleware(c: Context, next: Next) {
    await next();
    if (c.res.status < 400 && !c.res.headers.has("cache-control")) {
      c.header("Cache-Control", headerValue);
    }
  };
}
