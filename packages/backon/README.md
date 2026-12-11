# @mednours/backon

Opinionated backend framework wrapper, Bun-first but Node-compatible. Two
adapters, same names, same JSON error shape, same defaults — pick per
project:

- `@mednours/backon` (default export) — wraps [Hono](https://hono.dev)
- `@mednours/backon/express` — wraps [Express](https://expressjs.com); requires `express`, `cors`, `helmet`, and `compression` as peer dependencies in the consuming project

## Install

```
bun add @mednours/backon
```

## Quick start

```ts
import { createApp, defineRoute, serve } from "@mednours/backon";
import { z } from "zod";

const app = createApp();

app.get(
  "/hello",
  defineRoute({ query: z.object({ name: z.string().optional() }) }, (c, { query }) =>
    c.json({ message: `hello ${query.name ?? "world"}` })
  )
);

await serve(app);
```

## What `createApp()` wires in by default

- Structured request logging ([pino](https://getpino.io)) with a request id on every response
- Secure response headers
- CORS locked to an `ALLOWED_ORIGINS` allowlist — closed by default, not open
- Response compression
- A 1mb request body size cap (413 on overflow)
- An auto-registered `GET /health`
- A central error handler: throw `AppError(statusCode, code, message, details?)` for expected failures, anything else becomes a generic 500 with internals never leaked to the client

PostgreSQL unique and foreign-key constraint violations are mapped to 409
responses: unique conflicts use code `"conflict"` and invalid references
use `"invalid_reference"`. Other database errors remain generic 500s.

`validateResponses` checks successful JSON responses against a route's
`response` schema. It defaults to `"strict"` outside production and `"off"` in
production. Set `BACKON_VALIDATE_RESPONSES` to `"strict"`, `"warn"`,
`"strip"`, or `"off"` to override the default. Strict mode returns a 500
when a response does not match; warn mode logs and sends it; strip mode
sends the schema-parsed output; off skips validation.

```ts
const app = createApp({ validateResponses: "warn" });
```

For cross-origin cookie requests, set an explicit origin allowlist and enable
credentials. Frontend fetches must also use `credentials: "include"`.

```ts
const app = createApp({
  allowedOrigins: ["https://app.example.com"],
  credentials: true,
});
```

## `defineRoute(schema, handler)`

Validates `body`/`query`/`params` against Zod schemas before the handler runs, and hands the handler already-parsed, typed data. On failure it throws `AppError(400, "invalid_body" | "invalid_query" | "invalid_params", ...)` with the Zod error attached as `details`, caught automatically by `createApp()`'s error handler.

```ts
app.post(
  "/users",
  defineRoute({ body: z.object({ name: z.string() }) }, async (c, { body }) => {
    return c.json({ id: crypto.randomUUID(), name: body.name }, 201);
  })
);
```

Pass `response` to document and validate a successful JSON response.
`responseStatus` controls the status shown in OpenAPI (default `200`); the
handler still sets the actual response status.

```ts
app.post(
  "/users",
  defineRoute(
    { response: z.object({ id: z.uuid() }), responseStatus: 201 },
    (c) => c.json({ id: crypto.randomUUID() }, 201)
  )
);
```

## `serve(app)`

Async now (`await` it) — see why below. Runs on `Bun.serve()` when the process is running under Bun (the default, and the faster of the two), or [`@hono/node-server`](https://github.com/honojs/node-server) when it's running under Node instead, detected automatically at call time; the Express adapter always runs on Node's http server via Express's own `app.listen`, since Express has no separate Bun-native path to begin with. Either way, graceful shutdown is wired to `SIGTERM`/`SIGINT` — new connections stop being accepted and in-flight requests finish before exit.

`@hono/node-server` is an optional peer dependency — install it yourself (`npm install @hono/node-server` or your package manager's equivalent) only if this app actually runs on Node; Bun-only projects never need it. `serve()` had to become `async` to support this: it dynamically imports whichever of `hono/bun` or `@hono/node-server` the current runtime needs, rather than a static import that would otherwise crash at module-load time under whichever runtime it *doesn't* match (`hono/bun` touches Bun's global at import time, which throws immediately under Node — this used to make importing `@mednours/backon` at all fail under Node, not just calling `serve()`).

**Express-specific:** `serve(app)` also registers the central error handler. Do this *after* every route is registered, not inside `createApp()` — Express's error-handling middleware only catches errors from routes registered *before* it, the opposite of Hono's `onError()`. When not using this `serve()` (wrapping the app for a serverless platform, or a `supertest` suite), call `attachErrorHandler(app)` directly, after every route.

```ts
import { createApp, defineRoute, serve } from "@mednours/backon/express";
import { z } from "zod";

const app = createApp();

app.get(
  "/hello",
  defineRoute({ query: z.object({ name: z.string().optional() }) }, (c, { query }) =>
    c.json({ message: `hello ${query.name ?? "world"}` })
  )
);

serve(app); // attaches the error handler, then app.listen()
```

## `requireEnv(schema)`

Validates `process.env` against a Zod schema once, at startup, and returns the parsed (typed) result. Fails fast with every missing/invalid var named in one error, instead of the app booting cleanly and only crashing later on whichever request happens to touch a var nobody set.

```ts
import { z } from "zod";
import { requireEnv } from "@mednours/backon";

export const env = requireEnv(
  z.object({
    DATABASE_URL: z.string().url(),
    PORT: z.coerce.number().default(3000),
  })
);
```

## `requireAuth(options)`

Verifies a bearer JWT and makes the decoded payload available on the context — `c.get("auth")` (Hono) or `res.locals.auth` (Express, or `c.get("auth")` inside a `defineRoute` handler). Throws `AppError(401, "unauthorized", ...)` if the header is missing, malformed, or the token fails verification (bad signature, expired, wrong algorithm). Built on `hono/jwt` rather than a new dependency, since `hono` is already a hard dependency of this package regardless of which adapter is in use.

This is verification only — issuing tokens (login, signup, refresh rotation, revocation) is left to the consuming project, since that's genuinely different per project and baking in an opinion there risks being wrong for whatever actually uses it. The algorithm defaults to `HS256` and must be set explicitly rather than trusted from the token's own header — trusting that is how `alg: none` and algorithm-confusion attacks work.

```ts
import { requireAuth } from "@mednours/backon";

app.use("/api/*", requireAuth({ secret: process.env.JWT_SECRET! }));
app.get("/api/me", (c) => c.json({ auth: c.get("auth") }));
```

Use `signJwt` to issue tokens for `requireAuth`. Tokens expire after seven
days by default. Pass `expiresInSeconds: null` only when a non-expiring token
is intentional; an existing `payload.exp` is kept as-is.

```ts
import { signJwt } from "@mednours/backon";

const token = await signJwt({ sub: String(user.id) }, { secret: process.env.JWT_SECRET! });
const nonExpiringToken = await signJwt({ sub: String(user.id) }, {
  secret: process.env.JWT_SECRET!,
  expiresInSeconds: null,
});
```

## `rateLimit(options)`

In-memory token-bucket rate limiter. Throws `AppError(429, "rate_limited", ...)` once a key exceeds `max` requests within `windowMs`, with a `Retry-After` header set to when the window resets. Defaults to 60 requests per minute, keyed by the caller's IP; override either with `options`.

**Per-process state** — resets on restart and doesn't share counts across multiple instances or serverless invocations. Fine for a single long-running server; for anything horizontally scaled, back it with Redis instead.

```ts
import { rateLimit } from "@mednours/backon";

app.use("/auth/login", rateLimit({ windowMs: 60_000, max: 5 })); // tighter limit on a login route
```

Behind a reverse proxy that sets or overwrites client IP headers, opt in to
using those headers for the default key. Do not enable this for direct
client connections.

```ts
app.use("/api/*", rateLimit({ trustProxy: true }));
```

On Hono, `keyGenerator` can be asynchronous. Clone the request before
reading its body so the route handler can read it afterward. The Express
adapter's `keyGenerator` is synchronous.

```ts
app.use("/api/*", rateLimit({
  keyGenerator: async (c) => {
    const body = await c.req.raw.clone().json() as { userId?: string };
    return body.userId ?? "anonymous";
  },
}));
```

## `defineWebSocket(handlers)`

Registers a WebSocket route with `onOpen`/`onMessage`/`onClose` handlers, each getting a `ws` handle with `.send()`/`.close()`.

On Hono, the handshake happens at `Bun.serve()`'s own level (an HTTP upgrade, not an ordinary request/response cycle), so this only works when the app is actually running on Bun with the `serve()` this package exports — it passes `hono/bun`'s websocket handler into `Bun.serve()` under the hood. There's no Node equivalent wired up yet: a `defineWebSocket()` route registered in an app that ends up running under Node (see `serve(app)` above) throws a clear error the moment that specific route is hit, rather than failing at import time or in some more confusing way — the rest of the app is unaffected. Register it like any other route:

```ts
app.get("/ws", defineWebSocket({
  onMessage: (ws, data) => ws.send(`echo: ${data}`),
}));
```

On Express, there is no route-level concept of an HTTP upgrade — only the `ws` package's own server has one, and that server doesn't exist until `serve()` is actually listening. The signature differs slightly to reflect this: it takes `app` and a `path` instead of being handed to `app.get()`, and can be called any time before `serve()`.

```ts
import { defineWebSocket, serve } from "@mednours/backon/express";

defineWebSocket(app, "/ws", {
  onMessage: (ws, data) => ws.send(`echo: ${data}`),
});

serve(app); // attaches a WebSocketServer per registered path once the real http.Server exists
```

## `defineStream(handler)`

Registers a route that writes its response in chunks as they become available, instead of building one body in memory and returning it all at once — server-sent events, a large export, anything too slow or too big to buffer first. The handler gets a `write(chunk)` function.

```ts
app.get("/export", defineStream(async (c, write) => {
  for (const row of rows) await write(JSON.stringify(row) + "\n");
}));
```

Set a Content-Type via `c.header()` before the first `write()` if the default (left to the client to infer) isn't right for what's being sent.

## `defineUpload(options, handler)`

Parses a `multipart/form-data` request, validating each file against `maxFileSizeBytes`/`allowedMimeTypes` before the handler runs — the same "validate first, throw `AppError(400, ...)` on failure" contract as `defineRoute()`, just for files instead of a JSON body. Fields uploaded more than once under the same name all land under that field's array, so `files.avatar` is always an array, even with one file. MIME type checks compare only the base type, ignoring parameters like `;charset=utf-8` on the Content-Type header.

```ts
app.post(
  "/avatar",
  defineUpload(
    {
      maxBodyBytes: 3 * 1024 * 1024,
      maxFileSizeBytes: 2 * 1024 * 1024,
      allowedMimeTypes: ["image/png", "image/jpeg"],
      requiredFields: ["avatar"],
    },
    async (c, { files }) => c.json({ uploaded: files.avatar.length })
  )
);
```

`maxBodyBytes` caps the whole multipart request before parsing (default
10mb); `requiredFields` returns a 400 `missing_file` if a listed file field
is absent. Declared PNG, JPEG, GIF, and WebP types are also checked against
the file's leading bytes, so renaming other content to an image type is
rejected.

On Express, this is built on `multer` with in-memory storage (never written to disk — the handler decides what happens to the data), since Express has no built-in multipart parser the way Hono's `c.req.parseBody()` is. `multer` is an optional peer dependency, only required when `defineUpload` is actually used.

The Hono adapter counts the actual request bytes against `maxBodyBytes`.
Express rejects a declared `Content-Length` above the limit and uses
`maxBodyBytes` as its per-file Multer limit when `maxFileSizeBytes` is unset.

## `generateOpenApiSpec(app)` / `serveApiDocs(app, path, options)`

Builds an OpenAPI 3.0 document from the routes registered on `app`, using the same Zod schemas `defineRoute()` validates against — the spec is derived from the schemas actually enforced at runtime instead of a hand-written document that can drift out of sync with them. A route with no schema (a plain handler, `/health`, a WebSocket route) is skipped, since there is nothing to describe past its existence.

`serveApiDocs` mounts the document as JSON plus a rendered reference page built on [Scalar](https://github.com/scalar/scalar), loaded from a CDN rather than bundled as a dependency. Call it after every other route is registered, same registration-order rule as anything else reading the app's route table.

```ts
import { serveApiDocs } from "@mednours/backon";

serveApiDocs(app, "/docs", { title: "My API" });
// GET /docs/openapi.json -> the raw spec
// GET /docs              -> a rendered API reference page
```

`apiReferenceHtmlInline(spec, title?)`, the same rendered page `serveApiDocs` uses, is also exported directly — useful for a build step that writes the spec and the reference page to static files instead of serving them from a running app. It embeds the document straight into the page rather than pointing at a URL, so the result works when opened directly from disk (double-clicked, `file://`), not only when served over HTTP — a page that instead fetches a sibling `openapi.json` fails there, since a browser blocks one `file://` URL from fetching another:

```ts
import { writeFileSync } from "node:fs";
import { generateOpenApiSpec, apiReferenceHtmlInline } from "@mednours/backon";
import { app } from "./src/app";

const spec = generateOpenApiSpec(app, { title: "My API" });
writeFileSync("openapi.json", JSON.stringify(spec, null, 2));
writeFileSync("docs.html", apiReferenceHtmlInline(spec, "My API"));
```

`apiReferenceHtml(specUrl, title?)` is the URL-based counterpart, for a reference page that fetches its spec from a real HTTP path instead — this is what `serveApiDocs` used to use for its own page, before switching to the inline version to remove the extra request. Still useful directly for pointing a reference page at a spec hosted somewhere else.

On Express, routes are read from a registry `createApp()` and `Router()` (exported from `@mednours/backon/express`) both populate as routes are added — using Express's own unwrapped `express.Router()` instead means those routes won't appear in the generated spec.

```ts
import { createApp, Router, defineRoute, serveApiDocs, serve } from "@mednours/backon/express";

const app = createApp();
const users = Router();
users.get("/", defineRoute({}, (c) => c.json({ users: [] })));
app.use("/users", users);

serveApiDocs(app, "/docs", { title: "My API" });
serve(app);
```

## Requirements

Bun >= 1.3, or Node >= 18.14.1 with [`@hono/node-server`](https://github.com/honojs/node-server) installed (only needed for `serve()` on the Hono adapter — see above; the Express adapter needs nothing extra on Node, it always ran there). Bun consumers resolve straight to this package's TypeScript source with zero build step, via package.json's `"bun"` export condition; Node consumers get a prebuilt `dist/` instead, since Node can't execute this package's `.ts` source directly the way Bun can (Node's own native TypeScript support explicitly excludes anything under `node_modules`).

Part of the [backon monorepo](https://github.com/mednours/backon) — see [`create-backon`](https://www.npmjs.com/package/create-backon) to scaffold a new project on top of this.
