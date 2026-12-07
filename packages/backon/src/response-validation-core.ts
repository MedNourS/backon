import { z, type ZodType } from "zod";
import { AppError } from "./error";
import { logger } from "./logger";

/**
 * What defineRoute() does with a response that has a `response` schema:
 *
 *   strict  a response that doesn't match fails with a 500 `invalid_response`
 *   warn    send it anyway, but log what didn't match
 *   strip   send the schema's parsed output, so fields it doesn't list (a
 *           password hash, say) never leave the server; a response that
 *           doesn't match still fails like strict
 *   off     don't look at responses at all
 */
export type ResponseValidationMode = "strict" | "warn" | "strip" | "off";

const MODES: readonly string[] = ["strict", "warn", "strip", "off"];

export function isResponseValidationMode(value: unknown): value is ResponseValidationMode {
  return typeof value === "string" && MODES.includes(value);
}

/**
 * Checking every response costs CPU on every request, and a response that
 * doesn't match its schema is a bug in the code, not something a client did,
 * so the default is to catch it while developing and testing and to skip the
 * work in production. BACKON_VALIDATE_RESPONSES overrides that, and so does
 * createApp({ validateResponses }).
 */
export function defaultResponseValidationMode(): ResponseValidationMode {
  const fromEnv = process.env.BACKON_VALIDATE_RESPONSES;
  if (isResponseValidationMode(fromEnv)) return fromEnv;
  return process.env.NODE_ENV === "production" ? "off" : "strict";
}

export function isSuccessStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

/**
 * Checks one JSON body against its schema. Returns what to send (the same
 * data, or the parsed data in strip mode), or throws AppError(500) for a
 * mismatch. In warn mode a mismatch is logged and the original data goes out.
 *
 * What didn't match is always logged. It's only put in the error response
 * outside production: it describes the server's internals, not the client's
 * mistake.
 */
export function enforceResponseSchema(schema: ZodType, data: unknown, mode: Exclude<ResponseValidationMode, "off">, route: string): unknown {
  const result = schema.safeParse(data);
  if (result.success) return mode === "strip" ? result.data : data;

  const details = z.flattenError(result.error);
  logger.error({ route, details }, "Response did not match its schema");
  if (mode === "warn") return data;
  throw new AppError(
    500,
    "invalid_response",
    "Response did not match its schema",
    process.env.NODE_ENV === "production" ? undefined : details
  );
}
