import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { previewAuthScaffold, scaffoldAuth, type AuthMode } from "../src/auth-scaffold";
import { scaffoldCrudFromTable } from "../src/crud-from-table";
import { generateProject } from "../src/generate";
import { addTable } from "../src/schema-edit";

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

  it("writes shared auth middleware and imports it from auth.routes", async () => {
    const root = await scaffoldFullProject("hono", "cookie");
    const middleware = await readFile(join(root, "src/middleware/auth.middleware.ts"), "utf-8");
    const routes = await readFile(join(root, "src/endpoints/auth/auth.routes.ts"), "utf-8");

    expect(middleware).toContain('export const protect = requireAuth({');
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
