import { readFile, writeFile } from "node:fs/promises";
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

export interface TableCrudSchemas {
  idType: "int" | "uuid";
  params: ObjectSpec;
  listQuery: ObjectSpec;
  createBody: ObjectSpec;
  updateBody: ObjectSpec;
  itemResponse: ObjectSpec;
  listResponse: ObjectSpec;
  /** True when the table includes jsonb columns that aren't represented in schema-spec yet. */
  jsonbFields: string[];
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
    case "numeric":
    case "real":
      return { name: col.key, kind: "number", ...base() };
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
export function buildCrudSchemasForTable(table: ParsedTable): TableCrudSchemas {
  const idCol = table.columns.find((c) => c.key === "id");
  if (!idCol) {
    throw new Error(`Table "${table.identifier}" has no "id" column — CRUD generation requires a single-column id.`);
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

  const jsonbFields: string[] = [];
  const createFields: FieldSpec[] = [];
  const updateFields: FieldSpec[] = [];
  const responseFields: FieldSpec[] = [];

  for (const col of table.columns) {
    if (col.type === "jsonb") {
      jsonbFields.push(col.key);
      continue;
    }
    const resp = columnToFieldSpec(col, "response", false);
    if (resp) responseFields.push(resp);

    const isAutoId = col.key === "id" && (col.type === "serial" || col.hasDefault || col.isPrimaryKey);
    const isAutoTimestamp = (col.key === "createdAt" || col.key === "updatedAt") && col.hasDefault;
    if (isAutoId || isAutoTimestamp) continue;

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
    jsonbFields,
  };
}

function renderController(route: string, schemas: TableCrudSchemas, project: DetectedProject): string {
  const backonImport = project.framework === "express" ? "@mednours/backon/express" : "@mednours/backon";
  return [
    'import { z } from "zod";',
    `import { defineRoute } from "${backonImport}";`,
    `import * as service from "./${route}.services";`,
    "",
    renderSchemaDeclaration("listQuerySchema", schemas.listQuery, "query"),
    renderSchemaDeclaration("listResponseSchema", schemas.listResponse, "response"),
    `export const list = defineRoute({ query: listQuerySchema, response: listResponseSchema }, async (c, { query }) => {`,
    "  const result = await service.list(query);",
    "  return c.json(result);",
    "});",
    "",
    renderSchemaDeclaration("createBodySchema", schemas.createBody, "body"),
    renderSchemaDeclaration("createResponseSchema", schemas.itemResponse, "response"),
    `export const create = defineRoute({ body: createBodySchema, response: createResponseSchema, responseStatus: 201 }, async (c, { body }) => {`,
    "  const result = await service.create(body);",
    "  return c.json(result, 201);",
    "});",
    "",
    renderSchemaDeclaration("getByIdParamsSchema", schemas.params, "params"),
    renderSchemaDeclaration("getByIdResponseSchema", schemas.itemResponse, "response"),
    `export const getById = defineRoute({ params: getByIdParamsSchema, response: getByIdResponseSchema }, async (c, { params }) => {`,
    "  const result = await service.getById(params);",
    "  return c.json(result);",
    "});",
    "",
    renderSchemaDeclaration("updateParamsSchema", schemas.params, "params"),
    renderSchemaDeclaration("updateBodySchema", schemas.updateBody, "body"),
    renderSchemaDeclaration("updateResponseSchema", schemas.itemResponse, "response"),
    `export const update = defineRoute({ params: updateParamsSchema, body: updateBodySchema, response: updateResponseSchema }, async (c, { params, body }) => {`,
    "  const result = await service.update(params, body);",
    "  return c.json(result);",
    "});",
    "",
    renderSchemaDeclaration("removeParamsSchema", schemas.params, "params"),
    "export const removeResponseSchema = z.object({ deleted: z.boolean(), id: " + (schemas.idType === "uuid" ? "z.uuid()" : "z.int()") + " });",
    `export const remove = defineRoute({ params: removeParamsSchema, response: removeResponseSchema }, async (c, { params }) => {`,
    "  const result = await service.remove(params);",
    "  return c.json(result);",
    "});",
    "",
  ].join("\n");
}

function renderRoutes(route: string, project: DetectedProject): string {
  const varName = `${camelCase(route)}Routes`;
  const mounts = [
    `${varName}.get("/", controller.list);`,
    `${varName}.post("/", controller.create);`,
    `${varName}.get("/:id", controller.getById);`,
    `${varName}.put("/:id", controller.update);`,
    `${varName}.delete("/:id", controller.remove);`,
  ].join("\n");

  if (project.framework === "express") {
    return [
      `import { Router } from "@mednours/backon/express";`,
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
      ? `import { Hono } from "@mednours/backon";\nimport * as controller from "./${route}.controller";\n\nexport const ${varName} = new Hono();`
      : `import { Hono, type Env } from "@mednours/backon";\nimport * as controller from "./${route}.controller";\n\nexport const ${varName} = new Hono<Env>();`;

  return `${honoInit}\n\n${mounts}\n`;
}

function renderServices(route: string, table: ParsedTable, project: DetectedProject): string {
  const tableName = table.identifier;
  const hasUpdatedAt = table.columns.some((c) => c.key === "updatedAt");
  const backonImport = project.framework === "express" ? "@mednours/backon/express" : "@mednours/backon";
  const isTs = project.language === "typescript";

  const imports = [
    'import { eq } from "drizzle-orm";',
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
  const updateValues = hasUpdatedAt ? "{ ...body, updatedAt: new Date() }" : "body";

  return [
    ...imports,
    "",
    `export async function list(${p("query", "listQuerySchema")}) {`,
    // Without an ORDER BY, Postgres may return rows in a different order on each call, so
    // limit/offset pages could repeat a row or skip one.
    `  return db.select().from(${tableName}).orderBy(${tableName}.id).limit(query.limit).offset(query.offset);`,
    "}",
    "",
    `export async function create(${p("body", "createBodySchema")}) {`,
    `  const [created] = await db.insert(${tableName}).values(body).returning();`,
    "  return created;",
    "}",
    "",
    `export async function getById(${p("params", "getByIdParamsSchema")}) {`,
    `  const [row] = await db.select().from(${tableName}).where(eq(${tableName}.id, params.id));`,
    `  if (!row) throw new AppError(404, "not_found", "${tableName} not found");`,
    "  return row;",
    "}",
    "",
    `export async function update(${p("params", "updateParamsSchema")}, ${p("body", "updateBodySchema")}) {`,
    ...(hasUpdatedAt ? [] : ['  if (Object.keys(body).length === 0) throw new AppError(400, "invalid_body", "At least one field is required");']),
    `  const [updated] = await db.update(${tableName}).set(${updateValues}).where(eq(${tableName}.id, params.id)).returning();`,
    `  if (!updated) throw new AppError(404, "not_found", "${tableName} not found");`,
    "  return updated;",
    "}",
    "",
    `export async function remove(${p("params", "removeParamsSchema")}) {`,
    `  const [deleted] = await db.delete(${tableName}).where(eq(${tableName}.id, params.id)).returning();`,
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
  cwd: string = process.cwd()
): Promise<CrudFromTableResult> {
  const status = await detectDbStatus(cwd);
  if (status.driver !== "neon" && status.driver !== "postgres") {
    throw new Error(
      `CRUD-from-table requires a "neon" or "postgres" db driver (current: "${status.driver}").`
    );
  }

  const project = await detectProject(cwd);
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

  const schemas = buildCrudSchemasForTable(table);
  const route = toKebabCase(rawRouteName || table.identifier);
  if (!route) throw new Error("Route name can't be empty.");

  await addRoute(route, project.root);

  const routeDir = join(project.root, "src/endpoints", route);
  const controllerPath = join(routeDir, `${route}.controller.${project.ext}`);
  const routesPath = join(routeDir, `${route}.routes.${project.ext}`);
  const servicesPath = join(routeDir, `${route}.services.${project.ext}`);

  await Promise.all([
    writeFile(controllerPath, renderController(route, schemas, project)),
    writeFile(routesPath, renderRoutes(route, project)),
    writeFile(servicesPath, renderServices(route, table, project)),
  ]);

  return {
    route,
    table: table.identifier,
    root: project.root,
    filesWritten: [controllerPath, routesPath, servicesPath],
  };
}
