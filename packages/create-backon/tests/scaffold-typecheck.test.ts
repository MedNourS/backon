import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { previewAuthScaffold, scaffoldAuth, type AuthMode } from "../src/auth-scaffold";
import { addRoute } from "../src/add-route";
import { scaffoldCrudFromTable } from "../src/crud-from-table";
import { generateProject } from "../src/generate";
import { addTable } from "../src/schema-edit";
import { createApp } from "../../backon/src/create-app";
import { signJwt } from "../../backon/src/auth-core";

const cleanupDirs: string[] = [];
beforeAll(async () => {
  const packageRoot = resolve(import.meta.dir, "..", "..", "backon");
  const build = Bun.spawn(["bun", "run", "build"], {
    cwd: packageRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  const exitCode = await build.exited;
  const output = `${await new Response(build.stdout).text()}\n${await new Response(build.stderr).text()}`;
  if (exitCode !== 0) throw new Error(`backon build failed:\n${output}`);
});

afterEach(async () => {
  while (cleanupDirs.length) {
    const dir = cleanupDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

/**
 * What a person gets from running the generators back to back: a project, auth, a table that
 * points at the users table, and CRUD for it. Each piece has its own tests against generated
 * text; this checks that the pieces still compile together, in a project with real dependencies.
 */
async function scaffoldFullProject(framework: "hono" | "express", authMode: AuthMode, ownerScoped = false): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "create-backon-scaffold-typecheck-"));
  cleanupDirs.push(cwd);

  const { root } = await generateProject(
    { projectName: ".", framework, language: "typescript", db: "neon", routes: [], copyEnv: false },
    cwd
  );
  await scaffoldAuth({ mode: authMode }, root);
  await addTable(
    {
      name: "posts",
      includeId: true,
      includeTimestamps: true,
      columns: [
        { name: "title", type: "varchar", notNull: true, unique: false, defaultExpr: "", varcharLength: 120 },
        { name: "body", type: "text", notNull: true, unique: false, defaultExpr: "" },
        { name: "published", type: "boolean", notNull: true, unique: false, defaultExpr: ".default(false)" },
        { name: "authorId", type: "integer", notNull: true, unique: false, defaultExpr: "", references: "users", referenceType: "integer", onDelete: "cascade" },
      ],
    },
    root
  );
  await scaffoldCrudFromTable("posts", undefined, root, { ownerScoped });

  // Test the current package's types, not a stale npm release.
  const pkgPath = join(root, "package.json");
  const pkg = JSON.parse(await readFile(pkgPath, "utf-8"));
  pkg.dependencies["@mednours/backon"] = resolve(import.meta.dir, "..", "..", "backon");
  await writeFile(pkgPath, JSON.stringify(pkg, null, 2));
  return root;
}

async function typecheck(root: string): Promise<{ exitCode: number; output: string }> {
  const install = Bun.spawn(["bun", "install"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  await install.exited;
  const tsc = Bun.spawn(["bun", "run", "typecheck"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const exitCode = await tsc.exited;
  const output = `${await new Response(tsc.stdout).text()}\n${await new Response(tsc.stderr).text()}`;
  return { exitCode, output };
}

describe("a project scaffolded with auth, a table and CRUD", () => {
  it("previews the auth changes and next steps without writing project files", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "create-backon-auth-preview-"));
    cleanupDirs.push(cwd);
    const { root } = await generateProject(
      { projectName: ".", framework: "hono", language: "typescript", db: "neon", routes: [], copyEnv: false },
      cwd
    );
    const schemaPath = join(root, "src/config/schema.ts");
    const indexPath = join(root, "src/endpoints/index.ts");
    const schemaBefore = await readFile(schemaPath, "utf-8");
    const indexBefore = await readFile(indexPath, "utf-8");

    const preview = await previewAuthScaffold("cookie", root);

    expect(preview).toContain("Preview: cookie authentication");
    expect(preview).toContain("src/endpoints/auth/auth.routes.ts");
    expect(preview).toContain("JWT_SECRET and COOKIE_SECRET");
    expect(preview).toContain("bun run db:generate && bun run db:migrate");
    expect(await readFile(schemaPath, "utf-8")).toBe(schemaBefore);
    expect(await readFile(indexPath, "utf-8")).toBe(indexBefore);
  });

  it("preserves an existing .env and rejects known placeholder secrets on protected requests", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "create-backon-auth-secrets-"));
    cleanupDirs.push(cwd);
    const { root } = await generateProject(
      { projectName: ".", framework: "hono", language: "typescript", db: "neon", routes: [], copyEnv: false },
      cwd
    );
    const envPath = join(root, ".env");
    const existingEnv = "JWT_SECRET=replace-with-a-random-32-char-secret\nCUSTOM=value\n";
    await writeFile(envPath, existingEnv);

    await scaffoldAuth({ mode: "cookie" }, root);
    const packagePath = join(root, "package.json");
    const packageJson = JSON.parse(await readFile(packagePath, "utf-8"));
    packageJson.dependencies["@mednours/backon"] = resolve(import.meta.dir, "..", "..", "backon");
    await writeFile(packagePath, JSON.stringify(packageJson, null, 2));

    expect(await readFile(envPath, "utf-8")).toBe(existingEnv);
    const { exitCode, output } = await typecheck(root);
    expect(exitCode, `typecheck failed:\n${output}`).toBe(0);

    const previousJwtSecret = process.env.JWT_SECRET;
    const previousCookieSecret = process.env.COOKIE_SECRET;
    const placeholderSecret = "replace-with-a-random-32-char-secret";
    process.env.JWT_SECRET = placeholderSecret;
    process.env.COOKIE_SECRET = "replace-with-a-random-cookie-secret";
    try {
      const { protect } = await import(join(root, "src/middleware/auth.middleware.ts") + `?test=${Date.now()}`);
      const app = createApp();
      app.get("/secret", protect, (c) => c.text("authorized"));
      const token = await signJwt({ sub: "1" }, { secret: placeholderSecret });
      const response = await app.request("/secret", {
        headers: { authorization: `Bearer ${token}` },
      });

      expect(response.status).toBe(500);
    } finally {
      if (previousJwtSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = previousJwtSecret;
      if (previousCookieSecret === undefined) delete process.env.COOKIE_SECRET;
      else process.env.COOKIE_SECRET = previousCookieSecret;
    }
  }, 90_000);

  it("rejects an incomplete existing users table before changing the project", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "create-backon-auth-existing-users-"));
    cleanupDirs.push(cwd);
    const { root } = await generateProject(
      { projectName: ".", framework: "hono", language: "typescript", db: "neon", routes: [], copyEnv: false },
      cwd
    );
    await addTable(
      {
        name: "users",
        includeId: true,
        columns: [{ name: "email", type: "varchar", notNull: true, unique: true, defaultExpr: "" }],
      },
      root
    );
    const schemaPath = join(root, "src/config/schema.ts");
    const indexPath = join(root, "src/endpoints/index.ts");
    const schemaBefore = await readFile(schemaPath, "utf-8");
    const indexBefore = await readFile(indexPath, "utf-8");

    await expect(scaffoldAuth({}, root)).rejects.toThrow(/passwordHash.*backfill existing rows/);

    expect(await readFile(schemaPath, "utf-8")).toBe(schemaBefore);
    expect(await readFile(indexPath, "utf-8")).toBe(indexBefore);
    await expect(readFile(join(root, "src/endpoints/auth/auth.routes.ts"), "utf-8")).rejects.toThrow();
    expect(await readFile(join(root, ".env.example"), "utf-8")).not.toContain("JWT_SECRET");
  });

  it("rejects UUID ids in an existing users table before changing the project", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "create-backon-auth-uuid-users-"));
    cleanupDirs.push(cwd);
    const { root } = await generateProject(
      { projectName: ".", framework: "hono", language: "typescript", db: "neon", routes: [], copyEnv: false },
      cwd
    );
    await addTable(
      {
        name: "users",
        includeId: true,
        columns: [
          { name: "email", type: "varchar", notNull: true, unique: true, defaultExpr: "" },
          { name: "passwordHash", type: "text", notNull: true, unique: false, defaultExpr: "" },
        ],
      },
      root
    );
    const schemaPath = join(root, "src/config/schema.ts");
    const schema = await readFile(schemaPath, "utf-8");
    const uuidSchema = schema.replace('serial("id")', 'uuid("id").defaultRandom()');
    expect(uuidSchema).not.toBe(schema);
    await writeFile(schemaPath, uuidSchema);

    await expect(scaffoldAuth({}, root)).rejects.toThrow(/integer or serial primary key/);
    expect(await readFile(schemaPath, "utf-8")).toBe(uuidSchema);
    await expect(readFile(join(root, "src/endpoints/auth/auth.routes.ts"), "utf-8")).rejects.toThrow();
  });

  it("rejects existing users tables without unique email or nullable name columns", async () => {
    for (const invalidShape of ["email", "name"] as const) {
      const cwd = await mkdtemp(join(tmpdir(), "create-backon-auth-user-columns-"));
      cleanupDirs.push(cwd);
      const { root } = await generateProject(
        { projectName: ".", framework: "hono", language: "typescript", db: "neon", routes: [], copyEnv: false },
        cwd
      );
      await addTable(
        {
          name: "users",
          includeId: true,
          columns: [
            { name: "email", type: "varchar", notNull: true, unique: invalidShape !== "email", defaultExpr: "" },
            { name: "passwordHash", type: "text", notNull: true, unique: false, defaultExpr: "" },
            ...(invalidShape === "name"
              ? [{ name: "name", type: "varchar" as const, notNull: true, unique: false, defaultExpr: "" }]
              : []),
          ],
        },
        root
      );
      const schemaPath = join(root, "src/config/schema.ts");
      const schemaBefore = await readFile(schemaPath, "utf-8");

      await expect(scaffoldAuth({}, root)).rejects.toThrow(
        invalidShape === "email" ? /email.*unique constraint/ : /name.*allow null/
      );

      expect(await readFile(schemaPath, "utf-8")).toBe(schemaBefore);
      await expect(readFile(join(root, "src/endpoints/auth/auth.routes.ts"), "utf-8")).rejects.toThrow();
    }
  });

  it("checks for an existing auth route before changing the schema", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "create-backon-auth-route-conflict-"));
    cleanupDirs.push(cwd);
    const { root } = await generateProject(
      { projectName: ".", framework: "hono", language: "typescript", db: "neon", routes: [], copyEnv: false },
      cwd
    );
    await addRoute("auth", root);
    const schemaPath = join(root, "src/config/schema.ts");
    const schemaBefore = await readFile(schemaPath, "utf-8");
    const indexPath = join(root, "src/endpoints/index.ts");
    const indexBefore = await readFile(indexPath, "utf-8");

    await expect(scaffoldAuth({}, root)).rejects.toThrow(/src\/endpoints\/auth already exists/);

    expect(await readFile(schemaPath, "utf-8")).toBe(schemaBefore);
    expect(await readFile(indexPath, "utf-8")).toBe(indexBefore);
  });

  it("rate-limits auth login and registration by client instead of submitted email", async () => {
    const root = await scaffoldFullProject("hono", "cookie");
    const { exitCode, output } = await typecheck(root);
    expect(exitCode, `typecheck failed:\n${output}`).toBe(0);

    const previousDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = "postgres://test:test@127.0.0.1:5432/test";
    try {
      const { authRoutes } = await import(join(root, "src/endpoints/auth/auth.routes.ts"));
      const app = createApp();
      authRoutes.onError((err: unknown) => {
        const error = err as { statusCode?: number; code?: string };
        return new Response(JSON.stringify({ error: { code: error.code ?? "internal_error" } }), {
          status: error.statusCode ?? 500,
          headers: { "content-type": "application/json" },
        });
      });
      app.route("/auth", authRoutes);
      const send = (path: string, index: number) =>
        app.request(`/auth/${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": "198.51.100.42",
          },
          body: JSON.stringify({ email: `user-${index}@example.test` }),
        });

      for (let index = 0; index < 10; index++) expect((await send("login", index)).status).toBe(400);
      expect((await send("login", 10)).status).toBe(429);
      for (let index = 0; index < 10; index++) expect((await send("register", index)).status).toBe(400);
      expect((await send("register", 10)).status).toBe(429);
    } finally {
      if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousDatabaseUrl;
    }
  }, 90_000);

  it("checks auth secrets before database-backed registration and login", async () => {
    const root = await scaffoldFullProject("hono", "cookie");
    const { exitCode, output } = await typecheck(root);
    expect(exitCode, `typecheck failed:\n${output}`).toBe(0);
    await writeFile(
      join(root, "src/endpoints/auth/auth.services.ts"),
      `let registerCalls = 0;
let loginCalls = 0;
export function getCalls() { return { registerCalls, loginCalls }; }
export async function register(body) { registerCalls++; return { id: 1, email: body.email, name: null }; }
export async function login(body) { loginCalls++; return { id: 1, email: body.email, name: null }; }
export async function getUserById(id) { return { id, email: "user@example.test", name: null }; }
`
    );

    const previousJwtSecret = process.env.JWT_SECRET;
    const previousCookieSecret = process.env.COOKIE_SECRET;
    process.env.JWT_SECRET = "a-configured-test-secret";
    process.env.COOKIE_SECRET = "replace-with-a-random-cookie-secret";
    try {
      const { authRoutes } = await import(join(root, "src/endpoints/auth/auth.routes.ts"));
      const service = await import(join(root, "src/endpoints/auth/auth.services.ts"));
      authRoutes.onError((err: unknown) => {
        const error = err as { statusCode?: number; code?: string };
        return new Response(JSON.stringify({ error: { code: error.code ?? "internal_error" } }), {
          status: error.statusCode ?? 500,
          headers: { "content-type": "application/json" },
        });
      });
      const app = createApp();
      app.route("/auth", authRoutes);
      const body = JSON.stringify({ email: "user@example.test", password: "correct-horse" });
      const request = (path: string) =>
        app.request(`/auth/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body });

      expect((await request("register")).status).toBe(500);
      process.env.COOKIE_SECRET = "configured-cookie-test-secret";
      process.env.JWT_SECRET = "replace-with-a-random-32-char-secret";
      expect((await request("login")).status).toBe(500);
      expect(service.getCalls()).toEqual({ registerCalls: 0, loginCalls: 0 });
    } finally {
      if (previousJwtSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = previousJwtSecret;
      if (previousCookieSecret === undefined) delete process.env.COOKIE_SECRET;
      else process.env.COOKIE_SECRET = previousCookieSecret;
    }
  }, 90_000);

  it("writes shared auth middleware and imports it from auth.routes", async () => {
    const root = await scaffoldFullProject("hono", "cookie");
    const middleware = await readFile(join(root, "src/middleware/auth.middleware.ts"), "utf-8");
    const routes = await readFile(join(root, "src/endpoints/auth/auth.routes.ts"), "utf-8");

    expect(middleware).toContain("export const protect: ReturnType<typeof requireAuth>");
    expect(routes).toContain('import { protect } from "../../middleware/auth.middleware";');
    expect(routes).not.toContain("const protect = requireAuth(");
  });

  it.each([
    ["hono", "cookie"],
    ["hono", "bearer"],
    ["express", "cookie"],
  ] as const)("typechecks (%s, %s auth)", async (framework, authMode) => {
    const root = await scaffoldFullProject(framework, authMode);
    const { exitCode, output } = await typecheck(root);
    expect(exitCode, `typecheck failed:\n${output}`).toBe(0);
  }, 90_000);

  it("typechecks owner-scoped CRUD", async () => {
    const root = await scaffoldFullProject("hono", "cookie", true);
    const { exitCode, output } = await typecheck(root);
    expect(exitCode, `typecheck failed:\n${output}`).toBe(0);
  }, 90_000);
});
