import type { Request, Response, NextFunction } from "express";
import { buildCacheControlHeader, type CacheControlOptions } from "../cache-control-core";

export type { CacheControlOptions };

/**
 * Express equivalent of `cacheControl()` — sets `Cache-Control` on the
 * response unless the handler sets its own header later.
 */
export function cacheControl(options: CacheControlOptions) {
  const headerValue = buildCacheControlHeader(options);
  return function cacheControlMiddleware(_req: Request, res: Response, next: NextFunction): void {
    if (!res.getHeader("Cache-Control")) {
      res.setHeader("Cache-Control", headerValue);
    }
    next();
  };
}
