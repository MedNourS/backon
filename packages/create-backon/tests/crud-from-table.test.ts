import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCrudSchemasForTable, scaffoldCrudFromTable } from "../src/crud-from-table";
import { generateProject } from "../src/generate";
import { addTable } from "../src/schema-edit";

const cleanupDirs: string[] = [];
afterEach(async () => {
  while (cleanupDirs.length) {
    const dir = cleanupDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTmpDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "create-backon-crud-table-test-"));
  cleanupDirs.push(dir);
  return dir;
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

  it("uses uuid params when the table primary key is uuid and refuses tables without an id column", async () => {
    const schemas = buildCrudSchemasForTable({
      identifier: "apiKeys",
      sqlName: "api_keys",
      columns: [
        { key: "id", type: "uuid", notNull: true, hasDefault: true, isPrimaryKey: true },
        { key: "label", type: "varchar", varcharLength: 60, notNull: true },
      ],
    });
    expect(schemas.idType).toBe("uuid");
    expect(schemas.params.fields[0]).toEqual({ name: "id", kind: "uuid" });
    expect(schemas.createBody.fields.map((f) => f.name)).toEqual(["label"]);

    expect(() =>
      buildCrudSchemasForTable({
        identifier: "usersRoles",
        sqlName: "users_roles",
        isJunction: true,
        columns: [{ key: "userId", type: "integer" }],
      })
    ).toThrow(/no "id" column/);
  });
});
