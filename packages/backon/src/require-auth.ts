import type { Context, Next } from "hono";
import type { Env } from "./types";
import { AppError } from "./error";
import { extractAuthToken, verifyJwt, type VerifyJwtOptions } from "./auth-core";

/**
 * Verifies a bearer (or optional cookie) JWT and stashes the decoded payload
 * on the context as `auth`, retrievable in any handler downstream via
 * `c.get("auth")`. Throws AppError(401, "unauthorized") if missing or invalid.
 */
export function requireAuth(options: VerifyJwtOptions) {
  return async function requireAuthMiddleware(c: Context<Env>, next: Next) {
    const token = await extractAuthToken(c.req.header("authorization"), c.req.header("cookie"), options);
    if (!token) {
      throw new AppError(
        401,
        "unauthorized",
        options.cookieName ? "Missing authentication token" : "Missing or malformed Authorization header"
      );
    }

    try {
      const payload = await verifyJwt(token, options);
      c.set("auth", payload);
    } catch {
      throw new AppError(401, "unauthorized", "Invalid or expired token");
    }

    await next();
  };
}
