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
    const origWriteHead = res.writeHead.bind(res) as (...args: unknown[]) => Response;
    (res as unknown as { writeHead: (...args: unknown[]) => Response }).writeHead = (...args: unknown[]) => {
      if (res.statusCode < 400 && !res.getHeader("Cache-Control")) {
        res.setHeader("Cache-Control", headerValue);
      }
      return origWriteHead(...args);
    };
    next();
  };
}
