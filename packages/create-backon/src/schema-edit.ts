import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Node, SyntaxKind, type ObjectLiteralExpression, type SourceFile } from "ts-morph";
import { dim } from "./colors";
import { detectDbStatus } from "./db-status";
import { detectProject } from "./detect";
import { editSource, appendStatements } from "./ast-edit";
import {
  columnIdentifier,
  renderBlankSchema,
  renderColumnExpression,
  renderTableBlock,
  requiredBuilders,
  tableIdentifier,
  type ColumnSpec,
  type TableSpec,
} from "./templates/schema";

const PG_CORE_MODULE = "drizzle-orm/pg-core";

export interface ParsedColumn {
  key: string;
  /** Pg builder name, e.g. "text", "integer", "jsonb". */
  type?: string;
  /** Referenced table's JS identifier, when this column is a `.references(() => X.id)` foreign key. */
  references?: string;
  notNull?: boolean;
  hasDefault?: boolean;
  isPrimaryKey?: boolean;
  isUnique?: boolean;
  varcharLength?: number;
  numericMode?: "number" | "bigint" | "string";
}

export interface ParsedTable {
  identifier: string;
  sqlName: string;
  isJunction?: boolean;
  columns: ParsedColumn[];
}

/**
 * Reads every `export const <id> = pgTable("<name>", {...})` out of a real
 * schema.ts via ts-morph AST traversal.
 */
export function parseSchemaTables(contents: string): ParsedTable[] {
  const { sourceFile } = editSourceForReading(contents);
  const tables: ParsedTable[] = [];

  for (const stmt of sourceFile.getVariableStatements()) {
    if (!stmt.isExported()) continue;
    const decl = stmt.getDeclarations()[0];
    if (!decl) continue;
    const init = decl.getInitializer();
    if (!init || !Node.isCallExpression(init)) continue;
    const callee = init.getExpression();
    if (!Node.isIdentifier(callee) || callee.getText() !== "pgTable") continue;

    const [sqlNameArg, columnsArg, extraArg] = init.getArguments();
    const sqlName = sqlNameArg && Node.isStringLiteral(sqlNameArg) ? sqlNameArg.getLiteralValue() : "";
    const isJunction = Boolean(extraArg && extraArg.getText().includes("primaryKey"));

    const columns: ParsedColumn[] = [];
    if (columnsArg && Node.isObjectLiteralExpression(columnsArg)) {
      for (const prop of columnsArg.getProperties()) {
        if (!Node.isPropertyAssignment(prop)) continue;
        const initText = prop.getInitializer()?.getText() ?? "";
        const varcharMatch = initText.match(/varchar\([^,]+,\s*\{\s*length:\s*(\d+)/);
        const numericMode = initText.match(/numeric\([^,]+,\s*\{\s*mode:\s*["'](number|bigint|string)["']/)?.[1];
        columns.push({
          key: prop.getName(),
          type: findColumnBuilderType(prop),
          references: findReferencedTable(prop),
          notNull: initText.includes(".notNull()"),
          hasDefault: /\.default(?:Now|Random)?\(|\.generated(?:Always|ByDefault)AsIdentity\(/.test(initText),
          isPrimaryKey: initText.includes(".primaryKey()"),
          isUnique: initText.includes(".unique()"),
          ...(varcharMatch ? { varcharLength: Number(varcharMatch[1]) } : {}),
          ...(numericMode ? { numericMode: numericMode as ParsedColumn["numericMode"] } : {}),
        });
      }
    }

    tables.push({ identifier: decl.getName(), sqlName, isJunction, columns });
  }

  return tables;
}

function findColumnBuilderType(propAssignment: Node): string | undefined {
  const init = Node.isPropertyAssignment(propAssignment) ? propAssignment.getInitializer() : undefined;
  if (!init) return undefined;
  let deepest: Node = init;
  while (Node.isCallExpression(deepest)) {
    const expr = deepest.getExpression();
    if (Node.isIdentifier(expr)) return expr.getText();
    if (Node.isPropertyAccessExpression(expr)) {
      deepest = expr.getExpression();
    } else {
      break;
    }
  }
  return undefined;
}

function findReferencedTable(propAssignment: Node): string | undefined {
  const init = Node.isPropertyAssignment(propAssignment) ? propAssignment.getInitializer() : undefined;
  if (!init) return undefined;
  for (const call of init.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const expr = call.getExpression();
    if (!Node.isPropertyAccessExpression(expr) || expr.getName() !== "references") continue;
    const arrowArg = call.getArguments()[0];
    if (!arrowArg || !Node.isArrowFunction(arrowArg)) continue;
    const body = arrowArg.getBody();
    if (Node.isPropertyAccessExpression(body) && Node.isIdentifier(body.getExpression())) {
      return body.getExpression().getText();
    }
  }
  return undefined;
}

function editSourceForReading(contents: string): { sourceFile: SourceFile } {
  let sourceFile!: SourceFile;
  editSource("schema.ts", contents, (_project, sf) => {
    sourceFile = sf;
  });
  return { sourceFile };
}

/** Merges builders into the shared `drizzle-orm/pg-core` import declaration. */
function ensurePgCoreImport(sourceFile: SourceFile, builders: Set<string>): void {
  const wanted = [...builders].sort();
  const existing = sourceFile.getImportDeclaration((d) => d.getModuleSpecifierValue() === PG_CORE_MODULE);
  if (!existing) {
    sourceFile.addImportDeclaration({ moduleSpecifier: PG_CORE_MODULE, namedImports: wanted });
    return;
  }
  const already = new Set(existing.getNamedImports().map((ni) => ni.getName()));
  const missing = wanted.filter((name) => !already.has(name));
  if (missing.length > 0) existing.addNamedImports(missing);
}

/** Prunes unused `drizzle-orm/pg-core` builders after table removal. */
function prunePgCoreImport(sourceFile: SourceFile): void {
  const decl = sourceFile.getImportDeclaration((d) => d.getModuleSpecifierValue() === PG_CORE_MODULE);
  if (!decl) return;

  const used = new Set<string>();
  for (const call of sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const expr = call.getExpression();
    if (Node.isIdentifier(expr)) used.add(expr.getText());
  }

  for (const named of decl.getNamedImports()) {
    if (!used.has(named.getName())) named.remove();
  }
  if (decl.getNamedImports().length === 0) decl.remove();
}

function findTableColumnsObject(sourceFile: SourceFile, identifier: string): ObjectLiteralExpression | undefined {
  for (const stmt of sourceFile.getVariableStatements()) {
    if (!stmt.isExported()) continue;
    const decl = stmt.getDeclarations()[0];
    if (!decl || decl.getName() !== identifier) continue;
    const init = decl.getInitializer();
    if (!init || !Node.isCallExpression(init)) continue;
    const callee = init.getExpression();
    if (!Node.isIdentifier(callee) || callee.getText() !== "pgTable") continue;
    const columnsArg = init.getArguments()[1];
    if (columnsArg && Node.isObjectLiteralExpression(columnsArg)) return columnsArg;
  }
  return undefined;
}

function removeTableStatement(sourceFile: SourceFile, identifier: string): boolean {
  for (const stmt of sourceFile.getVariableStatements()) {
    const decls = stmt.getDeclarations();
    if (decls.length === 1 && decls[0]!.getName() === identifier) {
      stmt.remove();
      return true;
    }
  }
  return false;
}

async function requireNeonOrPostgres(cwd: string): Promise<void> {
  const status = await detectDbStatus(cwd);
  if (status.driver === "neon" || status.driver === "postgres") return;
  throw new Error(
    `Schema management needs a "neon" or "postgres" db driver (src/config/db reports "${status.driver}") — ` +
      `SQLite and "none" use a different schema dialect (or none at all) and aren't supported by add-table/remove-table yet.`
  );
}

async function readSchemaFile(root: string, ext: "ts" | "js"): Promise<{ path: string; contents: string }> {
  const path = join(root, "src/config", `schema.${ext}`);
  try {
    return { path, contents: await readFile(path, "utf-8") };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `${path} doesn't exist. This project's db.ts predates schema scaffolding — add a src/config/schema.${ext} ` +
          `by hand (see the README's Database section) before using add-table.`
      );
    }
    throw err;
  }
}

export interface AddTableResult {
  root: string;
  identifier: string;
  filePath: string;
}

function resolveReferenceType(tables: ParsedTable[], targetIdentifier: string, colName: string): "integer" | "uuid" {
  const target = tables.find((t) => t.identifier === targetIdentifier);
  if (!target) {
    throw new Error(`Column "${colName}" references unknown table "${targetIdentifier}".`);
  }
  const idCol = target.columns.find((c) => c.key === "id");
  if (!idCol) {
    throw new Error(`Table "${targetIdentifier}" has no "id" column for "${colName}" to reference.`);
  }
  return idCol.type === "uuid" ? "uuid" : "integer";
}

/** Appends one `pgTable(...)` export to `schema.ts`. */
export async function addTable(spec: TableSpec, cwd: string = process.cwd()): Promise<AddTableResult> {
  await requireNeonOrPostgres(cwd);
  const { root, ext } = await detectProject(cwd);
  const { path, contents } = await readSchemaFile(root, ext);

  const identifier = tableIdentifier(spec.name);
  const existingTables = parseSchemaTables(contents);
  if (existingTables.some((t) => t.identifier === identifier)) {
    throw new Error(`"${identifier}" is already a table in ${path}.`);
  }
  const normalizedColumns = spec.columns.map((col) =>
    col.references
      ? { ...col, referenceType: col.referenceType ?? resolveReferenceType(existingTables, col.references, col.name) }
      : col
  );
  const normalizedSpec: TableSpec = { ...spec, columns: normalizedColumns };

  const withoutPlaceholder = contents.includes(renderBlankSchema()) ? contents.replace(renderBlankSchema(), "") : contents;

  const updated = editSource(path, withoutPlaceholder, (_project, sourceFile) => {
    ensurePgCoreImport(sourceFile, requiredBuilders(normalizedSpec));
    appendStatements(sourceFile, renderTableBlock(normalizedSpec));
  });

  await writeFile(path, updated);
  return { root, identifier, filePath: path };
}

export interface AddColumnResult {
  root: string;
  table: string;
  columnKey: string;
  filePath: string;
}

/**
 * Adds a column to an existing `pgTable(...)` export in `schema.ts`, merging
 * its builder into the shared `drizzle-orm/pg-core` import.
 */
export async function addColumn(
  table: string,
  col: ColumnSpec,
  cwd: string = process.cwd()
): Promise<AddColumnResult> {
  await requireNeonOrPostgres(cwd);
  const { root, ext } = await detectProject(cwd);
  const { path, contents } = await readSchemaFile(root, ext);

  const tableId = tableIdentifier(table);
  const existingTables = parseSchemaTables(contents);
  const target = existingTables.find((t) => t.identifier === tableId || t.identifier === table);
  if (!target) {
    throw new Error(`No table "${table}" found in ${path}.`);
  }

  const columnKey = columnIdentifier(col.name);
  if (target.columns.some((c) => c.key === columnKey)) {
    throw new Error(`Column "${columnKey}" already exists on table "${target.identifier}".`);
  }
  const normalizedCol: ColumnSpec = col.references
    ? { ...col, referenceType: col.referenceType ?? resolveReferenceType(existingTables, col.references, col.name) }
    : col;

  const builder = normalizedCol.references ? (normalizedCol.referenceType ?? "integer") : normalizedCol.type;
  const initializer = renderColumnExpression(normalizedCol);

  const updated = editSource(path, contents, (_project, sourceFile) => {
    ensurePgCoreImport(sourceFile, new Set([builder]));
    const columnsObj = findTableColumnsObject(sourceFile, target.identifier);
    if (!columnsObj) {
      throw new Error(`Could not locate columns object for table "${target.identifier}".`);
    }
    columnsObj.addPropertyAssignment({ name: columnKey, initializer });
  });

  await writeFile(path, updated);
  return { root, table: target.identifier, columnKey, filePath: path };
}

export interface RemoveTableResult {
  root: string;
  identifier: string;
  filePath: string;
}

/** server-config/project's "Database tables" summary note. */
export function formatTablesDashboard(tables: ParsedTable[]): string {
  if (tables.length === 0) return dim("No tables yet.");
  return tables
    .map((t) => {
      const badge = t.isJunction ? dim(" [junction]") : "";
      if (t.columns.length === 0) return `${t.identifier} (${t.sqlName})${badge}\n  ${dim("(no columns)")}`;
      const lines = t.columns.map((c) => {
        const typeLabel = c.type ? dim(` : ${c.type}`) : "";
        const refLabel = c.references ? dim(` → references ${c.references}.id`) : "";
        return `  ${c.key}${typeLabel}${refLabel}`;
      });
      return `${t.identifier} (${t.sqlName})${badge}\n${lines.join("\n")}`;
    })
    .join("\n\n");
}

/** Removes one `pgTable(...)` export and prunes unused pg-core imports. */
export async function removeTable(identifier: string, cwd: string = process.cwd()): Promise<RemoveTableResult> {
  await requireNeonOrPostgres(cwd);
  const { root, ext } = await detectProject(cwd);
  const { path, contents } = await readSchemaFile(root, ext);

  const tables = parseSchemaTables(contents);
  const target = tables.find((t) => t.identifier === identifier);
  if (!target) {
    throw new Error(`No table "${identifier}" found in ${path}.`);
  }

  const referencedBy = tables.filter((t) => t.identifier !== identifier && t.columns.some((c) => c.references === identifier));
  if (referencedBy.length > 0) {
    throw new Error(
      `Can't remove "${identifier}" — still referenced by: ${referencedBy.map((t) => t.identifier).join(", ")}. ` +
        `Remove those columns/tables first.`
    );
  }

  if (tables.length === 1) {
    await writeFile(path, renderBlankSchema());
    return { root, identifier, filePath: path };
  }

  const updated = editSource(path, contents, (_project, sourceFile) => {
    removeTableStatement(sourceFile, identifier);
    prunePgCoreImport(sourceFile);
  });

  await writeFile(path, updated);
  return { root, identifier, filePath: path };
}
