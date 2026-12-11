import { access, readFile, readdir } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";
import { Node, Project, SyntaxKind, type SourceFile } from "ts-morph";
import { detectProject } from "./detect";
import { parseMountedRoutes, readEndpointsIndex } from "./endpoints-index";
import { parseSchemaTables } from "./schema-edit";

export type DoctorIssueKind =
  | "dangling-mount"
  | "orphaned-folder"
  | "missing-file"
  | "auth-file"
  | "auth-route"
  | "auth-schema"
  | "auth-env"
  | "vercel-default-export"
  | "vercel-serve"
  | "vercel-config"
  | "vercel-env"
  | "vercel-import";

export interface DoctorIssue {
  kind: DoctorIssueKind;
  route: string;
  detail: string;
}

export interface DoctorResult {
  root: string;
  issues: DoctorIssue[];
  authStatus: AuthScaffoldStatus;
}

export interface AuthScaffoldStatus {
  detected: boolean;
  complete: boolean;
  mode: "cookie" | "bearer" | "unknown" | null;
  requiredEnv: string[];
}

const ROUTE_FILE_SUFFIXES = ["controller", "routes", "services"] as const;

interface DoctorSource {
  path: string;
  sourceFile: SourceFile;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

function envValue(contents: string, key: string): string | undefined {
  const match = contents.match(new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`, "m"));
  return match?.[1]?.trim().replace(/^(['"])(.*)\1$/, "$2");
}

async function addAuthIssues(
  root: string,
  ext: string,
  mounted: Set<string>,
  issues: DoctorIssue[]
): Promise<AuthScaffoldStatus> {
  const authRouteDir = join(root, "src/endpoints/auth");
  const middlewarePath = join(root, "src/middleware", `auth.middleware.${ext}`);
  const passwordPath = join(root, "src/lib", `password.${ext}`);
  const detected =
    (await exists(authRouteDir)) ||
    (await exists(middlewarePath)) ||
    (await exists(passwordPath));
  if (!detected) return { detected: false, complete: false, mode: null, requiredEnv: [] };

  const routeFiles = ["controller", "routes", "services"].map((suffix) =>
    join(authRouteDir, `auth.${suffix}.${ext}`)
  );
  const expectedFiles = [...routeFiles, middlewarePath, passwordPath];
  for (const path of expectedFiles) {
    if (!(await exists(path))) {
      issues.push({
        kind: "auth-file",
        route: "auth",
        detail: `${relative(root, path)} is missing; rerun the auth scaffold or restore the file.`,
      });
    }
  }

  if (!mounted.has("auth")) {
    issues.push({
      kind: "auth-route",
      route: "auth",
      detail: `src/endpoints/index.${ext} does not mount "/auth"; add the auth route to the endpoints index.`,
    });
  }

  const middlewareContents = await readFile(middlewarePath, "utf-8").catch((err) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  });
  const controllerContents = await readFile(routeFiles[0]!, "utf-8").catch((err) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  });
  const mode = middlewareContents.includes("cookieName") || /setSignedCookie|signCookieValue/.test(controllerContents)
    ? "cookie"
    : middlewareContents.includes("requireAuth")
      ? "bearer"
      : "unknown";
  if (mode === "unknown") {
    issues.push({
      kind: "auth-file",
      route: "auth",
      detail: `Could not identify cookie or bearer settings in ${relative(root, middlewarePath)}; restore the generated requireAuth configuration.`,
    });
  }
  const requiredEnv = mode === "bearer" ? ["JWT_SECRET"] : ["JWT_SECRET", "COOKIE_SECRET"];

  const schemaPath = join(root, "src/config", `schema.${ext}`);
  try {
    const schema = await readFile(schemaPath, "utf-8");
    const users = parseSchemaTables(schema).find((table) => table.identifier === "users");
    if (!users) {
      issues.push({
        kind: "auth-schema",
        route: "auth",
        detail: `src/config/schema.${ext} has no "users" table; add the auth users table before running migrations.`,
      });
    } else {
      for (const column of ["id", "email", "passwordHash", "name"]) {
        if (!users.columns.some((item) => item.key === column)) {
          issues.push({
            kind: "auth-schema",
            route: "auth",
            detail: `The users table has no "${column}" column; add it to src/config/schema.${ext} and run the database migration.`,
          });
        }
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      issues.push({
        kind: "auth-schema",
        route: "auth",
        detail: `Could not read src/config/schema.${ext}; restore a valid users table schema.`,
      });
    } else {
      issues.push({
        kind: "auth-schema",
        route: "auth",
        detail: `src/config/schema.${ext} is missing; restore the users table schema before running migrations.`,
      });
    }
  }

  const envExamplePath = join(root, ".env.example");
  const envExample = await readFile(envExamplePath, "utf-8").catch((err) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  });
  for (const name of requiredEnv) {
    if (!new RegExp(`^\\s*${name}\\s*=`, "m").test(envExample)) {
      issues.push({
        kind: "auth-env",
        route: "auth",
        detail: `.env.example does not define ${name}; add ${name}=... so deployments know which secret to configure.`,
      });
    }
  }

  const envPath = join(root, ".env");
  const envContents = await readFile(envPath, "utf-8").catch((err) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  });
  if (envContents !== undefined) {
    for (const name of requiredEnv) {
      const value = envValue(envContents, name);
      if (!value || value.startsWith("replace-with-")) {
        issues.push({
          kind: "auth-env",
          route: "auth",
          detail: `${name} is unset or still a scaffold placeholder in .env; replace it with a secret before running locally.`,
        });
      }
    }
  }

  return {
    detected: true,
    complete: !issues.some((issue) => issue.kind.startsWith("auth-")),
    mode,
    requiredEnv,
  };
}

async function readSources(projectRoot: string): Promise<DoctorSource[]> {
  const sourceRoot = join(projectRoot, "src");
  const project = new Project({
    useInMemoryFileSystem: true,
    compilerOptions: { allowJs: true, checkJs: false },
  });
  const sources: DoctorSource[] = [];

  async function visit(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true }).catch((err) => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    });
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(path);
      } else if (entry.isFile() && /\.(?:[cm]?js|tsx?)$/.test(entry.name)) {
        const contents = await readFile(path, "utf-8");
        sources.push({ path, sourceFile: project.createSourceFile(path, contents) });
      }
    }
  }

  await visit(sourceRoot);
  return sources;
}

function moduleSpecifiers(sourceFile: SourceFile): string[] {
  const specifiers = [
    ...sourceFile.getImportDeclarations().map((declaration) => declaration.getModuleSpecifierValue()),
    ...sourceFile
      .getExportDeclarations()
      .flatMap((declaration) => declaration.getModuleSpecifierValue() ?? []),
  ];
  for (const call of sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    if (call.getExpression().getKind() !== SyntaxKind.ImportKeyword) continue;
    const [argument] = call.getArguments();
    if (argument && Node.isStringLiteral(argument)) specifiers.push(argument.getLiteralValue());
  }
  return specifiers;
}

async function moduleExists(importer: string, specifier: string): Promise<boolean> {
  const base = resolve(importer, "..", specifier);
  const extension = extname(base);
  const hasModuleExtension = /\.(?:[cm]?js|tsx?|json)$/.test(base);
  const substitutions =
    extension === ".js"
      ? [base.slice(0, -3) + ".ts", base.slice(0, -3) + ".tsx", base.slice(0, -3) + ".d.ts"]
      : extension === ".mjs"
        ? [base.slice(0, -4) + ".mts"]
        : extension === ".cjs"
          ? [base.slice(0, -4) + ".cts"]
          : [];
  const candidates = hasModuleExtension
    ? [base, ...substitutions]
    : [
        base,
        ...[".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".json"].map((suffix) => `${base}${suffix}`),
        ...[".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".json"].map((suffix) => join(base, `index${suffix}`)),
      ];
  for (const candidate of candidates) {
    if (await exists(candidate)) return true;
  }
  return false;
}

function vercelProjectDetected(vercelConfigExists: boolean, appSource: SourceFile | undefined): boolean {
  if (vercelConfigExists) return true;
  if (!appSource) return false;
  if (/\bexport\s+default\s+app\b/.test(appSource.getFullText())) return true;
  return appSource.getImportDeclarations().some(
    (declaration) =>
      !declaration.getImportClause() &&
      ["hono", "express"].includes(declaration.getModuleSpecifierValue())
  );
}

function envNamesFromSource(sourceFile: SourceFile): Set<string> {
  const names = new Set<string>();
  for (const property of sourceFile.getDescendantsOfKind(SyntaxKind.PropertyAccessExpression)) {
    if (property.getExpression().getText() === "process.env") names.add(property.getName());
  }
  for (const call of sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    if (!Node.isIdentifier(call.getExpression()) || call.getExpression().getText() !== "requireEnv") continue;
    const schema = call.getArguments()[0];
    if (!schema || !Node.isCallExpression(schema)) continue;
    const schemaExpression = schema.getExpression();
    if (!Node.isPropertyAccessExpression(schemaExpression) || schemaExpression.getName() !== "object") continue;
    const [object] = schema.getArguments();
    if (!object || !Node.isObjectLiteralExpression(object)) continue;
    for (const property of object.getProperties()) {
      if (Node.isPropertyAssignment(property)) names.add(property.getName());
    }
  }
  return names;
}

async function addVercelIssues(root: string, ext: string, issues: DoctorIssue[]): Promise<void> {
  const appPath = join(root, "src", `app.${ext}`);
  const appContents = await readFile(appPath, "utf-8").catch((err) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  });
  const project = new Project({
    useInMemoryFileSystem: true,
    compilerOptions: { allowJs: true, checkJs: false },
  });
  const appSource = appContents ? project.createSourceFile(appPath, appContents) : undefined;
  const vercelConfigExists = await exists(join(root, "vercel.json"));
  if (!vercelProjectDetected(vercelConfigExists, appSource)) return;

  const app = `src/app.${ext}`;
  if (!appSource || !/\bexport\s+default\s+app\b/.test(appContents)) {
    issues.push({
      kind: "vercel-default-export",
      route: "vercel",
      detail: `${app} must default-export the app for Vercel (add \`export default app;\`).`,
    });
  }
  if (appSource?.getDescendantsOfKind(SyntaxKind.CallExpression).some((call) => {
    const expression = call.getExpression();
    return Node.isIdentifier(expression) && expression.getText() === "serve";
  })) {
    issues.push({
      kind: "vercel-serve",
      route: "vercel",
      detail: `${app} calls serve(); remove that call because Vercel invokes the exported app directly.`,
    });
  }
  if (!vercelConfigExists) {
    issues.push({
      kind: "vercel-config",
      route: "vercel",
      detail: "vercel.json is missing; restore it with the Vercel framework and Bun runtime settings.",
    });
  }

  const sources = await readSources(root);
  let envExample = "";
  try {
    envExample = await readFile(join(root, ".env.example"), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const documentedEnv = new Set(
    [...envExample.matchAll(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)].map((match) => match[1]!)
  );
  for (const source of sources) {
    const sourcePath = relative(root, source.path);
    for (const name of envNamesFromSource(source.sourceFile)) {
      if (!documentedEnv.has(name)) {
        issues.push({
          kind: "vercel-env",
          route: "vercel",
          detail: `${sourcePath} reads ${name}, but .env.example does not define it; add ${name}=... there.`,
        });
      }
    }
  }

  let packageJson: { imports?: Record<string, unknown> } = {};
  try {
    packageJson = JSON.parse(await readFile(join(root, "package.json"), "utf-8")) as typeof packageJson;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const configTarget = packageJson.imports?.["#config/*"];
  for (const source of sources) {
    const sourcePath = relative(root, source.path);
    for (const specifier of moduleSpecifiers(source.sourceFile)) {
      if (specifier.startsWith("./") || specifier.startsWith("../")) {
        if (!(await moduleExists(source.path, specifier))) {
          issues.push({
            kind: "vercel-import",
            route: "vercel",
            detail: `${sourcePath} imports "${specifier}", but the target file does not exist; correct the relative import.`,
          });
        }
      } else if (specifier.startsWith("#config/")) {
        if (typeof configTarget !== "string" || !configTarget.includes("*")) {
          issues.push({
            kind: "vercel-import",
            route: "vercel",
            detail: `${sourcePath} imports "${specifier}", but package.json has no "#config/*" import mapping; restore the mapping to src/config.`,
          });
          continue;
        }
        const target = configTarget.replace("*", specifier.slice("#config/".length));
        if (!(await moduleExists(join(root, "package.json"), target))) {
          issues.push({
            kind: "vercel-import",
            route: "vercel",
            detail: `${sourcePath} imports "${specifier}", but package.json maps it to missing "${target}"; correct the import mapping or add the target file.`,
          });
        }
      }
    }
  }
}

/**
 * Checks src/endpoints/ for drift between what's on disk and what
 * index.<ext> actually mounts — the kind of thing that creeps in from
 * hand-editing index.ts, an interrupted addRoute()/removeRoute(), or
 * copy-pasting a route folder without wiring it up. Read-only; reports
 * issues, doesn't fix them.
 */
export async function runDoctor(cwd: string = process.cwd()): Promise<DoctorResult> {
  const { root, ext } = await detectProject(cwd);
  const endpointsDir = join(root, "src/endpoints");
  const { contents } = await readEndpointsIndex(root, ext);
  const mounted = new Set(parseMountedRoutes(contents));

  const dirents = await readdir(endpointsDir, { withFileTypes: true }).catch((err) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  });
  const folders = dirents.filter((d) => d.isDirectory()).map((d) => d.name);
  const folderSet = new Set(folders);

  const issues: DoctorIssue[] = [];

  for (const route of mounted) {
    if (!folderSet.has(route)) {
      issues.push({
        kind: "dangling-mount",
        route,
        detail: `index.${ext} mounts "/${route}" but src/endpoints/${route}/ doesn't exist.`,
      });
    }
  }

  for (const route of folders) {
    if (!mounted.has(route)) {
      issues.push({
        kind: "orphaned-folder",
        route,
        detail: `src/endpoints/${route}/ exists but isn't mounted in index.${ext}.`,
      });
    }

    for (const suffix of ROUTE_FILE_SUFFIXES) {
      if (route === "auth") continue;
      const filePath = join(endpointsDir, route, `${route}.${suffix}.${ext}`);
      try {
        await access(filePath);
      } catch {
        issues.push({ kind: "missing-file", route, detail: `${filePath} is missing.` });
      }
    }
  }

  const authStatus = await addAuthIssues(root, ext, mounted, issues);
  await addVercelIssues(root, ext, issues);

  return { root, issues, authStatus };
}
