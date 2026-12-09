/**
 * AppError is the one type of error backon's error middleware understands as
 * "expected" — it knows the right HTTP status and produces a stable JSON
 * shape. Anything else thrown is treated as a bug: logged at error level and
 * turned into a generic 500 so internals never leak to a client.
 */
export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

/** Shape every error response is normalized to, expected or not. */
export interface ErrorResponseBody {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

/** Postgres SQLSTATE codes, which drivers put on the error as `code`. */
const UNIQUE_VIOLATION = "23505";
const FOREIGN_KEY_VIOLATION = "23503";

/** The SQLSTATE on a database error, looking through `cause` since newer Drizzle versions wrap the driver's error. */
function sqlState(err: unknown): string | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < 3 && current && typeof current === "object"; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Turns a violated database constraint into the client error it almost always
 * is: a duplicate value (an email that's taken, including the race where two
 * sign-ups land at once) or a reference to a row that doesn't exist. Anything
 * else from the database stays a bug and a generic 500. The message is fixed
 * on purpose; the driver's own text names tables, columns and values.
 */
export function appErrorFromDatabase(err: unknown): AppError | undefined {
  switch (sqlState(err)) {
    case UNIQUE_VIOLATION:
      return new AppError(409, "conflict", "That value is already in use");
    case FOREIGN_KEY_VIOLATION:
      return new AppError(409, "invalid_reference", "This refers to a record that doesn't exist, or one that is still in use");
    default:
      return undefined;
  }
}
