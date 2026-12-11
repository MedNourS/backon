import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { addRoute } from "./add-route";
import { detectDbStatus } from "./db-status";
import { detectProject, type DetectedProject } from "./detect";
import { parseMountedRoutes, readEndpointsIndex } from "./endpoints-index";
import { addColumn, addTable, parseSchemaTables, type ParsedTable } from "./schema-edit";
import { renderSchemaDeclaration } from "./schema-spec";

export type AuthMode = "cookie" | "bearer";

export interface AuthScaffoldOptions {
  mode?: AuthMode;
}

export interface AuthScaffoldResult {
  root: string;
  mode: AuthMode;
  filesWritten: string[];
  tableCreated: boolean;
}

function validateExistingUsersTable(users: ParsedTable | undefined): void {
  if (!users) return;

  const id = users.columns.find((column) => column.key === "id");
  if (!id || !["serial", "integer"].includes(id.type ?? "") || !id.isPrimaryKey) {
    throw new Error('The existing users table must have an integer or serial primary key named "id" for this auth scaffold.');
  }
  const email = users.columns.find((column) => column.key === "email");
  if (!email || !["varchar", "text"].includes(email.type ?? "") || !email.notNull) {
    throw new Error(
      'The existing users table needs a NOT NULL text or varchar "email" column. Add it and backfill existing rows before scaffolding auth.'
    );
  }
  if (!email.isUnique) {
    throw new Error('The existing users table "email" column must have a unique constraint before scaffolding auth.');
  }
  const passwordHash = users.columns.find((column) => column.key === "passwordHash");
  if (!passwordHash || !["varchar", "text"].includes(passwordHash.type ?? "") || !passwordHash.notNull) {
    throw new Error(
      'The existing users table needs a NOT NULL text or varchar "passwordHash" column. Add it and backfill existing rows before scaffolding auth.'
    );
  }
  const name = users.columns.find((column) => column.key === "name");
  if (name && !["varchar", "text"].includes(name.type ?? "")) {
    throw new Error('The existing users table "name" column must use text or varchar.');
  }
  if (name?.notNull) {
    throw new Error('The existing users table "name" column must allow null because registration makes name optional.');
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

async function assertAuthRouteAvailable(project: DetectedProject): Promise<void> {
  const routeDir = join(project.root, "src/endpoints/auth");
  if (await fileExists(routeDir)) throw new Error("src/endpoints/auth already exists.");
  const index = await readEndpointsIndex(project.root, project.ext);
  if (parseMountedRoutes(index.contents).includes("auth")) {
    throw new Error(`"auth" is already mounted in ${index.path}.`);
  }
}

async function ensureEnvVars(root: string, vars: Array<[string, string]>): Promise<string[]> {
  const path = join(root, ".env.example");
  let contents: string;
  try {
    contents = await readFile(path, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    contents = "";
  }

  const toAppend = vars
    .filter(([key]) => !new RegExp(`^\\s*${key}\\s*=`, "m").test(contents))
    .map(([key, placeholder]) => `${key}=${placeholder}`);
  if (toAppend.length === 0) return [];

  const prefix = contents.length > 0 && !contents.endsWith("\n") ? "\n" : "";
  await writeFile(path, `${contents}${prefix}${toAppend.join("\n")}\n`);
  return [path];
}

export async function previewAuthScaffold(mode: AuthMode, cwd: string = process.cwd()): Promise<string> {
  const status = await detectDbStatus(cwd);
  if (status.driver !== "neon" && status.driver !== "postgres") {
    throw new Error(`Auth scaffolding requires a "neon" or "postgres" db driver (current: "${status.driver}").`);
  }

  const project = await detectProject(cwd);
  const schemaPath = join(project.root, "src/config", `schema.${project.ext}`);
  const schema = await readFile(schemaPath, "utf-8");
  const users = parseSchemaTables(schema).find((table) => table.identifier === "users");
  validateExistingUsersTable(users);
  const missingColumns = users
    ? ["name"].filter((column) => !users.columns.some((item) => item.key === column))
    : [];
  const schemaChange = !users
    ? "create the users table"
    : missingColumns.length > 0
      ? `add missing users columns: ${missingColumns.join(", ")}`
      : "reuse the existing users table";
  const passwordPath = join(project.root, "src/lib", `password.${project.ext}`);
  const envVars = mode === "cookie" ? ["JWT_SECRET", "COOKIE_SECRET"] : ["JWT_SECRET"];
  const envExample = await readFile(join(project.root, ".env.example"), "utf-8").catch((err) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  });
  const envExampleNeedsUpdate = envVars.some((name) => !new RegExp(`^\\s*${name}\\s*=`, "m").test(envExample));
  const paths = [
    `SCHEMA  src/config/schema.${project.ext} — ${schemaChange}`,
    `UPDATE  src/endpoints/index.${project.ext} — mount /auth`,
    `CREATE  src/endpoints/auth/auth.controller.${project.ext}`,
    `CREATE  src/endpoints/auth/auth.routes.${project.ext}`,
    `CREATE  src/endpoints/auth/auth.services.${project.ext}`,
    `CREATE  src/middleware/auth.middleware.${project.ext} — export protect`,
    `${(await fileExists(passwordPath)) ? "KEEP  " : "CREATE"}  src/lib/password.${project.ext} — scrypt helper`,
    `${envExampleNeedsUpdate ? "UPDATE" : "KEEP  "}  .env.example — document authentication secrets`,
  ];

  return [
    `Preview: ${mode} authentication`,
    "",
    ...paths,
    "",
    `Configure ${envVars.join(" and ")} in .env or your deployment environment.`,
    "Login and registration are limited to 10 attempts per minute per forwarded client address; deploy behind a proxy that overwrites forwarding headers.",
    "After scaffolding, run: bun run db:generate && bun run db:migrate",
    ...(mode === "cookie"
      ? ["Fronton: use create-fronton --auth with the same-origin /api proxy."]
      : ["Fronton --auth uses cookies; choose cookie mode for the generated browser auth flow."]),
  ].join("\n");
}

function renderPasswordHelper(language: "typescript" | "javascript"): string {
  if (language === "javascript") {
    return `import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(scrypt);
const KEY_LENGTH = 64;

export async function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  const derived = await scryptAsync(password, salt, KEY_LENGTH);
  return \`\${salt}:\${Buffer.from(derived).toString("hex")}\`;
}

export async function verifyPassword(password, stored) {
  const [salt, expectedHex] = stored.split(":");
  if (!salt || !expectedHex) return false;
  const derived = Buffer.from(await scryptAsync(password, salt, KEY_LENGTH));
  const expected = Buffer.from(expectedHex, "hex");
  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected);
}
`;
  }

  return `import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(scrypt);
const KEY_LENGTH = 64;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString("hex");
  const derived = (await scryptAsync(password, salt, KEY_LENGTH)) as Buffer;
  return \`\${salt}:\${derived.toString("hex")}\`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, expectedHex] = stored.split(":");
  if (!salt || !expectedHex) return false;
  const derived = (await scryptAsync(password, salt, KEY_LENGTH)) as Buffer;
  const expected = Buffer.from(expectedHex, "hex");
  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected);
}
`;
}

function renderAuthController(project: DetectedProject, mode: AuthMode): string {
  const backonImport = project.framework === "express" ? "@mednours/backon/express" : "@mednours/backon";
  const isExpress = project.framework === "express";

  const registerBody = renderSchemaDeclaration(
    "registerBodySchema",
    {
      fields: [
        { name: "email", kind: "email", lowercase: true, trim: true },
        { name: "password", kind: "string", min: 8, max: 128 },
        { name: "name", kind: "string", trim: true, min: 1, max: 120, optional: true },
      ],
    },
    "body"
  );
  const loginBody = renderSchemaDeclaration(
    "loginBodySchema",
    {
      fields: [
        { name: "email", kind: "email", lowercase: true, trim: true },
        { name: "password", kind: "string", min: 1 },
      ],
    },
    "body"
  );
  const userField = {
    name: "user",
    kind: "object" as const,
    fields: [
      { name: "id", kind: "int" as const },
      { name: "email", kind: "email" as const },
      { name: "name", kind: "string" as const, nullable: true },
    ],
  };
  const authResponse = renderSchemaDeclaration(
    "authResponseSchema",
    {
      fields: mode === "bearer" ? [userField, { name: "token", kind: "string" }] : [userField],
    },
    "response"
  );
  const meResponse = renderSchemaDeclaration("meResponseSchema", { fields: [userField] }, "response");
  const logoutResponse = renderSchemaDeclaration(
    "logoutResponseSchema",
    { fields: [{ name: "ok", kind: "boolean" }] },
    "response"
  );

  const honoCookieImport = !isExpress && mode === "cookie" ? ", deleteCookie, setSignedCookie" : "";
  const nodeCryptoImport = isExpress && mode === "cookie" ? 'import { createHmac } from "node:crypto";\n' : "";
  const envHelper =
    mode === "cookie"
      ? `function getJwtSecret() {\n  const s = process.env.JWT_SECRET;\n  if (!s || s.startsWith("replace-with-")) throw new AppError(500, "missing_env", "JWT_SECRET is not configured with a real secret");\n  return s;\n}\nfunction getCookieSecret() {\n  const s = process.env.COOKIE_SECRET;\n  if (!s || s.startsWith("replace-with-")) throw new AppError(500, "missing_env", "COOKIE_SECRET is not configured with a real secret");\n  return s;\n}`
      : `function getJwtSecret() {\n  const s = process.env.JWT_SECRET;\n  if (!s || s.startsWith("replace-with-")) throw new AppError(500, "missing_env", "JWT_SECRET is not configured with a real secret");\n  return s;\n}`;

  const expressCookieHelpers =
    isExpress && mode === "cookie"
      ? `\nfunction signCookieValue(value${project.language === "typescript" ? ": string" : ""}, secret${project.language === "typescript" ? ": string" : ""}) {\n  const sig = createHmac("sha256", secret).update(value).digest("base64");\n  return \`\${value}.\${sig}\`;\n}\n`
      : "";

  const setAuthCookie =
    mode === "cookie"
      ? isExpress
        ? `  c.raw.res.cookie("authToken", signCookieValue(token, cookieSecret), {\n    httpOnly: true,\n    sameSite: "lax",\n    secure: process.env.NODE_ENV === "production",\n    path: "/",\n    maxAge: 7 * 24 * 60 * 60 * 1000,\n  });`
        : `  await setSignedCookie(c, "authToken", token, cookieSecret, {\n    httpOnly: true,\n    sameSite: "Lax",\n    secure: process.env.NODE_ENV === "production",\n    path: "/",\n    maxAge: 7 * 24 * 60 * 60,\n  });`
      : "";

  const clearAuthCookie =
    mode === "cookie"
      ? isExpress
        ? `  c.raw.res.clearCookie("authToken", { path: "/" });`
        : `  deleteCookie(c, "authToken", { path: "/" });`
      : "";

  const payloadExpr = mode === "bearer" ? "{ user, token }" : "{ user }";
  const authRead = project.language === "typescript" ? '(c.get("auth") as { sub?: string } | undefined)?.sub' : 'c.get("auth")?.sub';
  const validateSecrets = [
    "    const jwtSecret = getJwtSecret();",
    ...(mode === "cookie" ? ["    const cookieSecret = getCookieSecret();"] : []),
  ];

  return [
    `${nodeCryptoImport}import { z } from "zod";`,
    `import { AppError, defineRoute, signJwt${honoCookieImport} } from "${backonImport}";`,
    'import * as service from "./auth.services";',
    "",
    envHelper,
    expressCookieHelpers,
    registerBody,
    authResponse,
    "export const registerResponseSchema = authResponseSchema;",
    "export const register = defineRoute(",
    "  { body: registerBodySchema, response: registerResponseSchema, responseStatus: 201 },",
    "  async (c, { body }) => {",
    ...validateSecrets,
    "    const user = await service.register(body);",
    "    const token = await signJwt({ sub: String(user.id), email: user.email }, { secret: jwtSecret });",
    ...(setAuthCookie ? [setAuthCookie] : []),
    `    return c.json(${payloadExpr}, 201);`,
    "  }",
    ");",
    "",
    loginBody,
    "export const loginResponseSchema = authResponseSchema;",
    "export const login = defineRoute(",
    "  { body: loginBodySchema, response: loginResponseSchema },",
    "  async (c, { body }) => {",
    ...validateSecrets,
    "    const user = await service.login(body);",
    "    const token = await signJwt({ sub: String(user.id), email: user.email }, { secret: jwtSecret });",
    ...(setAuthCookie ? [setAuthCookie] : []),
    `    return c.json(${payloadExpr});`,
    "  }",
    ");",
    "",
    logoutResponse,
    "export const logout = defineRoute({ response: logoutResponseSchema }, async (c) => {",
    ...(clearAuthCookie ? [clearAuthCookie] : []),
    "  return c.json({ ok: true });",
    "});",
    "",
    meResponse,
    "export const me = defineRoute({ response: meResponseSchema }, async (c) => {",
    `  const sub = ${authRead};`,
    "  const userId = Number(sub);",
    '  if (!sub || !Number.isInteger(userId)) throw new AppError(401, "unauthorized", "Invalid session");',
    "  const user = await service.getUserById(userId);",
    "  return c.json({ user });",
    "});",
    "",
  ].join("\n");
}

function renderAuthRoutes(project: DetectedProject, mode: AuthMode): string {
  const isExpress = project.framework === "express";
  const backonImport = isExpress ? "@mednours/backon/express" : "@mednours/backon";

  const rateLimits = [
    `const loginLimiter = rateLimit({ windowMs: 60_000, max: 10, trustProxy: true });`,
    `const registerLimiter = rateLimit({ windowMs: 60_000, max: 10, trustProxy: true });`,
  ];

  if (isExpress) {
    return [
      `import { rateLimit, Router } from "${backonImport}";`,
      'import * as controller from "./auth.controller";',
      'import { protect } from "../../middleware/auth.middleware";',
      "",
      "export const authRoutes = Router();",
      "",
      ...rateLimits,
      "",
      'authRoutes.post("/register", registerLimiter, controller.register);',
      'authRoutes.post("/login", loginLimiter, controller.login);',
      'authRoutes.post("/logout", controller.logout);',
      'authRoutes.get("/me", protect, controller.me);',
      "",
    ].join("\n");
  }

  const honoType = project.language === "typescript" ? "new Hono<Env>()" : "new Hono()";
  const typeImport = project.language === "typescript" ? ", type Env" : "";

  return [
    `import { Hono, rateLimit${typeImport} } from "${backonImport}";`,
    'import * as controller from "./auth.controller";',
    'import { protect } from "../../middleware/auth.middleware";',
    "",
    `export const authRoutes = ${honoType};`,
    "",
    ...rateLimits,
    "",
    'authRoutes.post("/register", registerLimiter, controller.register);',
    'authRoutes.post("/login", loginLimiter, controller.login);',
    'authRoutes.post("/logout", controller.logout);',
    'authRoutes.get("/me", protect, controller.me);',
    "",
  ].join("\n");
}

function renderAuthMiddleware(project: DetectedProject, mode: AuthMode): string {
  const backonImport = project.framework === "express" ? "@mednours/backon/express" : "@mednours/backon";
  const options =
    mode === "cookie"
      ? `{\n  secret,\n  cookieName: "authToken",\n  cookieSecret,\n}`
      : `{ secret }`;
  const authImports = "AppError, requireAuth";
  const validation =
    mode === "cookie"
      ? `  const cookieSecret = process.env.COOKIE_SECRET;\n  if (!cookieSecret || cookieSecret.startsWith("replace-with-")) {\n    ${project.framework === "express" ? 'next(new AppError(500, "missing_env", "COOKIE_SECRET is not configured with a real secret"));' : 'throw new AppError(500, "missing_env", "COOKIE_SECRET is not configured with a real secret");'}\n    return;\n  }\n`
      : "";

  if (project.framework === "express") {
    return `import { ${authImports} } from "${backonImport}";

export ${
      project.language === "typescript"
        ? "const protect: ReturnType<typeof requireAuth> = async (req, res, next) => {"
        : "async function protect(req, res, next) {"
    }
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.startsWith("replace-with-")) {
    next(new AppError(500, "missing_env", "JWT_SECRET is not configured with a real secret"));
    return;
  }
${validation}  return requireAuth(${options})(req, res, next);
}
${project.language === "typescript" ? "" : "export { protect };"}
`;
  }

  return `import { ${authImports} } from "${backonImport}";

export ${
    project.language === "typescript"
      ? "const protect: ReturnType<typeof requireAuth> = async (c, next) => {"
      : "async function protect(c, next) {"
  }
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.startsWith("replace-with-")) {
    throw new AppError(500, "missing_env", "JWT_SECRET is not configured with a real secret");
  }
${validation}  return requireAuth(${options})(c, next);
}
${project.language === "typescript" ? "" : "export { protect };"}
`;
}

function renderAuthServices(project: DetectedProject): string {
  const backonImport = project.framework === "express" ? "@mednours/backon/express" : "@mednours/backon";
  const isTs = project.language === "typescript";
  const p = (name: string, schema: string) => (isTs ? `${name}: z.infer<typeof ${schema}>` : name);

  return [
    'import { eq } from "drizzle-orm";',
    `import { AppError } from "${backonImport}";`,
    'import { db } from "#config/db";',
    'import { users } from "#config/schema";',
    'import { hashPassword, verifyPassword } from "../../lib/password";',
    ...(isTs
      ? [
          'import type { z } from "zod";',
          'import type { loginBodySchema, registerBodySchema } from "./auth.controller";',
        ]
      : []),
    "",
    "// A well-formed hash that no password matches. Verifying against it when an email isn't",
    "// registered makes that case take as long as a wrong password, so how long login takes",
    "// can't be used to find out which emails have accounts.",
    'const UNKNOWN_USER_HASH = "0".repeat(32) + ":" + "0".repeat(128);',
    "",
    `export async function register(${p("body", "registerBodySchema")}) {`,
    "  const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, body.email));",
    '  if (existing) throw new AppError(409, "email_taken", "An account with that email already exists");',
    "",
    "  const passwordHash = await hashPassword(body.password);",
    "  const [created] = await db",
    "    .insert(users)",
    "    .values({ email: body.email, passwordHash, name: body.name ?? null })",
    "    .returning({ id: users.id, email: users.email, name: users.name });",
    "  return created!;",
    "}",
    "",
    `export async function login(${p("body", "loginBodySchema")}) {`,
    "  const [user] = await db",
    "    .select({ id: users.id, email: users.email, name: users.name, passwordHash: users.passwordHash })",
    "    .from(users)",
    "    .where(eq(users.email, body.email));",
    "  const passwordMatches = await verifyPassword(body.password, user?.passwordHash ?? UNKNOWN_USER_HASH);",
    "  if (!user || !passwordMatches) {",
    '    throw new AppError(401, "invalid_credentials", "Invalid email or password");',
    "  }",
    "  return { id: user.id, email: user.email, name: user.name };",
    "}",
    "",
    `export async function getUserById(id${isTs ? ": number" : ""}) {`,
    "  const [user] = await db",
    "    .select({ id: users.id, email: users.email, name: users.name })",
    "    .from(users)",
    "    .where(eq(users.id, id));",
    '  if (!user) throw new AppError(401, "unauthorized", "User not found");',
    "  return user;",
    "}",
    "",
  ].join("\n");
}

/** Scaffolds `/auth` (`register`, `login`, `logout`, `me`), `users` table, `scrypt` password helper, and env vars. */
export async function scaffoldAuth(
  options: AuthScaffoldOptions = {},
  cwd: string = process.cwd()
): Promise<AuthScaffoldResult> {
  const mode: AuthMode = options.mode ?? "cookie";
  const status = await detectDbStatus(cwd);
  if (status.driver !== "neon" && status.driver !== "postgres") {
    throw new Error(`Auth scaffolding requires a "neon" or "postgres" db driver (current: "${status.driver}").`);
  }

  const project = await detectProject(cwd);
  const schemaPath = join(project.root, "src/config", `schema.${project.ext}`);
  const schemaContents = await readFile(schemaPath, "utf-8");
  const tables = parseSchemaTables(schemaContents);
  const existingUsers = tables.find((t) => t.identifier === "users");
  validateExistingUsersTable(existingUsers);
  await assertAuthRouteAvailable(project);

  let tableCreated = false;
  if (!existingUsers) {
    await addTable(
      {
        name: "users",
        includeId: true,
        includeTimestamps: true,
        columns: [
          { name: "email", type: "varchar", varcharLength: 255, notNull: true, unique: true, defaultExpr: "" },
          { name: "passwordHash", type: "text", notNull: true, unique: false, defaultExpr: "" },
          { name: "name", type: "varchar", varcharLength: 120, notNull: false, unique: false, defaultExpr: "" },
        ],
      },
      project.root
    );
    tableCreated = true;
  } else {
    if (!existingUsers.columns.some((c) => c.key === "name")) {
      await addColumn(
        "users",
        { name: "name", type: "varchar", varcharLength: 120, notNull: false, unique: false, defaultExpr: "" },
        project.root
      );
    }
  }

  await addRoute("auth", project.root);

  const passwordPath = join(project.root, "src/lib", `password.${project.ext}`);
  await mkdir(dirname(passwordPath), { recursive: true });
  let writePassword = true;
  try {
    await access(passwordPath);
    writePassword = false;
  } catch {
    writePassword = true;
  }

  const routeDir = join(project.root, "src/endpoints/auth");
  const controllerPath = join(routeDir, `auth.controller.${project.ext}`);
  const routesPath = join(routeDir, `auth.routes.${project.ext}`);
  const servicesPath = join(routeDir, `auth.services.${project.ext}`);
  const middlewarePath = join(project.root, "src/middleware", `auth.middleware.${project.ext}`);
  await mkdir(dirname(middlewarePath), { recursive: true });

  const writes: Array<Promise<void>> = [
    writeFile(controllerPath, renderAuthController(project, mode)),
    writeFile(routesPath, renderAuthRoutes(project, mode)),
    writeFile(servicesPath, renderAuthServices(project)),
    writeFile(middlewarePath, renderAuthMiddleware(project, mode)),
  ];
  const filesWritten = [controllerPath, routesPath, servicesPath, middlewarePath];
  if (writePassword) {
    writes.push(writeFile(passwordPath, renderPasswordHelper(project.language)));
    filesWritten.push(passwordPath);
  }
  await Promise.all(writes);

  const envVars: Array<[string, string]> = [["JWT_SECRET", "replace-with-a-random-32-char-secret"]];
  if (mode === "cookie") envVars.push(["COOKIE_SECRET", "replace-with-a-random-cookie-secret"]);
  const envTouched = await ensureEnvVars(project.root, envVars);
  filesWritten.push(...envTouched);

  return { root: project.root, mode, filesWritten, tableCreated };
}
