import type { Request, Response, NextFunction } from "express";
import { AppError } from "../error";
import { extractAuthToken, verifyJwt, type VerifyJwtOptions } from "../auth-core";

/**
 * Express equivalent of the Hono requireAuth: verifies a bearer (or optional
 * cookie) JWT and stashes the decoded payload on `res.locals.auth`.
 */
export function requireAuth(options: VerifyJwtOptions) {
  return async function requireAuthMiddleware(req: Request, res: Response, next: NextFunction) {
    const token = await extractAuthToken(req.header("authorization"), req.header("cookie"), options);
    if (!token) {
      next(
        new AppError(
          401,
          "unauthorized",
          options.cookieName ? "Missing authentication token" : "Missing or malformed Authorization header"
        )
      );
      return;
    }

    try {
      res.locals.auth = await verifyJwt(token, options);
    } catch {
      next(new AppError(401, "unauthorized", "Invalid or expired token"));
      return;
    }

    next();
  };
}
