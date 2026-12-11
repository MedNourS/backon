// No shebang here on purpose — the published bin is the bundled
// dist/cli.js esbuild produces (see package.json's "build" script), which
// gets its own "#!/usr/bin/env node" shebang from esbuild's --banner flag.
// A shebang on *this* file would end up duplicated as the bundle's second
// line (esbuild carries a source shebang straight through), which Node
// rejects outright — a shebang only means anything as a file's literal
// first line. Local dev (`bun run src/cli.ts`, the "start" script) doesn't
// need a shebang either; `bun run` executes the given file directly, it
// doesn't rely on the OS reading a shebang the way `./cli.ts` would.
import { spawnSync } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import * as p from "@clack/prompts";
import { runPrompts } from "./prompts";
import { generateProject } from "./generate";
import { addRoute } from "./add-route";
import { removeRoute } from "./remove-route";
import { listRoutes } from "./list-routes";
import { runDoctor } from "./doctor";
import { addMethod } from "./add-method";
import { removeMethod } from "./remove-method";
import { detectDbStatus } from "./db-status";
import { detectProject } from "./detect";
import { addCrudMethods } from "./crud-scaffold";
import { scaffoldCrudFromTable } from "./crud-from-table";
import { previewAuthScaffold, scaffoldAuth, type AuthMode } from "./auth-scaffold";
import { toKebabCase } from "./prompts";
import {
  detectMethodValidation,
  formatEndpointsDashboard,
  listEndpointsWithMethods,
  type EndpointMethod,
  type EndpointSummary,
} from "./route-methods";
import { HTTP_VERBS, paramNamesFromPath, pascalCase, type HttpVerb, type MethodSpec } from "./templates/route";
import {
  addColumn,
  addTable,
  removeTable,
  parseSchemaTables,
  formatTablesDashboard,
  type ParsedTable,
} from "./schema-edit";
import {
  buildJunctionTableSpec,
  COLUMN_TYPES,
  columnIdentifier,
  ON_DELETE_ACTIONS,
  tableIdentifier,
  type ColumnSpec,
  type ColumnType,
  type OnDeleteAction,
  type TableSpec,
} from "./templates/schema";
import { buildParamsInTui, buildSchemaInTui } from "./schema-builder";
import type { ObjectSpec } from "./schema-spec";
import { runServerConfigTui, type TuiPromptUI } from "./tui";

const clackUI: TuiPromptUI = {
  text: (opts) =>
    p.text({
      ...opts,
      validate: opts.validate ? (value) => opts.validate!(value ?? "") : undefined,
    }),
  select: <T extends string>(opts: {
    message: string;
    options: { value: T; label: string; hint?: string }[];
    initialValue?: T;
  }) => p.select(opts as Parameters<typeof p.select>[0]) as Promise<T | symbol>,
  confirm: (opts) => p.confirm(opts),
  isCancel: (value): value is symbol => p.isCancel(value),
};

const ADD_ROUTE_SUBCOMMANDS = new Set(["add-route", "route"]);
const REMOVE_ROUTE_SUBCOMMANDS = new Set(["remove-route", "rm-route"]);
const LIST_ROUTES_SUBCOMMANDS = new Set(["list-routes", "routes"]);
const DOCTOR_SUBCOMMANDS = new Set(["doctor"]);
const ADD_METHOD_SUBCOMMANDS = new Set(["add-method", "method"]);
const PROJECT_SUBCOMMANDS = new Set(["project"]);
const SERVER_CONFIG_SUBCOMMANDS = new Set(["server-config"]);
const ADD_TABLE_SUBCOMMANDS = new Set(["add-table", "table"]);
const ADD_COLUMN_SUBCOMMANDS = new Set(["add-column", "column"]);
const REMOVE_TABLE_SUBCOMMANDS = new Set(["remove-table", "rm-table"]);

async function promptForRouteName(introText: string): Promise<string> {
  p.intro(introText);
  const answer = await p.text({
    message: "Route name",
    placeholder: "e.g. users",
    validate: (value) => (!value ? "Required." : undefined),
  });
  if (p.isCancel(answer)) {
    p.cancel("Cancelled.");
    process.exit(0);
  }
  return answer;
}

/** Shared by every "just added a CRUD set" log line, interactive or scripted. */
function logCrudResult(result: Awaited<ReturnType<typeof addCrudMethods>>): void {
  const skippedNote = result.skipped.length ? ` (skipped, already there: ${result.skipped.join(", ")})` : "";
  p.log.success(`Added CRUD methods to ${result.route}: ${result.added.join(", ") || "none"}${skippedNote}`);
}

async function runAddRoute(args: string[]): Promise<void> {
  const fromTableIdx = args.findIndex((a) => a === "--from-table" || a.startsWith("--from-table="));
  if (fromTableIdx !== -1) {
    const flag = args[fromTableIdx]!;
    const nextArg = args[fromTableIdx + 1];
    const hasSeparateTable = !flag.includes("=") && Boolean(nextArg && !nextArg.startsWith("--"));
    let tableArg = flag.includes("=") ? flag.split("=", 2)[1] : hasSeparateTable ? nextArg : undefined;
    const skipIndices = new Set<number>([fromTableIdx]);
    if (hasSeparateTable) skipIndices.add(fromTableIdx + 1);
    const ownerColumnIdx = args.findIndex((a) => a === "--owner-column" || a.startsWith("--owner-column="));
    const ownerColumnFlag = ownerColumnIdx === -1 ? undefined : args[ownerColumnIdx]!;
    const ownerColumnValue =
      ownerColumnFlag?.includes("=")
        ? ownerColumnFlag.split("=", 2)[1]
        : ownerColumnIdx === -1
          ? undefined
          : args[ownerColumnIdx + 1];
    if (ownerColumnIdx !== -1 && !ownerColumnValue) {
      throw new Error("Missing owner column after --owner-column.");
    }
    if (ownerColumnIdx !== -1) {
      skipIndices.add(ownerColumnIdx);
      if (!ownerColumnFlag?.includes("=") && ownerColumnValue) skipIndices.add(ownerColumnIdx + 1);
    }
    const ownerScoped = args.includes("--owner-scoped") || Boolean(ownerColumnValue);
    const positional = args.filter((a, i) => !skipIndices.has(i) && a !== "--crud" && a !== "--owner-scoped");
    const routeArg = positional[0];
    if (!tableArg) {
      await requireSchemaSupport();
      const tables = await readSchemaTables();
      if (tables.length === 0) throw new Error("No tables in schema.ts yet — run `bun run add-table` first.");
      const picked = await p.select({
        message: "Generate CRUD route from which table?",
        options: tables.map((t) => ({ value: t.identifier, label: t.identifier })),
      });
      if (p.isCancel(picked)) {
        p.cancel("Cancelled.");
        process.exit(0);
      }
      tableArg = picked;
    }
    const res = await scaffoldCrudFromTable(tableArg, routeArg, process.cwd(), {
      ownerScoped,
      ...(ownerColumnValue ? { ownerColumn: ownerColumnValue } : {}),
    });
    p.log.success(`Generated Drizzle CRUD route /${res.route} from table "${res.table}" in ${res.root}`);
    return;
  }

  const crudFlagIndex = args.indexOf("--crud");
  const withCrud = crudFlagIndex !== -1;
  const positional = withCrud ? args.filter((_, i) => i !== crudFlagIndex) : args;
  let [name] = positional;

  let interactive = false;
  if (!name) {
    interactive = true;
    name = await promptForRouteName("create-backon add-route");
    p.outro(`Adding ${name}...`);
  }

  const { route, root, filesWritten } = await addRoute(name);
  p.log.success(`Added src/endpoints/${route} (${filesWritten.length} files, no methods yet) in ${root}`);

  let scaffoldCrud = withCrud;
  if (!withCrud && interactive) {
    const answer = await p.confirm({
      message: "Scaffold standard CRUD methods now (list, create, getById, update, remove)?",
      initialValue: false,
    });
    scaffoldCrud = !p.isCancel(answer) && answer;
  }

  if (scaffoldCrud) {
    logCrudResult(await addCrudMethods(route, root));
  } else {
    p.log.info("Run `bun run add-method` to give it a GET/POST/etc.");
  }
}

async function runRemoveRoute(args: string[]): Promise<void> {
  let [name] = args;

  if (!name) {
    name = await promptForRouteName("create-backon remove-route");
  }

  const shouldRemove = await p.confirm({
    message: `Remove src/endpoints/${name} and unmount it? This deletes the folder.`,
    initialValue: false,
  });
  if (p.isCancel(shouldRemove) || !shouldRemove) {
    p.cancel("Cancelled.");
    process.exit(0);
  }

  const { route, root, removedDir } = await removeRoute(name);
  p.log.success(`Removed ${removedDir} and unmounted "${route}" in ${root}`);
}

async function runListRoutes(): Promise<void> {
  const { root, routes } = await listRoutes();
  if (routes.length === 0) {
    p.log.info(`No routes mounted in ${root}.`);
    return;
  }
  const summaries = await listEndpointsWithMethods();
  p.note(formatEndpointsDashboard(summaries), `Endpoints in ${root}`);
}

async function runDoctorCommand(): Promise<void> {
  const { root, issues } = await runDoctor();
  if (issues.length === 0) {
    p.log.success(`No issues found in ${root}.`);
    return;
  }
  p.log.warn(`${issues.length} issue(s) found in ${root}:\n${issues.map((issue) => `  - ${issue.detail}`).join("\n")}`);
  process.exitCode = 1;
}

/**
 * Read-only: db status, every endpoint and its methods, and a doctor
 * summary, in one shot. No prompts, no writes — `bun run server-config` is
 * where anything actually changes.
 */
async function runProjectOverview(): Promise<void> {
  p.intro("create-backon project");

  const { root } = await detectProject();
  const dbStatus = await detectDbStatus();
  const summaries = await listEndpointsWithMethods();
  const { issues } = await runDoctor();

  p.note(dbStatus.summary, "Database");
  p.note(formatEndpointsDashboard(summaries), `Endpoints in ${root}`);

  if (issues.length > 0) {
    p.log.warn(`${issues.length} issue(s) between src/endpoints/ and index — run \`bun run doctor\` for details.`);
  } else {
    p.log.success("No drift between src/endpoints/ and index.");
  }

  p.outro("Manage endpoints and methods with `bun run server-config`.");
}

// ---------------------------------------------------------------------------
// add-table / remove-table / server-config's table actions — schema.ts's
// interactive editor. Gated to "neon"/"postgres" (the only two db choices
// schema.ts/drizzle.config.ts get scaffolded for — see templates/db.ts's
// hasSchemaSupport field); SQLite and "none" fail with a clear message
// rather than silently no-opping.
// ---------------------------------------------------------------------------

async function requireSchemaSupport(): Promise<void> {
  const status = await detectDbStatus();
  if (status.driver === "neon" || status.driver === "postgres") return;
  throw new Error(
    `Schema management needs a "neon" or "postgres" db driver (src/config/db reports "${status.driver}") — ` +
      `SQLite and "none" use a different schema dialect (or none at all) and aren't supported here yet.`
  );
}

async function ensureSchemaSupport(): Promise<boolean> {
  try {
    await requireSchemaSupport();
    return true;
  } catch (err) {
    p.log.error(err instanceof Error ? err.message : String(err));
    return false;
  }
}

async function readSchemaTables(): Promise<ParsedTable[]> {
  const { root, ext } = await detectProject();
  try {
    const contents = await readFile(join(root, "src/config", `schema.${ext}`), "utf-8");
    return parseSchemaTables(contents);
  } catch {
    return [];
  }
}

/** Type-specific default prompt — returns pre-rendered modifier fragment, "" for none, or null on cancel. */
async function promptDefaultExpr(type: ColumnType, ui: TuiPromptUI = clackUI): Promise<string | null> {
  if (type === "serial") return "";
  if (type === "timestamp" || type === "date") {
    const v = await ui.confirm({ message: "Default to now()?", initialValue: false });
    if (ui.isCancel(v)) return null;
    return v ? ".defaultNow()" : "";
  }
  if (type === "uuid") {
    const v = await ui.confirm({ message: "Default to a random UUID?", initialValue: false });
    if (ui.isCancel(v)) return null;
    return v ? ".defaultRandom()" : "";
  }
  if (type === "boolean") {
    const v = await ui.select({
      message: "Default value",
      options: [
        { value: "none", label: "None" },
        { value: "true", label: "true" },
        { value: "false", label: "false" },
      ],
      initialValue: "none",
    });
    if (ui.isCancel(v)) return null;
    return v === "none" ? "" : `.default(${v})`;
  }
  if (type === "jsonb") {
    const v = await ui.select({
      message: "Default JSON value",
      options: [
        { value: "none", label: "None" },
        { value: "{}", label: "{} (empty object)" },
        { value: "[]", label: "[] (empty array)" },
      ],
      initialValue: "none",
    });
    if (ui.isCancel(v)) return null;
    return v === "none" ? "" : `.default(${v})`;
  }
  // text / varchar / integer / numeric / real
  const isNumber = type === "integer" || type === "real";
  const v = await ui.text({
    message: "Default value (blank for none)",
    placeholder: isNumber ? "e.g. 0" : type === "numeric" ? "e.g. 0.00" : "e.g. pending",
    validate: isNumber
      ? (value) => (value && Number.isNaN(Number(value)) ? `"${value}" isn't a valid number.` : undefined)
      : undefined,
  });
  if (ui.isCancel(v)) return null;
  if (!v) return "";
  if (isNumber) return `.default(${Number(v)})`;
  return `.default(${JSON.stringify(v)})`;
}

/** Collects a single column definition (used by both table creation and `add-column`). */
async function promptSingleColumn(
  name: string,
  existingTables: ParsedTable[],
  defaultRequired = true,
  ui: TuiPromptUI = clackUI
): Promise<ColumnSpec | null> {
  const refTables = existingTables.filter((t) => t.columns.some((c) => c.key === "id"));
  let references: string | undefined;
  let referenceType: "integer" | "uuid" | undefined;
  let onDelete: OnDeleteAction | undefined;
  if (refTables.length > 0) {
    const refChoice = await ui.select({
      message: `Does "${name}" reference another table's id?`,
      options: [
        { value: "__none__", label: "No" },
        ...refTables.map((t) => ({ value: t.identifier, label: t.identifier })),
      ],
      initialValue: "__none__",
    });
    if (ui.isCancel(refChoice)) return null;
    if (refChoice !== "__none__") {
      references = refChoice;
      const targetTable = refTables.find((t) => t.identifier === refChoice);
      const idCol = targetTable?.columns.find((c) => c.key === "id");
      referenceType = idCol?.type === "uuid" ? "uuid" : "integer";
      const deleteChoice = await ui.select({
        message: "On referenced row delete",
        options: [
          { value: "__none__", label: "Default (no action)" },
          ...ON_DELETE_ACTIONS.map((a) => ({ value: a, label: a })),
        ],
        initialValue: "cascade",
      });
      if (ui.isCancel(deleteChoice)) return null;
      if (deleteChoice !== "__none__") onDelete = deleteChoice as OnDeleteAction;
    }
  }

  let type: ColumnType = referenceType ?? "integer";
  let varcharLength: number | undefined;
  let defaultExpr = "";
  if (!references) {
    const typeChoice = await ui.select({
      message: "Column type",
      options: COLUMN_TYPES.map((t) => ({ value: t, label: t })),
    });
    if (ui.isCancel(typeChoice)) return null;
    type = typeChoice;

    if (type === "varchar") {
      const lenInput = await ui.text({
        message: "Max varchar length",
        initialValue: "255",
        validate: (value) => {
          const n = Number(value);
          return !value || !Number.isInteger(n) || n <= 0 ? "Enter a positive integer." : undefined;
        },
      });
      if (ui.isCancel(lenInput)) return null;
      varcharLength = Number(lenInput);
    }

    const expr = await promptDefaultExpr(type, ui);
    if (expr === null) return null;
    defaultExpr = expr;
  }

  const notNull = await ui.confirm({ message: "Required (NOT NULL)?", initialValue: defaultRequired });
  if (ui.isCancel(notNull)) return null;
  const unique = await ui.confirm({ message: "Unique?", initialValue: false });
  if (ui.isCancel(unique)) return null;

  return { name, type, notNull, unique, defaultExpr, varcharLength, references, referenceType, onDelete };
}

/** Full column-collection loop for one table — stops on a blank column name, propagates a cancel as `null`. */
async function promptForColumns(
  existingTables: ParsedTable[],
  existingKeys: string[] = [],
  ui: TuiPromptUI = clackUI
): Promise<ColumnSpec[] | null> {
  const columns: ColumnSpec[] = [];
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const nameProbe = await ui.text({
      message: columns.length === 0 ? "First column name (blank to finish)" : "Another column? (blank to finish)",
      placeholder: columns.length === 0 ? "e.g. email" : "",
      validate: (value) => {
        if (!value) return undefined;
        const key = columnIdentifier(value);
        if (existingKeys.includes(key) || columns.some((c) => columnIdentifier(c.name) === key)) {
          return `"${key}" is already a column on this table.`;
        }
        return undefined;
      },
    });
    if (ui.isCancel(nameProbe)) return null;
    if (!nameProbe) break;

    const spec = await promptSingleColumn(nameProbe, existingTables, true, ui);
    if (spec === null) return null;
    columns.push(spec);
  }

  return columns;
}

/** Full table-collection flow: name, id primary key, timestamps preset, and columns. */
async function collectTableSpec(
  existingTables: ParsedTable[],
  forcedName?: string,
  ui: TuiPromptUI = clackUI
): Promise<TableSpec | null> {
  let name = forcedName;
  if (name) {
    const id = tableIdentifier(name);
    if (existingTables.some((t) => t.identifier === id)) {
      throw new Error(`"${id}" already exists.`);
    }
  } else {
    const answer = await ui.text({
      message: "New table name",
      placeholder: "e.g. users",
      validate: (value) => {
        if (!value) return "Required.";
        if (existingTables.some((t) => t.identifier === tableIdentifier(value))) {
          return `"${tableIdentifier(value)}" already exists.`;
        }
        return undefined;
      },
    });
    if (ui.isCancel(answer)) return null;
    name = answer;
  }

  const includeId = await ui.confirm({
    message: "Add an auto-increment id primary key column?",
    initialValue: true,
  });
  if (ui.isCancel(includeId)) return null;

  const includeTimestamps = await ui.confirm({
    message: "Add createdAt / updatedAt timestamp columns?",
    initialValue: true,
  });
  if (ui.isCancel(includeTimestamps)) return null;

  const columns = await promptForColumns(existingTables, includeId ? ["id"] : [], ui);
  if (columns === null) return null;

  return { name, includeId, includeTimestamps, columns };
}

/** Interactive wizard for a many-to-many junction table pairing two existing tables. */
async function collectJunctionTableSpec(
  existingTables: ParsedTable[],
  ui: TuiPromptUI = clackUI
): Promise<TableSpec | null> {
  const refTables = existingTables.filter((t) => t.columns.some((c) => c.key === "id"));
  if (refTables.length < 2) {
    throw new Error("Need at least 2 existing tables with an id column to create a junction table.");
  }

  const leftTable = await ui.select({
    message: "First table",
    options: refTables.map((t) => ({ value: t.identifier, label: t.identifier })),
  });
  if (ui.isCancel(leftTable)) return null;

  const rightTable = await ui.select({
    message: "Second table",
    options: refTables.map((t) => ({ value: t.identifier, label: t.identifier })),
  });
  if (ui.isCancel(rightTable)) return null;

  const defaultName = `${leftTable}_${rightTable}`;
  const name = await ui.text({
    message: "Junction table name",
    initialValue: defaultName,
    validate: (value) => {
      if (!value) return "Required.";
      if (existingTables.some((t) => t.identifier === tableIdentifier(value))) {
        return `"${tableIdentifier(value)}" already exists.`;
      }
      return undefined;
    },
  });
  if (ui.isCancel(name)) return null;

  const onDelete = await ui.select({
    message: "Cascade behavior when either referenced row is deleted",
    options: ON_DELETE_ACTIONS.map((a) => ({ value: a, label: a })),
    initialValue: "cascade" as OnDeleteAction,
  });
  if (ui.isCancel(onDelete)) return null;

  const includeTimestamps = await ui.confirm({
    message: "Add createdAt / updatedAt timestamp columns?",
    initialValue: true,
  });
  if (ui.isCancel(includeTimestamps)) return null;

  const addExtra = await ui.confirm({
    message: "Add extra attributes to the junction table (e.g. role, quantity)?",
    initialValue: false,
  });
  if (ui.isCancel(addExtra)) return null;

  const baseSpec = buildJunctionTableSpec({ leftTable, rightTable, name, includeTimestamps, onDelete });
  let extraColumns: ColumnSpec[] = [];
  if (addExtra) {
    const cols = await promptForColumns(
      existingTables,
      baseSpec.columns.map((c) => columnIdentifier(c.name)),
      ui
    );
    if (cols === null) return null;
    extraColumns = cols;
  }

  return buildJunctionTableSpec({ leftTable, rightTable, name, includeTimestamps, onDelete, extraColumns });
}

async function runAddTable(args: string[]): Promise<void> {
  p.intro("create-backon add-table");
  if (!(await ensureSchemaSupport())) return;

  const junctionFlag = args.includes("--junction");
  const positional = args.filter((a) => a !== "--junction");
  const [forcedName] = positional;
  let existingTables = await readSchemaTables();
  let first = true;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      const spec =
        first && junctionFlag
          ? await collectJunctionTableSpec(existingTables)
          : await collectTableSpec(existingTables, first ? forcedName : undefined);
      first = false;
      if (!spec) {
        p.cancel("Cancelled.");
        return;
      }

      const { filePath, identifier } = await addTable(spec);
      p.log.success(`Added table "${identifier}" to ${filePath}. Run \`bun run db:generate\` to create a migration for it.`);
      existingTables = await readSchemaTables();
    } catch (err) {
      first = false;
      p.log.error(err instanceof Error ? err.message : String(err));
    }

    const again = await p.confirm({ message: "Add another table?", initialValue: false });
    if (p.isCancel(again) || !again) break;
  }

  p.outro("Done.");
}

async function runAddColumn(args: string[]): Promise<void> {
  p.intro("create-backon add-column");
  if (!(await ensureSchemaSupport())) return;

  const existingTables = await readSchemaTables();
  if (existingTables.length === 0) {
    p.log.info("No tables yet — run `bun run add-table` first.");
    return;
  }

  const [forcedTable, forcedCol] = args;
  let tableId: string;
  if (forcedTable) {
    const candidate = tableIdentifier(forcedTable);
    const match = existingTables.find((t) => t.identifier === candidate || t.identifier === forcedTable);
    if (!match) {
      p.log.error(`No table "${forcedTable}" found.`);
      return;
    }
    tableId = match.identifier;
  } else {
    const choice = await p.select({
      message: "Add a column to which table?",
      options: existingTables.map((t) => ({ value: t.identifier, label: `${t.identifier} (${t.columns.length} columns)` })),
    });
    if (p.isCancel(choice)) {
      p.cancel("Cancelled.");
      return;
    }
    tableId = choice;
  }

  const target = existingTables.find((t) => t.identifier === tableId)!;
  let colName = forcedCol;
  if (!colName) {
    const answer = await p.text({
      message: "Column name",
      placeholder: "e.g. avatarUrl",
      validate: (value) => {
        if (!value) return "Required.";
        const key = columnIdentifier(value);
        if (target.columns.some((c) => c.key === key)) return `"${key}" already exists on ${tableId}.`;
        return undefined;
      },
    });
    if (p.isCancel(answer)) {
      p.cancel("Cancelled.");
      return;
    }
    colName = answer;
  }

  const spec = await promptSingleColumn(colName, existingTables);
  if (!spec) {
    p.cancel("Cancelled.");
    return;
  }

  const { columnKey, filePath } = await addColumn(tableId, spec);
  p.log.success(`Added column "${columnKey}" to "${tableId}" in ${filePath}.`);
  p.outro("Run `bun run db:generate` to create a migration.");
}

async function runRemoveTable(args: string[]): Promise<void> {
  p.intro("create-backon remove-table");
  if (!(await ensureSchemaSupport())) return;

  const existingTables = await readSchemaTables();
  if (existingTables.length === 0) {
    p.log.info("No tables yet.");
    return;
  }

  const [forcedName] = args;
  let identifier: string;
  if (forcedName) {
    identifier = tableIdentifier(forcedName);
    if (!existingTables.some((t) => t.identifier === identifier)) {
      p.log.error(`No table "${identifier}" found.`);
      return;
    }
  } else {
    const choice = await p.select({
      message: "Remove which table?",
      options: existingTables.map((t) => ({ value: t.identifier, label: `${t.identifier} (${t.columns.length} columns)` })),
    });
    if (p.isCancel(choice)) {
      p.cancel("Cancelled.");
      return;
    }
    identifier = choice;
  }

  const confirmed = await p.confirm({
    message: `Remove table "${identifier}" from schema.ts? This only edits the file — nothing is dropped from the actual database until you run a migration.`,
    initialValue: false,
  });
  if (p.isCancel(confirmed) || !confirmed) {
    p.cancel("Cancelled.");
    return;
  }

  try {
    const { filePath } = await removeTable(identifier);
    p.log.success(`Removed "${identifier}" from ${filePath}. Run \`bun run db:generate\` to create a migration for this change.`);
  } catch (err) {
    p.log.error(err instanceof Error ? err.message : String(err));
  }

  p.outro("Done.");
}

/** server-config's single-shot version of runAddTable() — runs against any PromptUI (in-TUI modals or @clack/prompts). */
async function serverConfigAddTable(existingTables: ParsedTable[], ui: TuiPromptUI = clackUI): Promise<string | void> {
  const spec = await collectTableSpec(existingTables, undefined, ui);
  if (!spec) return "Cancelled.";
  const { identifier } = await addTable(spec);
  return `Added table "${identifier}" (run \`bun run db:generate\` next)`;
}

async function serverConfigAddJunctionTable(existingTables: ParsedTable[], ui: TuiPromptUI = clackUI): Promise<string | void> {
  const spec = await collectJunctionTableSpec(existingTables, ui);
  if (!spec) return "Cancelled.";
  const { identifier } = await addTable(spec);
  return `Added junction table "${identifier}" (run \`bun run db:generate\` next)`;
}

async function serverConfigAddColumn(
  existingTables: ParsedTable[],
  forcedTable?: ParsedTable,
  ui: TuiPromptUI = clackUI
): Promise<string | void> {
  if (existingTables.length === 0) return "No tables yet — add a table first.";
  let target = forcedTable;
  if (!target) {
    const choice = await ui.select({
      message: "Add a column to which table?",
      options: existingTables.map((t) => ({ value: t.identifier, label: `${t.identifier} (${t.columns.length} columns)` })),
    });
    if (ui.isCancel(choice)) return "Cancelled.";
    target = existingTables.find((t) => t.identifier === choice);
  }
  if (!target) return;

  const colName = await ui.text({
    message: `New column name on "${target.identifier}"`,
    placeholder: "e.g. avatarUrl",
    validate: (value) => {
      if (!value) return "Required.";
      const key = columnIdentifier(value);
      if (target!.columns.some((c) => c.key === key)) return `"${key}" already exists on ${target!.identifier}.`;
      return undefined;
    },
  });
  if (ui.isCancel(colName)) return "Cancelled.";

  const spec = await promptSingleColumn(colName, existingTables, true, ui);
  if (!spec) return "Cancelled.";

  const { columnKey } = await addColumn(target.identifier, spec);
  return `Added column "${target.identifier}.${columnKey}"`;
}

async function serverConfigRemoveTable(
  existingTables: ParsedTable[],
  forcedTable?: ParsedTable,
  ui: TuiPromptUI = clackUI
): Promise<string | void> {
  if (existingTables.length === 0) return "No tables yet.";
  let choice = forcedTable?.identifier;
  if (!choice) {
    const picked = await ui.select({
      message: "Remove which table?",
      options: existingTables.map((t) => ({ value: t.identifier, label: `${t.identifier} (${t.columns.length} columns)` })),
    });
    if (ui.isCancel(picked)) return "Cancelled.";
    choice = picked;
  }
  const confirmed = await ui.confirm({
    message: `Remove table "${choice}" from schema.ts? Nothing is dropped from the database until you run a migration.`,
    initialValue: false,
  });
  if (ui.isCancel(confirmed) || !confirmed) return "Cancelled.";
  await removeTable(choice);
  return `Removed table "${choice}"`;
}

function suggestMethodName(verb: HttpVerb, path: string): string {
  const params = paramNamesFromPath(path);
  if (verb === "get" && params.length === 0) return "list";
  if (verb === "get") return `getBy${pascalCase(params[0] ?? "id")}`;
  if (verb === "post") return "create";
  if (verb === "put" || verb === "patch") return "update";
  return "remove";
}

const IDENTIFIER_PATTERN = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;

/**
 * Interactive, loops until the user's done: shows every endpoint and the
 * methods it already has (colored by verb), then either picks one to add
 * to or spins up a new blank one, then walks through verb/path/name/schema
 * choices for a single method. Kept separate from add-route/remove-route on
 * purpose — those stay simple whole-endpoint create/delete for scripted use.
 */
async function runAddMethod(): Promise<void> {
  p.intro("create-backon add-method");

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const { root, routes } = await listRoutes();
    const summaries = await listEndpointsWithMethods();
    p.note(formatEndpointsDashboard(summaries), `Endpoints in ${root}`);

    const routeChoice = await p.select({
      message: "Add a method to which endpoint?",
      options: [
        ...routes.map((route) => ({ value: route, label: route })),
        { value: "__new__", label: "+ New blank endpoint" },
      ],
    });
    if (p.isCancel(routeChoice)) {
      p.cancel("Cancelled.");
      return;
    }

    let route = routeChoice;
    if (route === "__new__") {
      const name = await p.text({
        message: "New endpoint name",
        placeholder: "e.g. users",
        validate: (value) => (!value ? "Required." : undefined),
      });
      if (p.isCancel(name)) {
        p.cancel("Cancelled.");
        return;
      }
      const added = await addRoute(name);
      route = added.route;
      p.log.success(`Added blank endpoint src/endpoints/${route}`);
    }

    const verb = await p.select({
      message: "HTTP method",
      options: HTTP_VERBS.map((v) => ({ value: v, label: v.toUpperCase() })),
    });
    if (p.isCancel(verb)) {
      p.cancel("Cancelled.");
      return;
    }

    const defaultPath = verb === "get" || verb === "post" ? "/" : "/:id";
    const path = await p.text({
      message: "Path (relative to this endpoint's mount)",
      placeholder: defaultPath,
      initialValue: defaultPath,
      validate: (value) => (!value?.startsWith("/") ? 'Must start with "/".' : undefined),
    });
    if (p.isCancel(path)) {
      p.cancel("Cancelled.");
      return;
    }

    const existingMethods = summaries.find((s) => s.route === route)?.methods ?? [];
    const defaultName = suggestMethodName(verb, path);
    const name = await p.text({
      message: "Name (controller export + service function)",
      placeholder: defaultName,
      initialValue: defaultName,
      validate: (value) => {
        if (!value || !IDENTIFIER_PATTERN.test(value)) return "Must be a valid identifier.";
        if (existingMethods.some((m) => m.name === value)) return `"${value}" is already used in this endpoint.`;
        return undefined;
      },
    });
    if (p.isCancel(name)) {
      p.cancel("Cancelled.");
      return;
    }

    let needsBody = false;
    if (verb === "post" || verb === "put" || verb === "patch") {
      const answer = await p.confirm({ message: "Validate a request body?", initialValue: true });
      if (p.isCancel(answer)) {
        p.cancel("Cancelled.");
        return;
      }
      needsBody = answer;
    }

    const needsQuery = await p.confirm({ message: "Validate query params?", initialValue: false });
    if (p.isCancel(needsQuery)) {
      p.cancel("Cancelled.");
      return;
    }

    const spec: MethodSpec = { verb, path, name, needsBody, needsQuery };
    try {
      const { filesWritten } = await addMethod(route, spec);
      p.log.success(`Added ${verb.toUpperCase()} ${path} → ${name} in src/endpoints/${route} (${filesWritten.length} files)`);
    } catch (err) {
      p.log.error(err instanceof Error ? err.message : String(err));
    }

    const again = await p.confirm({ message: "Add another method?", initialValue: true });
    if (p.isCancel(again) || !again) break;
  }

  p.outro("Done.");
}

// ---------------------------------------------------------------------------
// server-config: the interactive endpoint/method manager. Each of these is
// a single, self-contained step (no intro/outro of its own, no "add
// another?" loop of its own) — runServerConfig()'s own while loop is what
// repeats, and it re-reads the endpoint list fresh every iteration so any
// step's changes are immediately visible to the next one.
// ---------------------------------------------------------------------------

async function serverConfigAddEndpoint(ui: TuiPromptUI = clackUI): Promise<string> {
  const name = await ui.text({
    message: "New endpoint name",
    placeholder: "e.g. users",
    validate: (value) => (!value ? "Required." : undefined),
  });
  if (ui.isCancel(name)) return "Cancelled.";
  const { route } = await addRoute(name);

  const scaffoldCrud = await ui.confirm({
    message: `Added /${route}. Scaffold standard CRUD methods (list, create, getById, update, remove)?`,
    initialValue: false,
  });
  if (!ui.isCancel(scaffoldCrud) && scaffoldCrud) {
    const result = await addCrudMethods(route);
    return `Added /${route} with CRUD (${result.added.join(", ") || "none"})`;
  }
  return `Added endpoint /${route}`;
}

async function serverConfigRemoveEndpoint(
  summaries: EndpointSummary[],
  forced?: EndpointSummary,
  ui: TuiPromptUI = clackUI
): Promise<string> {
  if (summaries.length === 0) return "No endpoints yet.";
  let route = forced?.route;
  if (!route) {
    const picked = await ui.select({
      message: "Remove which endpoint?",
      options: summaries.map((s) => ({ value: s.route, label: s.route })),
    });
    if (ui.isCancel(picked)) return "Cancelled.";
    route = picked;
  }
  const confirmed = await ui.confirm({
    message: `Remove src/endpoints/${route} and unmount it? This deletes the folder.`,
    initialValue: false,
  });
  if (ui.isCancel(confirmed) || !confirmed) return "Cancelled.";
  await removeRoute(route);
  return `Removed endpoint /${route}`;
}

async function collectMethodSchemas(
  name: string,
  path: string,
  verb: HttpVerb,
  defaults: { needsBody?: boolean; needsQuery?: boolean; needsResponse?: boolean },
  ui: TuiPromptUI
): Promise<Omit<MethodSpec, "verb" | "path" | "name"> | null> {
  const pathParams = paramNamesFromPath(path);
  let paramsSpec: ObjectSpec | undefined;
  if (pathParams.length > 0) {
    const customParams = await ui.confirm({
      message: `Configure path param types (${pathParams.join(", ")}) instead of default string?`,
      initialValue: false,
    });
    if (ui.isCancel(customParams)) return null;
    if (customParams) {
      const built = await buildParamsInTui(pathParams, ui);
      if (!built) return null;
      paramsSpec = built;
    }
  }

  let needsBody = false;
  let bodySpec: ObjectSpec | undefined;
  if (verb === "post" || verb === "put" || verb === "patch") {
    const answer = await ui.confirm({ message: "Validate a request body?", initialValue: defaults.needsBody ?? true });
    if (ui.isCancel(answer)) return null;
    needsBody = answer;
    if (needsBody) {
      const buildNow = await ui.confirm({ message: "Build body schema fields now?", initialValue: false });
      if (ui.isCancel(buildNow)) return null;
      if (buildNow) bodySpec = (await buildSchemaInTui("body", `${name}BodySchema`, ui)) ?? undefined;
    }
  }

  const needsQuery = await ui.confirm({ message: "Validate query params?", initialValue: defaults.needsQuery ?? false });
  if (ui.isCancel(needsQuery)) return null;
  let querySpec: ObjectSpec | undefined;
  if (needsQuery) {
    const buildNow = await ui.confirm({ message: "Build query schema fields now?", initialValue: false });
    if (ui.isCancel(buildNow)) return null;
    if (buildNow) querySpec = (await buildSchemaInTui("query", `${name}QuerySchema`, ui)) ?? undefined;
  }

  const needsResponse = await ui.confirm({
    message: "Add a response schema (docs, typed client & validation)?",
    initialValue: defaults.needsResponse ?? false,
  });
  if (ui.isCancel(needsResponse)) return null;
  let responseSpec: ObjectSpec | undefined;
  if (needsResponse) {
    const buildNow = await ui.confirm({ message: "Build response schema fields now?", initialValue: false });
    if (ui.isCancel(buildNow)) return null;
    if (buildNow) responseSpec = (await buildSchemaInTui("response", `${name}ResponseSchema`, ui)) ?? undefined;
  }

  return { needsBody, needsQuery, needsResponse, paramsSpec, bodySpec, querySpec, responseSpec };
}

async function serverConfigAddMethod(
  summaries: EndpointSummary[],
  preferred?: EndpointSummary,
  ui: TuiPromptUI = clackUI
): Promise<string> {
  const routeChoice = await ui.select({
    message: "Add a method to which endpoint?",
    initialValue: preferred?.route ?? summaries[0]?.route ?? "__new__",
    options: [
      ...summaries.map((s) => ({ value: s.route, label: s.route })),
      { value: "__new__", label: "+ New blank endpoint" },
    ],
  });
  if (ui.isCancel(routeChoice)) return "Cancelled.";

  let route = routeChoice;
  let existingMethods = summaries.find((s) => s.route === route)?.methods ?? [];
  if (route === "__new__") {
    const name = await ui.text({
      message: "New endpoint name",
      placeholder: "e.g. users",
      validate: (value) => (!value ? "Required." : undefined),
    });
    if (ui.isCancel(name)) return "Cancelled.";
    const added = await addRoute(name);
    route = added.route;
    existingMethods = [];
  }

  const verb = await ui.select({
    message: "HTTP method",
    options: HTTP_VERBS.map((v) => ({ value: v, label: v.toUpperCase() })),
  });
  if (ui.isCancel(verb)) return "Cancelled.";

  const defaultPath = verb === "get" || verb === "post" ? "/" : "/:id";
  const path = await ui.text({
    message: "Path (relative to this endpoint's mount)",
    placeholder: defaultPath,
    initialValue: defaultPath,
    validate: (value) => {
      if (!value?.startsWith("/")) return 'Must start with "/".';
      if (existingMethods.some((m) => m.verb === verb && m.path === value)) {
        return `${verb.toUpperCase()} ${value} is already mounted on /${route}.`;
      }
      return undefined;
    },
  });
  if (ui.isCancel(path)) return "Cancelled.";

  const defaultName = suggestMethodName(verb, path);
  const name = await ui.text({
    message: "Name (controller export + service function)",
    placeholder: defaultName,
    initialValue: defaultName,
    validate: (value) => {
      if (!value || !IDENTIFIER_PATTERN.test(value)) return "Must be a valid identifier.";
      if (existingMethods.some((m) => m.name === value)) return `"${value}" is already used in this endpoint.`;
      return undefined;
    },
  });
  if (ui.isCancel(name)) return "Cancelled.";

  const schemas = await collectMethodSchemas(name, path, verb, { needsBody: true, needsQuery: false, needsResponse: false }, ui);
  if (!schemas) return "Cancelled.";

  const spec: MethodSpec = { verb, path, name, ...schemas };
  await addMethod(route, spec);
  return `Added ${verb.toUpperCase()} /${route}${path === "/" ? "" : path} → ${name}()`;
}

/** Endpoints with at least one method — remove/modify both operate on an existing method, so an endpoint with none isn't a valid choice for either. */
async function selectEndpointWithMethods(
  summaries: EndpointSummary[],
  message: string,
  preferred?: EndpointSummary,
  ui: TuiPromptUI = clackUI
): Promise<EndpointSummary | null> {
  const withMethods = summaries.filter((s) => s.methods.length > 0);
  if (withMethods.length === 0) return null;
  if (preferred && preferred.methods.length > 0) return preferred;
  const route = await ui.select({
    message,
    options: withMethods.map((s) => ({ value: s.route, label: s.route })),
  });
  if (ui.isCancel(route)) return null;
  return withMethods.find((s) => s.route === route) ?? null;
}

async function selectMethod(
  endpoint: EndpointSummary,
  message: string,
  ui: TuiPromptUI = clackUI
): Promise<EndpointMethod | null> {
  const choice = await ui.select({
    message,
    options: endpoint.methods.map((m) => ({
      value: `${m.verb}:${m.path}`,
      label: `${m.verb.toUpperCase()} ${m.path} → ${m.name}`,
    })),
  });
  if (ui.isCancel(choice)) return null;
  // Split on the FIRST colon only — a path itself can contain no colons
  // outside of :param segments, but this keeps the parse correct even if
  // that ever changes, since verb never contains one.
  const [verb, path] = choice.split(/:(.*)/s) as [HttpVerb, string];
  return endpoint.methods.find((m) => m.verb === verb && m.path === path) ?? null;
}

async function serverConfigRemoveMethod(
  summaries: EndpointSummary[],
  preferred?: EndpointSummary,
  ui: TuiPromptUI = clackUI
): Promise<string> {
  if (!summaries.some((s) => s.methods.length > 0)) return "No methods yet — add one first.";
  const endpoint = await selectEndpointWithMethods(summaries, "Remove a method from which endpoint?", preferred, ui);
  if (!endpoint) return "Cancelled.";
  const method = await selectMethod(endpoint, `Remove which method from /${endpoint.route}?`, ui);
  if (!method) return "Cancelled.";

  const confirmed = await ui.confirm({
    message: `Remove ${method.verb.toUpperCase()} ${method.path} (${method.name}) from ${endpoint.route}?`,
    initialValue: false,
  });
  if (ui.isCancel(confirmed) || !confirmed) return "Cancelled.";

  const { removed } = await removeMethod(endpoint.route, method.verb, method.path);
  return `Removed ${removed.verb.toUpperCase()} ${removed.path} (${removed.name})`;
}

/** Edits a method's verb/path/name/validation in place: a checked removeMethod() + addMethod() pair, not a separate codegen path. */
async function serverConfigModifyMethod(
  summaries: EndpointSummary[],
  preferred?: EndpointSummary,
  ui: TuiPromptUI = clackUI
): Promise<string> {
  if (!summaries.some((s) => s.methods.length > 0)) return "No methods yet — add one first.";
  const endpoint = await selectEndpointWithMethods(summaries, "Modify a method on which endpoint?", preferred, ui);
  if (!endpoint) return "Cancelled.";
  const old = await selectMethod(endpoint, `Modify which method on /${endpoint.route}?`, ui);
  if (!old) return "Cancelled.";

  const { needsBody: oldNeedsBody, needsQuery: oldNeedsQuery, needsResponse: oldNeedsResponse } = await detectMethodValidation(
    endpoint.route,
    old.name
  );
  const others = endpoint.methods.filter((m) => m !== old);

  const verb = await ui.select({
    message: "HTTP method",
    initialValue: old.verb,
    options: HTTP_VERBS.map((v) => ({ value: v, label: v.toUpperCase() })),
  });
  if (ui.isCancel(verb)) return "Cancelled.";

  const path = await ui.text({
    message: "Path (relative to this endpoint's mount)",
    initialValue: old.path,
    validate: (value) => {
      if (!value?.startsWith("/")) return 'Must start with "/".';
      if (others.some((m) => m.verb === verb && m.path === value)) {
        return `${verb.toUpperCase()} ${value} is already used by another method on this endpoint.`;
      }
      return undefined;
    },
  });
  if (ui.isCancel(path)) return "Cancelled.";

  const name = await ui.text({
    message: "Name (controller export + service function)",
    initialValue: old.name,
    validate: (value) => {
      if (!value || !IDENTIFIER_PATTERN.test(value)) return "Must be a valid identifier.";
      if (others.some((m) => m.name === value)) return `"${value}" is already used in this endpoint.`;
      return undefined;
    },
  });
  if (ui.isCancel(name)) return "Cancelled.";

  const schemas = await collectMethodSchemas(
    name,
    path,
    verb,
    { needsBody: oldNeedsBody, needsQuery: oldNeedsQuery, needsResponse: oldNeedsResponse },
    ui
  );
  if (!schemas) return "Cancelled.";

  const proceed = await ui.confirm({
    message: `Apply changes to ${old.verb.toUpperCase()} ${old.path} (${old.name})? This regenerates its controller/service stubs.`,
    initialValue: true,
  });
  if (ui.isCancel(proceed) || !proceed) return "Cancelled.";

  await removeMethod(endpoint.route, old.verb, old.path);
  await addMethod(endpoint.route, { verb, path, name, ...schemas });
  return `Updated ${old.verb.toUpperCase()} ${old.path} → ${verb.toUpperCase()} ${path} (${name})`;
}

async function serverConfigCrudFromTable(
  tables: ParsedTable[],
  forcedTable?: ParsedTable,
  ui: TuiPromptUI = clackUI
): Promise<string> {
  await requireSchemaSupport();
  const usable = tables.filter((t) => t.columns.some((c) => c.key === "id"));
  if (usable.length === 0) return "No tables with an id column yet — add a table first.";

  let table = forcedTable && forcedTable.columns.some((c) => c.key === "id") ? forcedTable : undefined;
  if (!table) {
    const picked = await ui.select({
      message: "Generate Drizzle CRUD endpoint from which table?",
      options: usable.map((t) => ({ value: t.identifier, label: `${t.identifier} (${t.sqlName})` })),
    });
    if (ui.isCancel(picked)) return "Cancelled.";
    table = usable.find((t) => t.identifier === picked);
  }
  if (!table) return "Cancelled.";

  const defaultRoute = toKebabCase(table.identifier);
  const routeName = await ui.text({
    message: `Endpoint route name for "${table.identifier}"`,
    initialValue: defaultRoute,
    validate: (v) => (!v ? "Required." : undefined),
  });
  if (ui.isCancel(routeName)) return "Cancelled.";

  const project = await detectProject();
  let authEnabled = false;
  try {
    await access(join(project.root, "src/endpoints/auth"));
    authEnabled = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const ownerColumns = table.columns.filter((column) => column.references === "users");
  let ownerScoped = false;
  let ownerColumn: string | undefined;
  if (authEnabled && ownerColumns.length > 0) {
    if (ownerColumns.length === 1) {
      ownerColumn = ownerColumns[0]!.key;
    } else {
      const selectedColumn = await ui.select({
        message: "Which users column owns this resource?",
        options: ownerColumns.map((column) => ({ value: column.key, label: column.key })),
      });
      if (ui.isCancel(selectedColumn)) return "Cancelled.";
      ownerColumn = selectedColumn;
    }
    const answer = await ui.confirm({
      message: `Restrict list, read, update, and delete to the signed-in user via "${ownerColumn}"?`,
      initialValue: true,
    });
    if (ui.isCancel(answer)) return "Cancelled.";
    ownerScoped = answer;
  }

  const res = await scaffoldCrudFromTable(table.identifier, routeName, project.root, { ownerScoped, ownerColumn });
  return `Generated Drizzle CRUD /${res.route} from table "${res.table}"`;
}

async function serverConfigAddAuth(ui: TuiPromptUI): Promise<string> {
  const project = await detectProject();
  if ((await runDoctor(project.root)).authStatus.detected) {
    return "An auth scaffold already exists. Review its status in the Project and Doctor tabs.";
  }

  const mode = await ui.select<AuthMode>({
    message: "Authentication mode",
    options: [
      {
        value: "cookie",
        label: "Cookie",
        hint: "httpOnly signed cookie; recommended for browser apps",
      },
      {
        value: "bearer",
        label: "Bearer token",
        hint: "return a JWT for API clients",
      },
    ],
    initialValue: "cookie",
  });
  if (ui.isCancel(mode)) return "Cancelled.";
  const preview = await previewAuthScaffold(mode, project.root);
  const confirmed = await ui.confirm({ message: preview, initialValue: true });
  if (ui.isCancel(confirmed) || !confirmed) return "Cancelled; no auth files were changed.";
  const result = await scaffoldAuth({ mode }, project.root);
  return `Added ${result.mode} auth scaffold${result.tableCreated ? " and users table" : ""}.`;
}

async function runServerConfig(): Promise<void> {
  if (process.stdin.isTTY && process.stdout.isTTY) {
    await runServerConfigTui({
      loadSnapshot: async () => {
        const project = await detectProject();
        const dbStatus = await detectDbStatus();
        const schemaCapable = dbStatus.driver === "neon" || dbStatus.driver === "postgres";
        const [endpoints, tables, doctor] = await Promise.all([
          listEndpointsWithMethods(),
          schemaCapable ? readSchemaTables() : Promise.resolve([]),
          runDoctor(),
        ]);
        return {
          root: project.root,
          framework: project.framework,
          language: project.ext === "ts" ? "TypeScript" : "JavaScript",
          dbStatus,
          schemaCapable,
          authStatus: doctor.authStatus,
          endpoints,
          tables,
          issues: doctor.issues,
        };
      },
      addEndpoint: (ui) => serverConfigAddEndpoint(ui),
      removeEndpoint: async (ep, ui) => serverConfigRemoveEndpoint(await listEndpointsWithMethods(), ep, ui),
      addCrud: async (ep, ui) => {
        if (!ep) return serverConfigAddEndpoint(ui);
        const result = await addCrudMethods(ep.route);
        return `Added CRUD to /${result.route}: ${result.added.join(", ") || "already present"}`;
      },
      addMethod: async (ep, ui) => serverConfigAddMethod(await listEndpointsWithMethods(), ep, ui),
      modifyMethod: async (ep, ui) => serverConfigModifyMethod(await listEndpointsWithMethods(), ep, ui),
      removeMethod: async (ep, ui) => serverConfigRemoveMethod(await listEndpointsWithMethods(), ep, ui),
      addTable: async (tables, ui) => {
        await requireSchemaSupport();
        return serverConfigAddTable(tables, ui);
      },
      addJunctionTable: async (tables, ui) => {
        await requireSchemaSupport();
        return serverConfigAddJunctionTable(tables, ui);
      },
      addColumn: async (tbl, tables, ui) => {
        await requireSchemaSupport();
        return serverConfigAddColumn(tables, tbl, ui);
      },
      removeTable: async (tbl, tables, ui) => {
        await requireSchemaSupport();
        return serverConfigRemoveTable(tables, tbl, ui);
      },
      addCrudFromTable: (tbl, tables, ui) => serverConfigCrudFromTable(tables, tbl, ui),
      addAuth: (ui) => serverConfigAddAuth(ui),
      generateClient: async () => {
        const { root, ext } = await detectProject();
        const res = spawnSync("bun", ["run", `scripts/generate-client.${ext}`], { cwd: root, encoding: "utf-8" });
        if (res.status !== 0) throw new Error((res.stderr || res.stdout || "generate-client failed").trim());
        return "Generated client/api." + ext;
      },
      generateDocs: async () => {
        const { root, ext } = await detectProject();
        const res = spawnSync("bun", ["run", `scripts/generate-docs.${ext}`], { cwd: root, encoding: "utf-8" });
        if (res.status !== 0) throw new Error((res.stderr || res.stdout || "generate-docs failed").trim());
        return "Generated openapi.json + docs.html";
      },
    });
    return;
  }

  p.intro("create-backon server-config");

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const { root } = await detectProject();
    const summaries = await listEndpointsWithMethods();
    p.note(formatEndpointsDashboard(summaries), `Endpoints in ${root}`);

    const dbStatus = await detectDbStatus();
    const schemaCapable = dbStatus.driver === "neon" || dbStatus.driver === "postgres";
    if (schemaCapable) {
      p.note(formatTablesDashboard(await readSchemaTables()), "Database tables");
    }

    const action = await p.select({
      message: "What do you want to do?",
      options: [
        { value: "add-endpoint", label: "Add a new endpoint" },
        { value: "crud-from-table", label: "Generate Drizzle CRUD endpoint from a table" },
        { value: "remove-endpoint", label: "Remove an endpoint" },
        { value: "add-method", label: "Add a method" },
        { value: "remove-method", label: "Remove a method" },
        { value: "modify-method", label: "Modify a method" },
        { value: "add-table", label: "Add a database table" },
        { value: "add-junction", label: "Add a junction table (M:N)" },
        { value: "add-column", label: "Add a column to a table" },
        { value: "remove-table", label: "Remove a database table" },
        { value: "add-auth", label: "Add cookie or bearer authentication" },
        { value: "exit", label: "Exit" },
      ],
    });
    if (p.isCancel(action) || action === "exit") break;

    try {
      let result: string | void = undefined;
      switch (action) {
        case "add-endpoint":
          result = await serverConfigAddEndpoint(clackUI);
          break;
        case "crud-from-table":
          if (await ensureSchemaSupport()) result = await serverConfigCrudFromTable(await readSchemaTables(), undefined, clackUI);
          break;
        case "remove-endpoint":
          result = await serverConfigRemoveEndpoint(summaries, undefined, clackUI);
          break;
        case "add-method":
          result = await serverConfigAddMethod(summaries, undefined, clackUI);
          break;
        case "remove-method":
          result = await serverConfigRemoveMethod(summaries, undefined, clackUI);
          break;
        case "modify-method":
          result = await serverConfigModifyMethod(summaries, undefined, clackUI);
          break;
        case "add-table":
          if (await ensureSchemaSupport()) result = await serverConfigAddTable(await readSchemaTables(), clackUI);
          break;
        case "add-junction":
          if (await ensureSchemaSupport()) result = await serverConfigAddJunctionTable(await readSchemaTables(), clackUI);
          break;
        case "add-column":
          if (await ensureSchemaSupport()) result = await serverConfigAddColumn(await readSchemaTables(), undefined, clackUI);
          break;
        case "remove-table":
          if (await ensureSchemaSupport()) result = await serverConfigRemoveTable(await readSchemaTables(), undefined, clackUI);
          break;
        case "add-auth":
          result = await serverConfigAddAuth(clackUI);
          break;
      }
      if (result) p.log.info(result);
    } catch (err) {
      p.log.error(err instanceof Error ? err.message : String(err));
    }
  }

  p.outro("Done.");
}

async function runScaffold(): Promise<void> {
  const answers = await runPrompts();
  const { root, filesWritten } = await generateProject(answers);

  const nextSteps =
    answers.projectName === "." ? "bun install\nbun run dev" : `cd ${answers.projectName}\nbun install\nbun run dev`;
  p.note(nextSteps, "Next steps");
  p.log.success(`Wrote ${filesWritten.length} files to ${root}`);
}

async function main() {
  const [subcommand, ...rest] = process.argv.slice(2);

  if (subcommand && ADD_ROUTE_SUBCOMMANDS.has(subcommand)) {
    await runAddRoute(rest);
    return;
  }
  if (subcommand && REMOVE_ROUTE_SUBCOMMANDS.has(subcommand)) {
    await runRemoveRoute(rest);
    return;
  }
  if (subcommand && LIST_ROUTES_SUBCOMMANDS.has(subcommand)) {
    await runListRoutes();
    return;
  }
  if (subcommand && DOCTOR_SUBCOMMANDS.has(subcommand)) {
    await runDoctorCommand();
    return;
  }
  if (subcommand && ADD_METHOD_SUBCOMMANDS.has(subcommand)) {
    await runAddMethod();
    return;
  }
  if (subcommand && PROJECT_SUBCOMMANDS.has(subcommand)) {
    await runProjectOverview();
    return;
  }
  if (subcommand && SERVER_CONFIG_SUBCOMMANDS.has(subcommand)) {
    await runServerConfig();
    return;
  }
  if (subcommand && ADD_TABLE_SUBCOMMANDS.has(subcommand)) {
    await runAddTable(rest);
    return;
  }
  if (subcommand && ADD_COLUMN_SUBCOMMANDS.has(subcommand)) {
    await runAddColumn(rest);
    return;
  }
  if (subcommand && REMOVE_TABLE_SUBCOMMANDS.has(subcommand)) {
    await runRemoveTable(rest);
    return;
  }

  await runScaffold();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
