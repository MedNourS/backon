import { Hono } from "hono";
import { secureHeaders } from "hono/secure-headers";
import { cors } from "hono/cors";
import { compress } from "hono/compress";
import { bodyLimit } from "hono/body-limit";
import { AppError, appErrorFromDatabase } from "./error";
import { logger, requestLogger } from "./logger";
import { isResponseValidationMode, type ResponseValidationMode } from "./response-validation-core";
import type { Env } from "./types";

export interface CreateAppOptions {
  /**
   * Allowed CORS origins. Defaults to the ALLOWED_ORIGINS env var
   * (comma-separated), and to no origins at all if that's unset — closed by
   * default rather than wide open.
   */
  allowedOrigins?: string[];
  /** Max request body size in bytes. Defaults to 1mb. */
  bodyLimitBytes?: number;
  /**
   * Allow browsers to send and accept cookies on cross-origin requests
   * (`Access-Control-Allow-Credentials: true`). Off by default — only needed
   * when frontend and API live on different origins (alongside
   * `credentials: "include"` on frontend fetches). Safe with `allowedOrigins`
   * because backon uses an explicit allowlist, never `*`.
   */
  credentials?: boolean;
  /**
   * What defineRoute() does when a response doesn't match its `response`
   * schema: "strict" fails the request with a 500, "warn" logs it and sends
   * the response anyway, "strip" sends only the fields the schema lists, and
   * "off" skips the check. Defaults to "strict" outside production and "off"
   * in production; the BACKON_VALIDATE_RESPONSES environment variable can
   * change that default.
   */
  validateResponses?: ResponseValidationMode;
}

const DEFAULT_BODY_LIMIT_BYTES = 1024 * 1024; // 1mb

function resolveAllowedOrigins(options: CreateAppOptions): string[] {
  if (options.allowedOrigins) return options.allowedOrigins;
  const fromEnv = process.env.ALLOWED_ORIGINS;
  return fromEnv ? fromEnv.split(",").map((origin) => origin.trim()).filter(Boolean) : [];
}

/**
 * Builds a Hono app pre-wired with backon's opinionated defaults: request
 * logging, secure headers, CORS locked to an allowlist, response
 * compression, a body size cap, a /health route, and a central error handler
 * that turns AppError (or anything else) into a consistent JSON shape.
 *
 * This is the "small opinionated helpers" layer agreed on for v1 — enough to
 * justify a dedicated package instead of importing hono directly, without
 * trying to cover every possible use case up front.
 */
export function createApp(options: CreateAppOptions = {}) {
  const app = new Hono<Env>();

  if (options.validateResponses !== undefined && !isResponseValidationMode(options.validateResponses)) {
    throw new Error(`createApp: validateResponses must be "strict", "warn", "strip" or "off", got ${JSON.stringify(options.validateResponses)}`);
  }
  const validateResponses = options.validateResponses;
  if (validateResponses) {
    app.use("*", async (c, next) => {
      c.set("validateResponses", validateResponses);
      await next();
    });
  }

  app.use("*", requestLogger);
  app.use("*", secureHeaders());
  app.use(
    "*",
    cors({
      origin: resolveAllowedOrigins(options),
      credentials: options.credentials ?? false,
    })
  );
  app.use("*", compress());
  const jsonBodyLimit = bodyLimit({
    maxSize: options.bodyLimitBytes ?? DEFAULT_BODY_LIMIT_BYTES,
    onError: (c) =>
      c.json({ error: { code: "payload_too_large", message: "Request body too large" } }, 413),
  });
  app.use("*", async (c, next) => {
    // Multipart uploads enforce their own maxFileSizeBytes inside defineUpload(),
    // matching the Express adapter where express.json() only caps JSON bodies.
    const contentType = c.req.header("content-type")?.toLowerCase() ?? "";
    if (contentType.startsWith("multipart/form-data")) {
      await next();
      return;
    }
    return jsonBodyLimit(c, next);
  });

  // Registered here, before createApp() returns, so it always gets the
  // middleware above (logging, secure headers, CORS, compression, body
  // limit). It deliberately does NOT get middleware added afterward in the
  // project's own app.ts (app.use('*', someMiddleware) only wraps routes
  // registered after that call) — verified by hand, this is Hono's own
  // registration-order behavior, not something backon adds. That's the
  // right default for a liveness check: an uptime monitor shouldn't get
  // blocked by app-specific middleware like auth. For /health behind its
  // own middleware too, register a separate route instead of relying on
  // this one.
  app.get("/health", (c) => c.json({ status: "ok" }));

  app.onError((err, c) => {
    const expected = err instanceof AppError ? err : appErrorFromDatabase(err);
    if (expected) {
      logger.warn({ requestId: c.get("requestId"), code: expected.code, details: expected.details }, expected.message);
      return c.json(
        { error: { code: expected.code, message: expected.message, details: expected.details } },
        expected.statusCode as any
      );
    }

    logger.error({ requestId: c.get("requestId"), err }, "unhandled error");
    return c.json({ error: { code: "internal_error", message: "Something went wrong" } }, 500);
  });

  return app;
}
