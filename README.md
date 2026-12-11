# backon

[![CI](https://github.com/mednours/backon/actions/workflows/ci.yml/badge.svg)](https://github.com/mednours/backon/actions/workflows/ci.yml)

A small backend toolkit for Bun, published as two packages:

- **[`@mednours/backon`](packages/backon)** — an opinionated wrapper over Hono (default) or Express (via `@mednours/backon/express`), with baked-in security headers, CORS, request logging, body size limits, Zod-validated routes, and consistent error handling.
- **[`create-backon`](packages/create-backon)** — a CLI that scaffolds a new project on `@mednours/backon`, prompting for a framework (Hono / Express), a database (Neon / Postgres / SQLite / none, via Drizzle), and routes, and generating a controller/routes/services layout per route.

## Quick start

```
bun create backon
cd my-api
bun install
bun run dev
```

See each package's own README for details. This repo is a Bun workspace — `bun install` at the root installs both packages together for local development.

## Publishing

From the repository root, run `bun run release` to choose a package and
version increment. It updates that package's version and `bun.lock`, runs
the package's prepublish checks, previews the tarball, and asks before
publishing with Bun. The command creates no git commits or tags; see the
[create-backon publishing notes](packages/create-backon/README.md#publishing).

To publish from CI, add an npm publish token as the repository Actions
secret `NPM_TOKEN`. After merging the version bump, publish a GitHub Release
tagged `backon-v<version>` or `create-backon-v<version>`; the workflow checks
that the tag matches the package manifest, runs its prepublish checks, then
publishes with Bun. The token is only exposed to the final publish step.
