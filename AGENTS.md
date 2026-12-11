# Backon Repository Rules

`backon` is a Bun workspace (`packages/*`) containing two public packages under MIT license (Nour Sabir / `MedNourS <me@nour-sabir.dev>`):
- `packages/backon` (`@mednours/backon`) — opinionated runtime wrapper over Hono (default) and Express (`@mednours/backon/express`).
- `packages/create-backon` (`create-backon`) — CLI scaffolder & AST-based route/method/schema editor.

## Architectural Rules

1. **No raw framework imports in generated code**: Projects scaffolded by `create-backon` must import from `@mednours/backon` or `@mednours/backon/express` (not `hono` or `express` directly), except where Vercel's static build scanner requires a top-level literal import.
2. **Hono / Express parity**: Runtime helpers (`createApp`, `defineRoute`, `requireAuth`, `rateLimit`, `defineWebSocket`, `defineStream`, `defineUpload`, `generateOpenApiSpec`, `serveApiDocs`, `serve`) live in both the Hono root entry and `src/express/`. Keep options, error shapes (`AppError` -> `{ error: { code, message, details? } }`), and test coverage aligned.
3. **Database support**: Drizzle ORM across Neon (`drizzle-orm/neon-http`, primary/default for Vercel serverless), PostgreSQL (`pg`), and local SQLite (`bun:sqlite`). Never break Neon serverless compatibility with long-lived TCP assumptions in default paths.
4. **Runtime floor**: Node `>=20` and Bun `>=1.3.0`. Build JS targets must match (`--target=node20`).
5. **Docs**: See [coding-with-backon.md](./docs/coding-with-backon.md) and [express-vs-hono-vs-backon.md](./docs/express-vs-hono-vs-backon.md). Keep them accurate when public APIs change.

## Verification & Publishing

- `bun run check` — runs `typecheck`, `bun test`, and `build` across all workspace packages.
- `bun run release [backon|create-backon] [patch|minor|major]` — selects a package/version increment, updates its manifest and `bun.lock`, runs prepublish checks, previews the tarball, and asks before `bun publish --access public`. It creates no commits or tags.
