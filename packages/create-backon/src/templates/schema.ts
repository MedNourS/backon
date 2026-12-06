import { toKebabCase } from "../prompts";
import { camelCase } from "./route";

/**
 * Curated set of drizzle-orm/pg-core column builders offered by
 * `add-table`, `add-column`, and `server-config`.
 */
export const COLUMN_TYPES = [
  "text",
  "varchar",
  "integer",
  "serial",
  "numeric",
  "real",
  "boolean",
  "timestamp",
  "date",
  "uuid",
  "jsonb",
] as const;
export type ColumnType = (typeof COLUMN_TYPES)[number];

export const ON_DELETE_ACTIONS = ["cascade", "set null", "restrict"] as const;
export type OnDeleteAction = (typeof ON_DELETE_ACTIONS)[number];

export interface ColumnSpec {
  /** Raw name as typed, e.g. "Login Count" — sqlName/jsKey are both derived from this. */
  name: string;
  type: ColumnType;
  notNull: boolean;
  unique: boolean;
  /**
   * Pre-rendered modifier chain fragment for a default value, e.g.
   * `.default(true)`, `.defaultNow()`, `.defaultRandom()` — empty string
   * means no default.
   */
  defaultExpr: string;
  /** Optional max length when `type === "varchar"`. Defaults to 255. */
  varcharLength?: number;
  /**
   * A referenced table's JS identifier, e.g. "users" — when set, this
   * column is rendered as `integer(...).references(() => X.id)`.
   */
  references?: string;
  /** Column type matching the referenced table's primary key (`"integer"` for serial/int, `"uuid"` for uuid). Defaults to `"integer"`. */
  referenceType?: "integer" | "uuid";
  /** Optional foreign-key referential action (`onDelete`). */
  onDelete?: OnDeleteAction;
}

export interface TableSpec {
  /** Raw name as typed, e.g. "Blog Posts" — identifier/sqlName are both derived from this. */
  name: string;
  /** Whether to prepend `id: serial("id").primaryKey()` — on by default for entity tables, off for junction tables. */
  includeId: boolean;
  /** Whether to append `createdAt` / `updatedAt` timestamp columns defaulting to `now()`. */
  includeTimestamps?: boolean;
  /** JS column keys forming a composite primary key (used for junction / many-to-many tables). */
  compositePrimaryKey?: string[];
  columns: ColumnSpec[];
}

export function tableIdentifier(name: string): string {
  return camelCase(toKebabCase(name));
}

export function tableSqlName(name: string): string {
  return toKebabCase(name).replace(/-/g, "_");
}

export function columnIdentifier(name: string): string {
  return camelCase(toKebabCase(name));
}

function columnSqlName(name: string): string {
  return toKebabCase(name).replace(/-/g, "_");
}

function singularizeIdentifier(name: string): string {
  if (name.endsWith("ies") && name.length > 3) return `${name.slice(0, -3)}y`;
  if (/(?:ss|x|ch|sh)es$/i.test(name) && name.length > 4) return name.slice(0, -2);
  if (name.endsWith("s") && !name.endsWith("ss") && name.length > 1) return name.slice(0, -1);
  return name;
}

export interface JunctionTableOptions {
  leftTable: string;
  rightTable: string;
  name?: string;
  extraColumns?: ColumnSpec[];
  includeTimestamps?: boolean;
  onDelete?: OnDeleteAction;
}

/**
 * Builds a many-to-many junction `TableSpec` pairing two existing tables with
 * foreign-key columns, a composite `primaryKey`, and optional timestamps/extra columns.
 */
export function buildJunctionTableSpec(options: JunctionTableOptions): TableSpec {
  const { leftTable, rightTable, extraColumns = [], includeTimestamps = false, onDelete = "cascade" } = options;
  const selfJoin = leftTable === rightTable;
  const leftBase = singularizeIdentifier(leftTable);
  const rightBase = singularizeIdentifier(rightTable);
  const leftColName = selfJoin ? `${leftBase} a id` : `${leftBase} id`;
  const rightColName = selfJoin ? `${rightBase} b id` : `${rightBase} id`;

  const columns: ColumnSpec[] = [
    { name: leftColName, type: "integer", notNull: true, unique: false, defaultExpr: "", references: leftTable, onDelete },
    { name: rightColName, type: "integer", notNull: true, unique: false, defaultExpr: "", references: rightTable, onDelete },
    ...extraColumns,
  ];

  return {
    name: options.name?.trim() || `${leftTable}_${rightTable}`,
    includeId: false,
    includeTimestamps,
    compositePrimaryKey: [columnIdentifier(leftColName), columnIdentifier(rightColName)],
    columns,
  };
}

/** Which drizzle-orm/pg-core builder functions a table actually needs. */
export function requiredBuilders(table: TableSpec): Set<string> {
  const builders = new Set<string>(["pgTable"]);
  if (table.includeId) builders.add("serial");
  if (table.includeTimestamps) builders.add("timestamp");
  if (table.compositePrimaryKey?.length) builders.add("primaryKey");
  for (const col of table.columns) {
    builders.add(col.references ? (col.referenceType ?? "integer") : col.type);
  }
  return builders;
}

export function renderColumnExpression(col: ColumnSpec): string {
  const sqlName = columnSqlName(col.name);

  let expr: string;
  if (col.references) {
    const refOpts = col.onDelete ? `, { onDelete: "${col.onDelete}" }` : "";
    const fkBuilder = col.referenceType ?? "integer";
    expr = `${fkBuilder}("${sqlName}").references(() => ${col.references}.id${refOpts})`;
  } else if (col.type === "varchar") {
    const length = col.varcharLength ?? 255;
    expr = `varchar("${sqlName}", { length: ${length} })`;
  } else {
    expr = `${col.type}("${sqlName}")`;
  }

  if (col.notNull) expr += ".notNull()";
  if (col.unique) expr += ".unique()";
  if (col.defaultExpr) expr += col.defaultExpr;

  return expr;
}

function renderColumnLine(col: ColumnSpec): string {
  return `  ${columnIdentifier(col.name)}: ${renderColumnExpression(col)},`;
}

/**
 * Renders one `export const <identifier> = pgTable(...)` block — appended
 * as-is to schema.ts by schema-edit.ts's ts-morph layer.
 */
export function renderTableBlock(table: TableSpec): string {
  const identifier = tableIdentifier(table.name);
  const sqlName = tableSqlName(table.name);
  const lines: string[] = [];
  if (table.includeId) lines.push(`  id: serial("id").primaryKey(),`);
  for (const col of table.columns) lines.push(renderColumnLine(col));
  if (table.includeTimestamps) {
    lines.push(`  createdAt: timestamp("created_at").notNull().defaultNow(),`);
    lines.push(`  updatedAt: timestamp("updated_at").notNull().defaultNow(),`);
  }

  if (table.compositePrimaryKey?.length) {
    const pkCols = table.compositePrimaryKey.map((key) => `table.${key}`).join(", ");
    return `export const ${identifier} = pgTable(
  "${sqlName}",
  {
${lines.map((line) => `  ${line}`).join("\n")}
  },
  (table) => [primaryKey({ columns: [${pkCols}] })]
);`;
  }

  return `export const ${identifier} = pgTable("${sqlName}", {
${lines.join("\n")}
});`;
}

export function renderBlankSchema(): string {
  // The trailing `export {};` matters: a .ts file with zero import/export
  // statements is a *script* to TypeScript, not a module, and db.ts's
  // `import * as schema from "./schema"` fails to compile against a script
  // file (`error TS2306: File '...' is not a module`) — caught against a
  // real `tsc --noEmit` on a freshly scaffolded project, not assumed.
  return `// No tables yet — add one via \`bun run add-table\` (or server-config's
// "Add a database table"). Each table becomes a real pgTable(...) export
// here, picked up automatically by both db.ts's schema import and
// drizzle-kit (see drizzle.config.ts) — nothing else needs to be told
// about a new table by hand.

export {};
`;
}

/**
 * drizzle-kit's own config file, not one of backon's generated project
 * files in the usual sense — drizzle-kit reads this directly, by
 * convention, from the project root. `dialect: "postgresql"` is correct
 * for both the "neon" and "postgres" db choices: neon-http still speaks
 * the Postgres wire dialect over HTTP, so schema.ts, migrations, and this
 * config are identical between the two — only db.ts's client construction
 * differs (see templates/db.ts).
 */
export function renderDrizzleConfig(ext: "ts" | "js"): string {
  // The guard-then-use shape (rather than a TS-only `!` non-null assertion)
  // matches templates/db.ts's neon/postgres templates exactly, and for the
  // same reason: this file is generated for JavaScript projects too, where
  // `!` isn't valid syntax at all. TypeScript's control-flow narrowing
  // still applies to `process.env.DATABASE_URL` across the two statements
  // below, same as it already does in db.ts.
  return `import { defineConfig } from "drizzle-kit";

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is required (see src/config/db.${ext})");
}

export default defineConfig({
  schema: "./src/config/schema.${ext}",
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: {
    url: process.env.DATABASE_URL,
  },
});
`;
}
