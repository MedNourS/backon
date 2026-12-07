import type { Context } from "hono";
import type { JWTPayload } from "hono/utils/jwt/types";
import type { ResponseValidationMode } from "./response-validation-core";

/**
 * Hono's own generics for per-request state (c.get/c.set). Extend this as
 * createApp() grows more built-in middleware that stashes request-scoped
 * data.
 */
export interface Env {
  Variables: {
    requestId: string;
    /** Set by requireAuth() middleware; undefined on any route it hasn't run on. */
    auth?: JWTPayload;
    /** Set by createApp({ validateResponses }); defineRoute() falls back to the environment default when unset. */
    validateResponses?: ResponseValidationMode;
  };
}

/**
 * BackonContext is, for now, a direct alias of Hono's own Context. That's a
 * deliberate choice, not an oversight: the real framework-agnostic boundary
 * (the seam that would let an Express adapter produce the same shape) only
 * gets designed once that adapter is actually being built. Guessing at that
 * abstraction now, before a second implementation exists to validate it
 * against, tends to mean rebuilding it anyway. Until then, this alias
 * exists so call sites already say `BackonContext` instead of `Context`,
 * which is the only part that needs to stay stable.
 */
export type BackonContext = Context<Env>;
