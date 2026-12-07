import type { Request, Response, NextFunction } from "express";
import { z, type ZodType } from "zod";
import { AppError } from "../error";
import { defaultResponseValidationMode, enforceResponseSchema, isSuccessStatus } from "../response-validation-core";
import { createContext, type BackonContext } from "./types";

export interface RouteSchema<B = undefined, Q = undefined, P = undefined> {
  body?: ZodType<B>;
  query?: ZodType<Q>;
  params?: ZodType<P>;
  /**
   * What a successful (2xx) JSON response looks like. Shown in the generated
   * API docs, and checked against what the handler sends through ctx.json():
   * see ResponseValidationMode for what happens on a mismatch and when it runs.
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

/**
 * Unlike the Hono version, an Express handler doesn't return a Response —
 * it sends one as a side effect via ctx.json()/ctx.text() (which call
 * res.json()/res.send() under the hood) and the return value is ignored.
 * Handler bodies still read the same either way — `(c, { body }) =>
 * c.json({...})` — because ctx.json() does the right thing for whichever
 * engine is underneath, even though what "the right thing" means differs.
 */
export type RouteHandler<B, Q, P> = (
  c: BackonContext,
  data: RouteData<B, Q, P>
) => unknown | Promise<unknown>;

/** A defineRoute()-wrapped Express handler, carrying its own schema for generateOpenApiSpec() to read back later. */
export interface RouteHandlerFn {
  (req: Request, res: Response, next: NextFunction): Promise<void>;
  __backonRouteSchema?: RouteSchema<unknown, unknown, unknown>;
}

/**
 * Same contract as the Hono defineRoute: validates body/query/params
 * against zod schemas and throws AppError(400, ...) on failure. Requires
 * createApp()'s express.json() middleware to have already run so
 * req.body is parsed — see create-app.ts.
 *
 * The schema is also attached to the returned function as
 * `__backonRouteSchema`, purely for generateOpenApiSpec() to read back —
 * nothing about validation depends on it.
 */
export function defineRoute<B = undefined, Q = undefined, P = undefined>(
  schema: RouteSchema<B, Q, P>,
  handler: RouteHandler<B, Q, P>
): RouteHandlerFn {
  const wrapped: RouteHandlerFn = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      let body = undefined as B;
      let query = undefined as Q;
      let params = undefined as P;

      if (schema.body) {
        const parsed = schema.body.safeParse(req.body ?? {});
        if (!parsed.success) {
          throw new AppError(400, "invalid_body", "Request body failed validation", z.flattenError(parsed.error));
        }
        body = parsed.data;
      }

      if (schema.query) {
        const parsed = schema.query.safeParse(req.query);
        if (!parsed.success) {
          throw new AppError(400, "invalid_query", "Query params failed validation", z.flattenError(parsed.error));
        }
        query = parsed.data;
      }

      if (schema.params) {
        const parsed = schema.params.safeParse(req.params);
        if (!parsed.success) {
          throw new AppError(400, "invalid_params", "Route params failed validation", z.flattenError(parsed.error));
        }
        params = parsed.data;
      }

      if (schema.response) checkJsonResponses(req, res, schema.response);

      const ctx = createContext(req, res);
      await handler(ctx, { body, query, params });
    } catch (err) {
      next(err);
    }
  };
  wrapped.__backonRouteSchema = schema as RouteSchema<unknown, unknown, unknown>;
  return wrapped;
}

/**
 * Express has no returned Response to inspect, so the check goes where the
 * JSON leaves: res.json() is wrapped for this one request. A mismatch throws
 * out of ctx.json(), which lands in the handler's own try/catch above and
 * from there in the error handler, same as any other AppError. Only
 * successful responses are checked, as in the Hono version.
 */
function checkJsonResponses(req: Request, res: Response, schema: ZodType): void {
  const mode = (res.locals.validateResponses as ReturnType<typeof defaultResponseValidationMode> | undefined) ?? defaultResponseValidationMode();
  if (mode === "off") return;

  const sendJson = res.json.bind(res);
  res.json = (data: unknown) => {
    if (!isSuccessStatus(res.statusCode)) return sendJson(data);
    // Normalize through JSON serialization (e.g. Date -> ISO string) so Express
    // validates the exact wire payload, matching Hono's response.clone().json().
    const normalized = data === undefined ? undefined : JSON.parse(JSON.stringify(data));
    return sendJson(enforceResponseSchema(schema, normalized, mode, `${req.method} ${req.path}`));
  };
}
