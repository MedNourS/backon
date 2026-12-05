export interface CacheControlOptions {
  /** Browser cache lifetime in seconds (`max-age=<n>`). Defaults to 0 when `sMaxAge` is set without `maxAge`. */
  maxAge?: number;
  /** Shared/CDN (e.g. Vercel Edge) cache lifetime in seconds (`s-maxage=<n>`). */
  sMaxAge?: number;
  /** Seconds a CDN may serve stale content while refreshing asynchronously (`stale-while-revalidate=<n>`). */
  staleWhileRevalidate?: number;
  /** Marks the response private to one user (`private`) — never set `sMaxAge` alongside this. */
  private?: boolean;
  /** Disables caching completely (`no-store`). */
  noStore?: boolean;
  /** Marks hashed/versioned responses as immutable (`immutable`). */
  immutable?: boolean;
}

/** Builds a standardized `Cache-Control` header value from structured options. */
export function buildCacheControlHeader(options: CacheControlOptions): string {
  if (options.noStore) return "no-store";

  const directives: string[] = [options.private ? "private" : "public"];
  const maxAge = options.maxAge ?? (options.sMaxAge !== undefined ? 0 : undefined);
  if (maxAge !== undefined) directives.push(`max-age=${Math.max(0, Math.floor(maxAge))}`);
  if (!options.private && options.sMaxAge !== undefined) {
    directives.push(`s-maxage=${Math.max(0, Math.floor(options.sMaxAge))}`);
  }
  if (options.staleWhileRevalidate !== undefined) {
    directives.push(`stale-while-revalidate=${Math.max(0, Math.floor(options.staleWhileRevalidate))}`);
  }
  if (options.immutable) directives.push("immutable");

  return directives.join(", ");
}
