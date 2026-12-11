import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { addRoute } from "./add-route";
import { detectDbStatus } from "./db-status";
import { detectProject, type DetectedProject } from "./detect";
import { toKebabCase } from "./prompts";
import { parseSchemaTables, type ParsedColumn, type ParsedTable } from "./schema-edit";
import { renderSchemaDeclaration, type FieldSpec, type ObjectSpec } from "./schema-spec";
import { tableIdentifier } from "./templates/schema";
import { camelCase } from "./templates/route";

export interface CrudFromTableResult {
  route: string;
  table: string;
  root: string;
  filesWritten: string[];
}

export interface CrudFromTableOptions {
  ownerScoped?: boolean;
  ownerColumn?: string;
}

export interface TableCrudSchemas {
  idType: "int" | "uuid";
  params: ObjectSpec;
  listQuery: ObjectSpec;
  createBody: ObjectSpec;
  updateBody: ObjectSpec;
  itemResponse: ObjectSpec;
  listResponse: ObjectSpec;
}

function columnToFieldSpec(col: ParsedColumn, ctx: "body" | "response", forceOptional = false): FieldSpec | null {
  const nullable = !col.notNull && !col.isPrimaryKey;
  const optional = forceOptional || (ctx === "body" && (nullable || Boolean(col.hasDefault)));

  const base = (): Omit<FieldSpec, "name" | "kind"> => ({
    ...(optional ? { optional: true } : {}),
    ...(nullable ? { nullable: true } : {}),
  });

  switch (col.type) {
    case "serial":
    case "integer":
      return { name: col.key, kind: "int", ...base() };
    case "real":
      return { name: col.key, kind: "number", ...base() };
    case "numeric":
      return col.numericMode === "number"
        ? { name: col.key, kind: "number", ...base() }
        : col.numericMode === "bigint"
          ? null
          : { name: col.key, kind: "string", ...base() };
    case "boolean":
      return { name: col.key, kind: "boolean", ...base() };
    case "timestamp":
      return { name: col.key, kind: "datetime", ...base() };
    case "date":
      return { name: col.key, kind: "date", ...base() };
    case "uuid":
      return { name: col.key, kind: "uuid", ...base() };
    case "varchar":
      return {
        name: col.key,
        kind: "string",
        ...(col.varcharLength ? { max: col.varcharLength } : {}),
        ...base(),
      };
    case "text":
      return { name: col.key, kind: "string", ...base() };
    default:
      return null;
  }
}

/** Derives Zod ObjectSpecs (`params`, `listQuery`, `createBody`, `updateBody`, `response`) from a parsed Drizzle table. */
export function buildCrudSchemasForTable(table: ParsedTable, excludedBodyFields: string[] = []): TableCrudSchemas {
  const idCol = table.columns.find((c) => c.key === "id");
  if (!idCol) {
    throw new Error(`Table "${table.identifier}" has no "id" column — CRUD generation requires a single-column id.`);
  }
  if (!["serial", "integer", "uuid"].includes(idCol.type ?? "")) {
    throw new Error(
      `Table "${table.identifier}" has an unsupported id type "${idCol.type ?? "unknown"}"; CRUD generation supports serial, integer, and uuid ids.`
    );
  }
  const unsupportedColumns = table.columns.filter((column) => columnToFieldSpec(column, "response") === null);
  if (unsupportedColumns.length > 0) {
    const names = unsupportedColumns.map((column) => `${column.key} (${column.type ?? "unknown type"})`).join(", ");
    throw new Error(
      `Table "${table.identifier}" has columns CRUD generation cannot safely represent: ${names}. Add support for these types before generating CRUD.`
    );
  }
  const idType: "int" | "uuid" = idCol.type === "uuid" ? "uuid" : "int";
  const params: ObjectSpec = {
    fields: [idType === "uuid" ? { name: "id", kind: "uuid" } : { name: "id", kind: "int", positive: true }],
  };
  const listQuery: ObjectSpec = {
    fields: [
      { name: "limit", kind: "int", min: 1, max: 100, default: 20 },
      { name: "offset", kind: "int", min: 0, default: 0 },
    ],
  };

  const createFields: FieldSpec[] = [];
  const updateFields: FieldSpec[] = [];
  const responseFields: FieldSpec[] = [];

  for (const col of table.columns) {
    const resp = columnToFieldSpec(col, "response", false);
    if (resp) responseFields.push(resp);

    const isAutoId = col.key === "id" && (col.type === "serial" || col.hasDefault);
    const isAutoTimestamp = (col.key === "createdAt" || col.key === "updatedAt") && col.hasDefault;
    if (isAutoId || isAutoTimestamp) continue;
    if (excludedBodyFields.includes(col.key)) continue;

    const createF = columnToFieldSpec(col, "body", false);
    if (createF) createFields.push(createF);

    const updateF = columnToFieldSpec(col, "body", true);
    if (updateF) updateFields.push(updateF);
  }

  return {
    idType,
    params,
    listQuery,
    createBody: { fields: createFields },
    updateBody: { fields: updateFields },
    itemResponse: { fields: responseFields },
    listResponse: { fields: responseFields, list: true },
  };
}

function renderController(
  route: string,
  schemas: TableCrudSchemas,
  project: DetectedProject,
  ownerColumns: ParsedColumn[],
  ownerScoped: boolean
): string {
  const backonImport = project.framework === "express" ? "@mednours/backon/express" : "@mednours/backon";
  const hasOwnerColumns = ownerColumns.length > 0;
  const imports = [
    'import { z } from "zod";',
    `import { ${["defineRoute", ...(hasOwnerColumns ? ["AppError"] : [])].join(", ")}${hasOwnerColumns && project.language === "typescript" ? ", type BackonContext" : ""} } from "${backonImport}";`,
    `import * as service from "./${route}.services";`,
  ];
  const authSubject =
    project.framework === "express" ? "c.raw.res.locals.auth?.sub" : '(c.get("auth") as { sub?: unknown } | undefined)?.sub';
  const ownerResolver = hasOwnerColumns
    ? [
        "",
        `function getSessionOwner(c${project.language === "typescript" ? ": BackonContext" : ""}) {`,
        `  const sub = ${authSubject};`,
        `  if (typeof sub !== "string" || sub.length === 0) throw new AppError(401, "unauthorized", "Invalid session");`,
        ...ownerColumns.flatMap((column, index) => {
          const value = `ownerId${index}`;
          if (column.type === "integer" || column.type === "serial") {
            return [
              `  const ${value} = Number(sub);`,
              `  if (!Number.isSafeInteger(${value})) throw new AppError(401, "unauthorized", "Invalid session");`,
            ];
          }
          if (column.type === "uuid") {
            return [
              '  if (!z.uuid().safeParse(sub).success) throw new AppError(401, "unauthorized", "Invalid session");',
              `  const ${value} = sub;`,
            ];
          }
          return [`  const ${value} = sub;`];
        }),
        "  return {",
        ...ownerColumns.map((column, index) => `    ${column.key}: ownerId${index},`),
        "  };",
        "}",
      ]
    : [];
  return [
    ...imports,
    ...ownerResolver,
    "",
    renderSchemaDeclaration("listQuerySchema", schemas.listQuery, "query"),
    renderSchemaDeclaration("listResponseSchema", schemas.listResponse, "response"),
    `export const list = defineRoute({ query: listQuerySchema, response: listResponseSchema }, async (c, { query }) => {`,
    `  const result = await service.list(query${ownerScoped ? ", getSessionOwner(c)" : ""});`,
    "  return c.json(result);",
    "});",
    "",
    renderSchemaDeclaration("createBodySchema", schemas.createBody, "body"),
    renderSchemaDeclaration("createResponseSchema", schemas.itemResponse, "response"),
    `export const create = defineRoute({ body: createBodySchema, response: createResponseSchema, responseStatus: 201 }, async (c, { body }) => {`,
    `  const result = await service.create(body${hasOwnerColumns ? ", getSessionOwner(c)" : ""});`,
    "  return c.json(result, 201);",
    "});",
    "",
    renderSchemaDeclaration("getByIdParamsSchema", schemas.params, "params"),
    renderSchemaDeclaration("getByIdResponseSchema", schemas.itemResponse, "response"),
    `export const getById = defineRoute({ params: getByIdParamsSchema, response: getByIdResponseSchema }, async (c, { params }) => {`,
    `  const result = await service.getById(params${ownerScoped ? ", getSessionOwner(c)" : ""});`,
    "  return c.json(result);",
    "});",
    "",
    renderSchemaDeclaration("updateParamsSchema", schemas.params, "params"),
    renderSchemaDeclaration("updateBodySchema", schemas.updateBody, "body"),
    renderSchemaDeclaration("updateResponseSchema", schemas.itemResponse, "response"),
    `export const update = defineRoute({ params: updateParamsSchema, body: updateBodySchema, response: updateResponseSchema }, async (c, { params, body }) => {`,
    `  const result = await service.update(params, body${hasOwnerColumns ? ", getSessionOwner(c)" : ""});`,
    "  return c.json(result);",
    "});",
    "",
    renderSchemaDeclaration("removeParamsSchema", schemas.params, "params"),
    "export const removeResponseSchema = z.object({ deleted: z.boolean(), id: " + (schemas.idType === "uuid" ? "z.uuid()" : "z.int()") + " });",
    `export const remove = defineRoute({ params: removeParamsSchema, response: removeResponseSchema }, async (c, { params }) => {`,
    `  const result = await service.remove(params${ownerScoped ? ", getSessionOwner(c)" : ""});`,
    "  return c.json(result);",
    "});",
    "",
  ].join("\n");
}

function renderRoutes(route: string, project: DetectedProject, authEnabled: boolean, ownerScoped: boolean): string {
  const varName = `${camelCase(route)}Routes`;
  const protectImport = authEnabled ? `import { protect } from "../../middleware/auth.middleware";\n` : "";
  const guard = (write: boolean) => (authEnabled && (ownerScoped || write) ? "protect, " : "");
  const mounts = [
    `${varName}.get("/", ${guard(false)}controller.list);`,
    `${varName}.post("/", ${guard(true)}controller.create);`,
    `${varName}.get("/:id", ${guard(false)}controller.getById);`,
    `${varName}.put("/:id", ${guard(true)}controller.update);`,
    `${varName}.delete("/:id", ${guard(true)}controller.remove);`,
  ].join("\n");

  if (project.framework === "express") {
    return [
      `import { Router } from "@mednours/backon/express";`,
      ...(authEnabled ? ['import { protect } from "../../middleware/auth.middleware";'] : []),
      `import * as controller from "./${route}.controller";`,
      "",
      `export const ${varName} = Router();`,
      "",
      mounts,
      "",
    ].join("\n");
  }

  const honoInit =
    project.language === "javascript"
      ? `import { Hono } from "@mednours/backon";\n${protectImport}import * as controller from "./${route}.controller";\n\nexport const ${varName} = new Hono();`
      : `import { Hono, type Env } from "@mednours/backon";\n${protectImport}import * as controller from "./${route}.controller";\n\nexport const ${varName} = new Hono<Env>();`;

  return `${honoInit}\n\n${mounts}\n`;
}

function renderServices(
  route: string,
  table: ParsedTable,
  project: DetectedProject,
  ownerColumns: ParsedColumn[],
  scopeColumns: ParsedColumn[],
  ownerScoped: boolean
): string {
  const tableName = table.identifier;
  const hasUpdatedAt = table.columns.some((c) => c.key === "updatedAt");
  const backonImport = project.framework === "express" ? "@mednours/backon/express" : "@mednours/backon";
  const isTs = project.language === "typescript";

  const imports = [
    `import { ${ownerScoped ? "and, " : ""}eq } from "drizzle-orm";`,
    `import { AppError } from "${backonImport}";`,
    'import { db } from "#config/db";',
    `import { ${tableName} } from "#config/schema";`,
  ];
  if (isTs) {
    imports.push(
      'import type { z } from "zod";',
      `import type { listQuerySchema, createBodySchema, getByIdParamsSchema, updateParamsSchema, updateBodySchema, removeParamsSchema } from "./${route}.controller";`
    );
  }

  const p = (name: string, schema: string) => (isTs ? `${name}: z.infer<typeof ${schema}>` : name);
  const ownerParam = ownerColumns.length
    ? `, owner: Pick<typeof ${tableName}.$inferInsert, ${ownerColumns.map((column) => JSON.stringify(column.key)).join(" | ")}>`
    : "";
  const scopedOwnerParam = ownerScoped ? ownerParam : "";
  const whereById = ownerScoped
    ? `and(eq(${tableName}.id, params.id), ${scopeColumns.map((column) => `eq(${tableName}.${column.key}, owner.${column.key})`).join(", ")})`
    : `eq(${tableName}.id, params.id)`;
  const listWhere = ownerScoped
    ? `.where(and(${scopeColumns.map((column) => `eq(${tableName}.${column.key}, owner.${column.key})`).join(", ")}))`
    : "";
  const createValues = ownerColumns.length ? "{ ...body, ...owner }" : "body";
  const updateValues =
    ownerColumns.length || hasUpdatedAt
      ? `{ ...body${ownerColumns.length ? ", ...owner" : ""}${hasUpdatedAt ? ", updatedAt: new Date()" : ""} }`
      : "body";

  return [
    ...imports,
    "",
    `export async function list(${p("query", "listQuerySchema")}${scopedOwnerParam}) {`,
    // Without an ORDER BY, Postgres may return rows in a different order on each call, so
    // limit/offset pages could repeat a row or skip one.
    `  return db.select().from(${tableName})${listWhere}.orderBy(${tableName}.id).limit(query.limit).offset(query.offset);`,
    "}",
    "",
    `export async function create(${p("body", "createBodySchema")}${ownerParam}) {`,
    `  const [created] = await db.insert(${tableName}).values(${createValues}).returning();`,
    "  return created;",
    "}",
    "",
    `export async function getById(${p("params", "getByIdParamsSchema")}${scopedOwnerParam}) {`,
    `  const [row] = await db.select().from(${tableName}).where(${whereById});`,
    `  if (!row) throw new AppError(404, "not_found", "${tableName} not found");`,
    "  return row;",
    "}",
    "",
    `export async function update(${p("params", "updateParamsSchema")}, ${p("body", "updateBodySchema")}${ownerParam}) {`,
    ...(!hasUpdatedAt && ownerColumns.length === 0 ? ['  if (Object.keys(body).length === 0) throw new AppError(400, "invalid_body", "At least one field is required");'] : []),
    `  const [updated] = await db.update(${tableName}).set(${updateValues}).where(${whereById}).returning();`,
    `  if (!updated) throw new AppError(404, "not_found", "${tableName} not found");`,
    "  return updated;",
    "}",
    "",
    `export async function remove(${p("params", "removeParamsSchema")}${scopedOwnerParam}) {`,
    `  const [deleted] = await db.delete(${tableName}).where(${whereById}).returning();`,
    `  if (!deleted) throw new AppError(404, "not_found", "${tableName} not found");`,
    "  return { deleted: true, id: deleted.id };",
    "}",
    "",
  ].join("\n");
}

/**
 * Generates a complete Drizzle-backed CRUD endpoint (`list` with limit/offset pagination,
 * `create`, `getById`, `update`, `remove`) directly from a table in `src/config/schema.<ext>`.
 */
export async function scaffoldCrudFromTable(
  rawTableName: string,
  rawRouteName?: string,
  cwd: string = process.cwd(),
  options: CrudFromTableOptions = {}
): Promise<CrudFromTableResult> {
  const status = await detectDbStatus(cwd);
  if (status.driver !== "neon" && status.driver !== "postgres") {
    throw new Error(
      `CRUD-from-table requires a "neon" or "postgres" db driver (current: "${status.driver}").`
    );
  }

  const project = await detectProject(cwd);
  const authEnabled = await hasAuthScaffold(project);
  const schemaPath = join(project.root, "src/config", `schema.${project.ext}`);
  const schemaContents = await readFile(schemaPath, "utf-8");
  const tables = parseSchemaTables(schemaContents);

  const normalizedId = tableIdentifier(rawTableName);
  const table = tables.find(
    (t) => t.identifier === rawTableName || t.identifier === normalizedId || t.sqlName === rawTableName
  );
  if (!table) {
    throw new Error(`No table "${rawTableName}" found in ${schemaPath}.`);
  }
  if (
    table.identifier === "users" &&
    (authEnabled || table.columns.some((column) => column.key === "passwordHash"))
  ) {
    throw new Error(
      'CRUD generation is disabled for the auth "users" table because it contains private account data. Add only the specific user endpoints your application needs.'
    );
  }

  const userReferenceColumns = authEnabled ? table.columns.filter((column) => column.references === "users") : [];
  if (options.ownerScoped && !authEnabled) {
    throw new Error("Owner-scoped CRUD requires the auth scaffold. Add it from `bun run server-config` → Project.");
  }
  if (options.ownerScoped && userReferenceColumns.length === 0) {
    throw new Error(`Table "${table.identifier}" has no column referencing users to scope by.`);
  }
  const scopedColumn = options.ownerColumn
    ? userReferenceColumns.find((column) => column.key === options.ownerColumn)
    : userReferenceColumns.length === 1
      ? userReferenceColumns[0]
      : undefined;
  if (options.ownerColumn && !scopedColumn) {
    throw new Error(`Column "${options.ownerColumn}" does not reference users in table "${table.identifier}".`);
  }
  if (options.ownerScoped && !scopedColumn) {
    throw new Error(`Table "${table.identifier}" has multiple users columns. Choose one with --owner-column.`);
  }
  const ownerColumns = scopedColumn ? [scopedColumn] : [];
  const scopeColumns = ownerColumns;
  const schemas = buildCrudSchemasForTable(table, ownerColumns.map((column) => column.key));
  const route = toKebabCase(rawRouteName || table.identifier);
  if (!route) throw new Error("Route name can't be empty.");

  await addRoute(route, project.root);

  const routeDir = join(project.root, "src/endpoints", route);
  const controllerPath = join(routeDir, `${route}.controller.${project.ext}`);
  const routesPath = join(routeDir, `${route}.routes.${project.ext}`);
  const servicesPath = join(routeDir, `${route}.services.${project.ext}`);

  await Promise.all([
    writeFile(controllerPath, renderController(route, schemas, project, ownerColumns, options.ownerScoped === true)),
    writeFile(routesPath, renderRoutes(route, project, authEnabled, options.ownerScoped === true)),
    writeFile(servicesPath, renderServices(route, table, project, ownerColumns, scopeColumns, options.ownerScoped === true)),
  ]);

  return {
    route,
    table: table.identifier,
    root: project.root,
    filesWritten: [controllerPath, routesPath, servicesPath],
  };
}

async function hasAuthScaffold(project: DetectedProject): Promise<boolean> {
  try {
    await access(join(project.root, "src/endpoints/auth"));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}
