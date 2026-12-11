import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildCrudSchemasForTable, scaffoldCrudFromTable } from "../src/crud-from-table";
import { scaffoldAuth } from "../src/auth-scaffold";
import { generateProject } from "../src/generate";
import { addTable, parseSchemaTables } from "../src/schema-edit";
import { Hono } from "../../backon/src/index";
import { createApp as createExpressApp } from "../../backon/src/express/create-app";
import type { NextFunction, Request, Response } from "../../backon/src/express/index";
import { signJwt } from "../../backon/src/auth-core";
import type { BackonContext } from "../../backon/src/index";

const cleanupDirs: string[] = [];
let backonBuild: Promise<void> | undefined;
afterEach(async () => {
  while (cleanupDirs.length) {
    const dir = cleanupDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function ensureBackonBuilt(): Promise<void> {
  if (!backonBuild) {
    backonBuild = (async () => {
      const build = Bun.spawn(["bun", "run", "build"], {
        cwd: resolve(import.meta.dir, "..", "..", "backon"),
        stdout: "pipe",
        stderr: "pipe",
      });
      const code = await build.exited;
      const output = `${await new Response(build.stdout).text()}\n${await new Response(build.stderr).text()}`;
      if (code !== 0) throw new Error(`Backon package build failed:\n${output}`);
    })();
  }
  await backonBuild;
}

async function makeTmpDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "create-backon-crud-table-test-"));
  cleanupDirs.push(dir);
  return dir;
}

async function scaffoldOwnerCrud(
  framework: "hono" | "express",
  ownerScoped = false,
  multipleUserReferences = false
): Promise<string> {
  await ensureBackonBuilt();
  const cwd = await makeTmpDir();
  const { root } = await generateProject(
    { projectName: ".", framework, language: "typescript", db: "neon", routes: [], copyEnv: false },
    cwd
  );
  await scaffoldAuth({}, root);
  await addTable(
    {
      name: "posts",
      includeId: true,
      includeTimestamps: true,
      columns: [
        { name: "title", type: "varchar", varcharLength: 120, notNull: true, unique: false, defaultExpr: "" },
        { name: "authorId", type: "integer", notNull: true, unique: false, defaultExpr: "", references: "users" },
        ...(multipleUserReferences
          ? [{ name: "reviewerId", type: "integer" as const, notNull: false, unique: false, defaultExpr: "", references: "users" }]
          : []),
      ],
    },
    root
  );
  await scaffoldCrudFromTable("posts", undefined, root, {
    ownerScoped,
    ...(multipleUserReferences && ownerScoped ? { ownerColumn: "authorId" } : {}),
  });

  const packagePath = join(root, "package.json");
  const packageJson = JSON.parse(await readFile(packagePath, "utf-8"));
  packageJson.dependencies["@mednours/backon"] = resolve(import.meta.dir, "..", "..", "backon");
  await writeFile(packagePath, JSON.stringify(packageJson, null, 2));
  const install = Bun.spawn(["bun", "install"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const installCode = await install.exited;
  const installOutput = `${await new Response(install.stdout).text()}\n${await new Response(install.stderr).text()}`;
  if (installCode !== 0) throw new Error(`Generated project install failed:\n${installOutput}`);

  await writeFile(
    join(root, "src/endpoints/posts/posts.services.ts"),
    `const writes: Array<{ operation: string; body?: Record<string, unknown>; owner?: Record<string, unknown> }> = [];
const now = "2026-01-01T00:00:00.000Z";
export function getWrites() { return writes; }
export async function list(_query?: unknown, owner?: Record<string, unknown>) {
  if (owner) writes.push({ operation: "list", owner });
  return [{ id: 1, title: "public", authorId: 7, createdAt: now, updatedAt: now }];
}
export async function create(body: Record<string, unknown>, owner: Record<string, unknown>) {
  writes.push({ operation: "create", body, owner });
  return { id: 2, ...body, ...owner, createdAt: now, updatedAt: now };
}
export async function getById(_params?: unknown, owner?: Record<string, unknown>) {
  if (owner) writes.push({ operation: "getById", owner });
  return { id: 1, title: "public", authorId: 7, createdAt: now, updatedAt: now };
}
export async function update(_params: { id: number }, body: Record<string, unknown>, owner: Record<string, unknown>) {
  writes.push({ operation: "update", body, owner });
  return { id: 1, title: "updated", ...owner, createdAt: now, updatedAt: now };
}
export async function remove(params: { id: number }, owner?: Record<string, unknown>) {
  if (owner) writes.push({ operation: "remove", owner });
  return { deleted: true, id: params.id };
}
`
  );
  return root;
}

describe("CRUD from Drizzle table", () => {
  it("generates typed Drizzle controller, routes, and services with pagination and response schemas", async () => {
    const cwd = await makeTmpDir();
    const { root } = await generateProject(
      { projectName: ".", framework: "hono", language: "typescript", db: "neon", routes: [], copyEnv: false },
      cwd
    );

    await addTable(
      {
        name: "blog posts",
        includeId: true,
        includeTimestamps: true,
        columns: [
          { name: "title", type: "varchar", varcharLength: 120, notNull: true, unique: false, defaultExpr: "" },
          { name: "published", type: "boolean", notNull: true, unique: false, defaultExpr: ".default(false)" },
          { name: "summary", type: "text", notNull: false, unique: false, defaultExpr: "" },
        ],
      },
      root
    );

    const res = await scaffoldCrudFromTable("blogPosts", undefined, root);
    expect(res.route).toBe("blog-posts");
    expect(res.table).toBe("blogPosts");

    const controller = await readFile(join(root, "src/endpoints/blog-posts/blog-posts.controller.ts"), "utf-8");
    expect(controller).toContain("export const listQuerySchema = z.object({");
    expect(controller).toContain("limit:");
    expect(controller).toContain("offset:");
    expect(controller).toContain("export const listResponseSchema = z.array(z.object({");
    expect(controller).toContain("title: z.string().max(120)");
    expect(controller).toContain("published: z.boolean().optional()");
    expect(controller).toContain("summary: z.string().nullable().optional()");
    expect(controller).toContain("response: createResponseSchema, responseStatus: 201");

    const services = await readFile(join(root, "src/endpoints/blog-posts/blog-posts.services.ts"), "utf-8");
    expect(services).toContain('import { eq } from "drizzle-orm";');
    expect(services).toContain('import { blogPosts } from "#config/schema";');
    expect(services).toContain("db.select().from(blogPosts).orderBy(blogPosts.id).limit(query.limit).offset(query.offset)");
    expect(services).toContain("db.insert(blogPosts).values(body).returning()");
    expect(services).toContain("db.update(blogPosts).set({ ...body, updatedAt: new Date() }).where(eq(blogPosts.id, params.id)).returning()");
    expect(services).toContain("db.delete(blogPosts).where(eq(blogPosts.id, params.id)).returning()");

    const routes = await readFile(join(root, "src/endpoints/blog-posts/blog-posts.routes.ts"), "utf-8");
    expect(routes).toContain('blogPostsRoutes.get("/", controller.list);');
    expect(routes).toContain('blogPostsRoutes.delete("/:id", controller.remove);');

    const index = await readFile(join(root, "src/endpoints/index.ts"), "utf-8");
    expect(index).toContain('endpoints.route("/blog-posts", blogPostsRoutes);');
  });

  it("uses uuid params and string responses for numeric columns", async () => {
    const schemas = buildCrudSchemasForTable({
      identifier: "apiKeys",
      sqlName: "api_keys",
      columns: [
        { key: "id", type: "uuid", notNull: true, hasDefault: true, isPrimaryKey: true },
        { key: "label", type: "varchar", varcharLength: 60, notNull: true },
        { key: "amount", type: "numeric", notNull: true },
      ],
    });
    expect(schemas.idType).toBe("uuid");
    expect(schemas.params.fields[0]).toEqual({ name: "id", kind: "uuid" });
    expect(schemas.createBody.fields.map((f) => f.name)).toEqual(["label", "amount"]);
    expect(schemas.itemResponse.fields.find((field) => field.name === "amount")?.kind).toBe("string");

    expect(() =>
      buildCrudSchemasForTable({
        identifier: "usersRoles",
        sqlName: "users_roles",
        isJunction: true,
        columns: [{ key: "userId", type: "integer" }],
      })
    ).toThrow(/no "id" column/);
  });

  it("preserves Drizzle numeric modes and rejects bigint JSON responses", () => {
    const [numberModeTable] = parseSchemaTables(`
      import { numeric, pgTable, serial } from "drizzle-orm/pg-core";
      export const measurements = pgTable("measurements", {
        id: serial("id").primaryKey(),
        amount: numeric("amount", { mode: "number" }).notNull(),
      });
    `);
    const numberModeSchemas = buildCrudSchemasForTable(numberModeTable!);
    expect(numberModeSchemas.itemResponse.fields.find((field) => field.name === "amount")?.kind).toBe("number");

    expect(() =>
      buildCrudSchemasForTable({
        identifier: "measurements",
        sqlName: "measurements",
        columns: [
          { key: "id", type: "serial", notNull: true, isPrimaryKey: true },
          { key: "amount", type: "numeric", numericMode: "bigint", notNull: true },
        ],
      })
    ).toThrow(/amount \(numeric\)/);
  });

  it("requires non-generated primary keys in the create body", () => {
    const manualId = buildCrudSchemasForTable({
      identifier: "accounts",
      sqlName: "accounts",
      columns: [
        { key: "id", type: "integer", notNull: true, isPrimaryKey: true },
        { key: "email", type: "varchar", notNull: true },
      ],
    });
    expect(manualId.createBody.fields.map((field) => field.name)).toEqual(["id", "email"]);

    const [identityTable] = parseSchemaTables(`
      import { integer, pgTable, varchar } from "drizzle-orm/pg-core";
      export const accounts = pgTable("accounts", {
        id: integer("id").generatedAlwaysAsIdentity().primaryKey(),
        email: varchar("email").notNull(),
      });
    `);
    expect(identityTable!.columns[0]?.hasDefault).toBe(true);
    expect(buildCrudSchemasForTable(identityTable!).createBody.fields.map((field) => field.name)).toEqual(["email"]);
  });

  it("refuses to generate generic CRUD for the auth users table", async () => {
    const cwd = await makeTmpDir();
    const { root } = await generateProject(
      { projectName: ".", framework: "hono", language: "typescript", db: "neon", routes: [], copyEnv: false },
      cwd
    );
    await scaffoldAuth({}, root);

    await expect(scaffoldCrudFromTable("users", undefined, root)).rejects.toThrow(
      /disabled for the auth "users" table/
    );
    await expect(readFile(join(root, "src/endpoints/users/users.routes.ts"), "utf-8")).rejects.toThrow();
    expect(await readFile(join(root, "src/endpoints/index.ts"), "utf-8")).not.toContain('"/users"');
  });

  it("refuses CRUD generation when a column or id type cannot be represented", async () => {
    expect(() =>
      buildCrudSchemasForTable({
        identifier: "events",
        sqlName: "events",
        columns: [
          { key: "id", type: "serial", notNull: true, isPrimaryKey: true },
          { key: "metadata", type: "jsonb", notNull: true },
        ],
      })
    ).toThrow(/metadata \(jsonb\)/);

    expect(() =>
      buildCrudSchemasForTable({
        identifier: "legacyItems",
        sqlName: "legacy_items",
        columns: [
          { key: "id", type: "varchar", notNull: true, isPrimaryKey: true },
          { key: "label", type: "varchar", notNull: true },
        ],
      })
    ).toThrow(/unsupported id type "varchar"/);
  });

  it("keeps an unauthenticated project's CRUD routes and owner body fields public", async () => {
    const cwd = await makeTmpDir();
    const { root } = await generateProject(
      { projectName: ".", framework: "hono", language: "typescript", db: "neon", routes: [], copyEnv: false },
      cwd
    );
    await addTable(
      {
        name: "users",
        includeId: true,
        includeTimestamps: false,
        columns: [{ name: "email", type: "varchar", notNull: true, unique: true, defaultExpr: "" }],
      },
      root
    );
    await addTable(
      {
        name: "posts",
        includeId: true,
        includeTimestamps: false,
        columns: [
          { name: "title", type: "varchar", notNull: true, unique: false, defaultExpr: "" },
          { name: "authorId", type: "integer", notNull: true, unique: false, defaultExpr: "", references: "users" },
        ],
      },
      root
    );
    await scaffoldCrudFromTable("posts", undefined, root);

    const controller = await readFile(join(root, "src/endpoints/posts/posts.controller.ts"), "utf-8");
    const routes = await readFile(join(root, "src/endpoints/posts/posts.routes.ts"), "utf-8");
    const services = await readFile(join(root, "src/endpoints/posts/posts.services.ts"), "utf-8");
    expect(controller).toContain("authorId: z.int()");
    expect(controller).not.toContain("getSessionOwner");
    expect(routes).not.toContain("protect");
    expect(services).toContain("insert(posts).values(body)");
  });

  it("requires auth and scopes every CRUD query to the session owner when requested", async () => {
    const cwd = await makeTmpDir();
    const { root } = await generateProject(
      { projectName: ".", framework: "hono", language: "typescript", db: "neon", routes: [], copyEnv: false },
      cwd
    );
    await addTable(
      {
        name: "users",
        includeId: true,
        includeTimestamps: false,
        columns: [
          { name: "email", type: "varchar", notNull: true, unique: true, defaultExpr: "" },
          { name: "passwordHash", type: "text", notNull: true, unique: false, defaultExpr: "" },
        ],
      },
      root
    );
    await addTable(
      {
        name: "posts",
        includeId: true,
        includeTimestamps: false,
        columns: [
          { name: "title", type: "varchar", notNull: true, unique: false, defaultExpr: "" },
          { name: "authorId", type: "integer", notNull: true, unique: false, defaultExpr: "", references: "users" },
        ],
      },
      root
    );
    await expect(scaffoldCrudFromTable("posts", undefined, root, { ownerScoped: true })).rejects.toThrow(
      /requires the auth scaffold/
    );
    await scaffoldAuth({}, root);
    await scaffoldCrudFromTable("posts", undefined, root, { ownerScoped: true, ownerColumn: "authorId" });

    const routes = await readFile(join(root, "src/endpoints/posts/posts.routes.ts"), "utf-8");
    const controller = await readFile(join(root, "src/endpoints/posts/posts.controller.ts"), "utf-8");
    const services = await readFile(join(root, "src/endpoints/posts/posts.services.ts"), "utf-8");
    expect(routes).toContain('postsRoutes.get("/", protect, controller.list);');
    expect(routes).toContain('postsRoutes.get("/:id", protect, controller.getById);');
    expect(controller).toContain("service.list(query, getSessionOwner(c))");
    expect(controller).toContain("service.getById(params, getSessionOwner(c))");
    expect(controller).toContain("service.remove(params, getSessionOwner(c))");
    expect(services).toContain("where(and(eq(posts.authorId, owner.authorId)))");
    expect(services).toContain("and(eq(posts.id, params.id), eq(posts.authorId, owner.authorId))");
  });

  it.each([
    ["hono", false],
    ["express", false],
    ["hono", true],
    ["express", true],
  ] as const)(
    "guards CRUD and assigns session ownership on real %s requests (owner-scoped: %s)",
    async (framework, ownerScoped) => {
      const root = await scaffoldOwnerCrud(framework, ownerScoped);
      const secret = "crud-owner-test-secret";
      const previousSecret = process.env.JWT_SECRET;
      const previousCookieSecret = process.env.COOKIE_SECRET;
      process.env.JWT_SECRET = secret;
      process.env.COOKIE_SECRET = "crud-owner-cookie-test-secret";
      let closeServer: (() => Promise<void>) | undefined;

      try {
        const routesPath = join(root, "src/endpoints/posts/posts.routes.ts");
        const { postsRoutes } = await import(routesPath);
        const service = await import(join(root, "src/endpoints/posts/posts.services.ts"));
        let send: (path: string, method: string, body?: unknown, token?: string) => Promise<globalThis.Response>;

        if (framework === "hono") {
          const app = new Hono();
          postsRoutes.onError((err: unknown, c: BackonContext) => {
            const error = err as { statusCode?: number; code?: string; message?: string };
            const status = error.statusCode ?? 500;
            return new Response(JSON.stringify({
              error: { code: error.code ?? "internal_error", message: error.message ?? "Request failed" },
            }), { status, headers: { "content-type": "application/json" } });
          });
          app.route("/posts", postsRoutes);
          send = async (path, method, body, token) => {
            const headers = new Headers();
            if (body !== undefined) headers.set("content-type", "application/json");
            if (token) headers.set("authorization", `Bearer ${token}`);
            return await app.request(path, {
              method,
              headers,
              ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            });
          };
        } else {
          const app = createExpressApp({ validateResponses: "off" });
          app.use("/posts", postsRoutes);
          app.use((
            err: { statusCode?: number; code?: string; message?: string },
            _req: Request,
            res: Response,
            _next: NextFunction
          ) => {
            res.status(err.statusCode ?? 500).json({
              error: { code: err.code ?? "internal_error", message: err.message ?? "Request failed" },
            });
          });
          const server = app.listen(0);
          await new Promise<void>((resolve, reject) => {
            server.once("listening", resolve);
            server.once("error", reject);
          });
          const address = server.address();
          if (!address || typeof address === "string") throw new Error("Express test server did not bind a TCP port");
          const baseUrl = `http://127.0.0.1:${address.port}`;
          closeServer = () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
          send = async (path, method, body, token) => {
            const headers = new Headers();
            if (body !== undefined) headers.set("content-type", "application/json");
            if (token) headers.set("authorization", `Bearer ${token}`);
            return await fetch(baseUrl + path, {
              method,
              headers,
              ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            });
          };
        }

        for (const [method, path, body] of [
          ["POST", "/posts", { title: "new", authorId: 999 }],
          ["PUT", "/posts/1", { title: "edited", authorId: 999 }],
          ["DELETE", "/posts/1", undefined],
        ] as const) {
          const response = await send(path, method, body);
          expect(response.status).toBe(401);
        }

        expect((await send("/posts", "GET")).status).toBe(ownerScoped ? 401 : 200);
        expect((await send("/posts/1", "GET")).status).toBe(ownerScoped ? 401 : 200);

        const token = await signJwt({ sub: "42" }, { secret });
        if (ownerScoped) {
          expect((await send("/posts", "GET", undefined, token)).status).toBe(200);
          expect((await send("/posts/1", "GET", undefined, token)).status).toBe(200);
        }
        const createdResponse = await send("/posts", "POST", { title: "new", authorId: 999 }, token);
        expect(createdResponse.status).toBe(201);
        expect(await createdResponse.json()).toMatchObject({ title: "new", authorId: 42 });
        const updatedResponse = await send("/posts/1", "PUT", { title: "edited", authorId: 999 }, token);
        expect(updatedResponse.status).toBe(200);
        expect(await updatedResponse.json()).toMatchObject({ title: "updated", authorId: 42 });
        const expectedWrites = [
          ...(ownerScoped
            ? [
                { operation: "list", owner: { authorId: 42 } },
                { operation: "getById", owner: { authorId: 42 } },
              ]
            : []),
          { operation: "create", body: { title: "new" }, owner: { authorId: 42 } },
          { operation: "update", body: { title: "edited" }, owner: { authorId: 42 } },
        ];
        expect((await send("/posts/1", "DELETE", undefined, token)).status).toBe(200);
        expect(service.getWrites()).toEqual([
          ...expectedWrites,
          ...(ownerScoped ? [{ operation: "remove", owner: { authorId: 42 } }] : []),
        ]);
      } finally {
        if (closeServer) await closeServer();
        if (previousSecret === undefined) delete process.env.JWT_SECRET;
        else process.env.JWT_SECRET = previousSecret;
        if (previousCookieSecret === undefined) delete process.env.COOKIE_SECRET;
        else process.env.COOKIE_SECRET = previousCookieSecret;
      }
    },
    90_000
  );

  it("uses only the selected user reference as the session owner", async () => {
    const root = await scaffoldOwnerCrud("hono", true, true);
    const secret = "crud-owner-test-secret";
    const previousSecret = process.env.JWT_SECRET;
    const previousCookieSecret = process.env.COOKIE_SECRET;
    process.env.JWT_SECRET = secret;
    process.env.COOKIE_SECRET = "crud-owner-cookie-test-secret";
    try {
      const { postsRoutes } = await import(join(root, "src/endpoints/posts/posts.routes.ts"));
      const service = await import(join(root, "src/endpoints/posts/posts.services.ts"));
      const app = new Hono();
      postsRoutes.onError((err: unknown, c: BackonContext) => {
        const error = err as { statusCode?: number; code?: string; message?: string };
        return new Response(JSON.stringify({
          error: { code: error.code ?? "internal_error", message: error.message ?? "Request failed" },
        }), { status: error.statusCode ?? 500, headers: { "content-type": "application/json" } });
      });
      app.route("/posts", postsRoutes);
      const token = await signJwt({ sub: "42" }, { secret });
      const response = await app.request("/posts", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ title: "new", authorId: 999, reviewerId: 9 }),
      });

      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ title: "new", authorId: 42, reviewerId: 9 });
      expect(service.getWrites()).toEqual([
        { operation: "create", body: { title: "new", reviewerId: 9 }, owner: { authorId: 42 } },
      ]);
    } finally {
      if (previousSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = previousSecret;
      if (previousCookieSecret === undefined) delete process.env.COOKIE_SECRET;
      else process.env.COOKIE_SECRET = previousCookieSecret;
    }
  });
});
