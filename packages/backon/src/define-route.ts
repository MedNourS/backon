import { z, type ZodType } from "zod";
import { AppError } from "./error";
import { defaultResponseValidationMode, enforceResponseSchema, isSuccessStatus } from "./response-validation-core";
import type { BackonContext } from "./types";

/** Zod schemas for the parts of a request worth validating. All optional — skip whatever isn't needed. */
export interface RouteSchema<B = undefined, Q = undefined, P = undefined> {
  body?: ZodType<B>;
  query?: ZodType<Q>;
  params?: ZodType<P>;
  /**
   * What a successful (2xx) JSON response looks like. Shown in the generated
   * API docs, and checked against what the handler actually sends: see
   * ResponseValidationMode for what happens on a mismatch and when it runs.
   */
  response?: ZodType;
  /** Which status the docs list `response` under. Defaults to 200; use 201 for a route that creates something. */
  responseStatus?: number;
}

export interface RouteData<B, Q, P> {
  body: B;
  query: Q;
  params: P;
}

export type RouteHandler<B, Q, P> = (
  c: BackonContext,
  data: RouteData<B, Q, P>
) => Response | Promise<Response>;

/** A defineRoute()-wrapped handler, carrying its own schema for generateOpenApiSpec() to read back later. */
export interface RouteHandlerFn {
  (c: BackonContext): Promise<Response>;
  __backonRouteSchema?: RouteSchema<unknown, unknown, unknown>;
}

/**
 * Wraps a handler with request validation against zod schemas. On failure,
 * throws AppError(400, ...) with the zod error attached as `details` —
 * createApp()'s error handler turns that into the standard error JSON shape,
 * so individual routes never write their own "if invalid, return 400" code.
 *
 * The schema is also attached to the returned function as
 * `__backonRouteSchema`, purely for generateOpenApiSpec() to read back —
 * nothing about validation depends on it.
 *
 * Usage in a *.controller.ts file:
 *
 *   const getTelemetry = defineRoute(
 *     { query: z.object({ deviceId: z.string() }) },
 *     async (c, { query }) => c.json({ deviceId: query.deviceId })
 *   );
 */
export function defineRoute<B = undefined, Q = undefined, P = undefined>(
  schema: RouteSchema<B, Q, P>,
  handler: RouteHandler<B, Q, P>
): RouteHandlerFn {
  const wrapped: RouteHandlerFn = async (c: BackonContext): Promise<Response> => {
    let body = undefined as B;
    let query = undefined as Q;
    let params = undefined as P;

    if (schema.body) {
      const contentLength = c.req.header("content-length");
      const hasBody = c.req.raw.body !== null && contentLength !== "0";
      let raw: unknown = {};
      if (hasBody) {
        const text = await c.req.text();
        if (text.length > 0) {
          try {
            raw = JSON.parse(text);
          } catch {
            throw new AppError(400, "invalid_body", "Invalid JSON request body");
          }
        }
      }
      const parsed = schema.body.safeParse(raw);
      if (!parsed.success) {
        throw new AppError(400, "invalid_body", "Request body failed validation", z.flattenError(parsed.error));
      }
      body = parsed.data;
    }

    if (schema.query) {
      const raw = c.req.query();
      const parsed = schema.query.safeParse(raw);
      if (!parsed.success) {
        throw new AppError(400, "invalid_query", "Query params failed validation", z.flattenError(parsed.error));
      }
      query = parsed.data;
    }

    if (schema.params) {
      const raw = c.req.param();
      const parsed = schema.params.safeParse(raw);
      if (!parsed.success) {
        throw new AppError(400, "invalid_params", "Route params failed validation", z.flattenError(parsed.error));
      }
      params = parsed.data;
    }

    const response = await handler(c, { body, query, params });
    return schema.response ? validateResponse(c, schema.response, response) : response;
  };
  wrapped.__backonRouteSchema = schema as RouteSchema<unknown, unknown, unknown>;
  return wrapped;
}

/**
 * Checks a handler's JSON response against the route's `response` schema.
 * Only successful JSON responses are looked at: a 404 or a 400 describes a
 * different shape (the standard error body), and a 204 or a file has no JSON
 * to check.
 */
async function validateResponse(c: BackonContext, schema: ZodType, response: Response): Promise<Response> {
  const mode = c.get("validateResponses") ?? defaultResponseValidationMode();
  if (mode === "off" || !isSuccessStatus(response.status)) return response;
  if (!(response.headers.get("content-type") ?? "").includes("application/json")) return response;

  let data: unknown;
  try {
    data = await response.clone().json();
  } catch {
    return response; // claims to be JSON but isn't parseable: not a shape mismatch, leave it alone
  }

  const checked = enforceResponseSchema(schema, data, mode, `${c.req.method} ${c.req.path}`);
  if (checked === data) return response;

  // strip mode: send the schema's output. Everything but the body (status,
  // headers a handler set) carries over; the length no longer matches.
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(JSON.stringify(checked), { status: response.status, headers });
}
