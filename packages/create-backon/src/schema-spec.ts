/**
 * A description of a request or response shape as plain data, and the code
 * generator that turns it into a Zod schema. The TUI schema builder fills one
 * in field by field; CRUD generation builds one from a table's columns; the
 * auth scaffold writes its request bodies as one. All of them end up as the
 * same Zod source text through renderSchemaDeclaration().
 *
 * Generated code targets Zod 4 (z.uuid(), z.email(), z.int(), z.stringbool()).
 */

/** Where a schema applies. Decides coercion: query and path values always arrive as strings. */
export type SchemaContext = "body" | "query" | "params" | "response";

export type FieldKind =
  | "string"
  | "uuid"
  | "email"
  | "url"
  | "datetime"
  | "date"
  | "int"
  | "number"
  | "boolean"
  | "enum"
  | "array"
  | "object";

export interface FieldSpec {
  name: string;
  kind: FieldKind;
  optional?: boolean;
  nullable?: boolean;
  /** Literal used when the field is missing. A field with a default is optional on input. */
  default?: string | number | boolean;
  /**
   * Accept a string and convert it (z.coerce.number(), z.stringbool(),
   * z.coerce.date()). Query and path params are always coerced, so this only
   * matters for body fields, e.g. a form that posts numbers as text.
   */
  coerce?: boolean;
  /** String and array: minimum length. Number and int: minimum value. */
  min?: number;
  /** String and array: maximum length. Number and int: maximum value. */
  max?: number;
  positive?: boolean;
  nonnegative?: boolean;
  /** A regular expression source, without the slashes. */
  regex?: string;
  trim?: boolean;
  lowercase?: boolean;
  /** Enum choices. */
  values?: string[];
  /** Array element. Its own `name` is ignored. */
  items?: FieldSpec;
  /** Object members. */
  fields?: FieldSpec[];
}

export interface ObjectSpec {
  fields: FieldSpec[];
  /** Response only: the schema describes a list of these objects. */
  list?: boolean;
}

export interface KindInfo {
  kind: FieldKind;
  label: string;
  hint: string;
}

const ALL_KINDS: KindInfo[] = [
  { kind: "string", label: "Text", hint: "z.string()" },
  { kind: "uuid", label: "UUID", hint: "z.uuid()" },
  { kind: "email", label: "Email", hint: "z.email()" },
  { kind: "url", label: "URL", hint: "z.url()" },
  { kind: "int", label: "Whole number", hint: "z.int()" },
  { kind: "number", label: "Number (decimals allowed)", hint: "z.number()" },
  { kind: "boolean", label: "True / false", hint: "z.boolean()" },
  { kind: "datetime", label: "Date and time (ISO string)", hint: "z.iso.datetime()" },
  { kind: "date", label: "Date only (YYYY-MM-DD)", hint: "z.iso.date()" },
  { kind: "enum", label: "One of a fixed list", hint: "z.enum([...])" },
  { kind: "array", label: "List of values", hint: "z.array(...)" },
  { kind: "object", label: "Nested object", hint: "z.object({...})" },
];

/** The field kinds the builder offers for a context. Query strings and path segments can't carry lists or nested objects. */
export function kindsFor(ctx: SchemaContext): KindInfo[] {
  if (ctx === "query" || ctx === "params") {
    return ALL_KINDS.filter((k) => k.kind !== "array" && k.kind !== "object");
  }
  return ALL_KINDS;
}

export type Modifier = "min" | "max" | "regex" | "trim" | "lowercase" | "positive" | "nonnegative" | "coerce" | "default" | "nullable" | "optional";

/** Which options make sense for a kind in a context, so the builder only asks relevant questions. */
export function supportsModifier(kind: FieldKind, modifier: Modifier, ctx: SchemaContext): boolean {
  const isString = kind === "string" || kind === "email" || kind === "url";
  const isNumber = kind === "int" || kind === "number";
  switch (modifier) {
    case "min":
    case "max":
      return isString || isNumber || kind === "array";
    case "regex":
    case "trim":
    case "lowercase":
      return isString && ctx !== "response";
    case "positive":
    case "nonnegative":
      return isNumber;
    case "coerce":
      return ctx === "body" && (isNumber || kind === "boolean" || kind === "date" || kind === "datetime");
    case "default":
      return kind !== "array" && kind !== "object" && ctx !== "params";
    case "nullable":
      return ctx === "body" || ctx === "response";
    case "optional":
      return ctx !== "params";
  }
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const isFiniteNumber = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/** Human-readable problems with a field list, empty when it's fine to render. */
export function validateFields(fields: FieldSpec[], ctx: SchemaContext, path = ""): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();

  for (const field of fields) {
    const where = `${path}${field.name || "(unnamed)"}`;
    const err = (message: string) => errors.push(`${where}: ${message}`);

    if (!field.name || field.name.trim() === "") err("needs a name");
    else if (seen.has(field.name)) err("name is used twice");
    seen.add(field.name);

    const isString = field.kind === "string" || field.kind === "email" || field.kind === "url";
    const isNumber = field.kind === "int" || field.kind === "number";

    if ((ctx === "query" || ctx === "params") && (field.kind === "array" || field.kind === "object")) {
      err(`${field.kind === "array" ? "lists" : "nested objects"} can't be sent in ${ctx === "query" ? "a query string" : "a URL path"}`);
      continue;
    }
    if (ctx === "params" && field.optional) err("path params can't be optional");
    if ((ctx === "query" || ctx === "params") && field.nullable) err("a query string can't carry null");
    if (ctx === "response" && (field.coerce || field.trim || field.lowercase)) {
      err("coerce, trim and lowercase change incoming values, so they don't apply to a response");
    }
    if (field.coerce && !supportsModifier(field.kind, "coerce", ctx) && ctx === "body") err(`coerce doesn't apply to ${field.kind}`);

    const hasLength = isString || field.kind === "array";
    if (field.min !== undefined || field.max !== undefined) {
      if (!hasLength && !isNumber) err(`min/max don't apply to ${field.kind}`);
      for (const [label, value] of [["min", field.min], ["max", field.max]] as const) {
        if (value === undefined) continue;
        if (!isFiniteNumber(value)) err(`${label} must be a number`);
        else if (hasLength && (value < 0 || !Number.isInteger(value))) err(`${label} is a length, so it must be a whole number, 0 or more`);
      }
      if (isFiniteNumber(field.min) && isFiniteNumber(field.max) && field.min > field.max) err("min is bigger than max");
    }
    if (field.positive && field.nonnegative) err("positive and nonnegative can't both be set");
    if ((field.positive || field.nonnegative) && !isNumber) err("positive/nonnegative only apply to numbers");

    if (field.regex !== undefined) {
      if (!isString) err("regex only applies to text");
      else {
        try {
          new RegExp(field.regex);
        } catch {
          err(`"${field.regex}" isn't a valid regular expression`);
        }
      }
    }
    if ((field.trim || field.lowercase) && field.kind !== "string" && field.kind !== "email" && field.kind !== "url") {
      err("trim/lowercase only apply to text");
    }

    if (field.kind === "enum") {
      const values = field.values ?? [];
      if (values.length === 0) err("needs at least one value");
      if (values.some((v) => v === "")) err("values can't be empty");
      if (new Set(values).size !== values.length) err("values must be unique");
    }

    if (field.default !== undefined) {
      const d = field.default;
      const ok =
        field.kind === "enum"
          ? typeof d === "string" && (field.values ?? []).includes(d)
          : field.kind === "boolean"
            ? typeof d === "boolean"
            : field.kind === "int"
              ? typeof d === "number" && Number.isInteger(d)
              : field.kind === "number"
                ? isFiniteNumber(d)
                : typeof d === "string";
      if (!ok) err(`default ${JSON.stringify(d)} doesn't fit ${field.kind}`);
    }

    if (field.kind === "array") {
      if (!field.items) err("needs an item type");
      else errors.push(...validateFields([{ ...field.items, name: "item" }], ctx, `${where}.`));
    }
    if (field.kind === "object") {
      if (!field.fields || field.fields.length === 0) err("needs at least one field");
      else errors.push(...validateFields(field.fields, ctx, `${where}.`));
    }
  }
  return errors;
}

/** One-line description of a field for lists in the builder: "string, 1-80, optional". */
export function summarizeField(field: FieldSpec): string {
  const parts: string[] = [field.kind === "array" && field.items ? `list of ${field.items.kind}` : field.kind];
  if (field.kind === "enum" && field.values?.length) parts[0] = `one of ${field.values.join("|")}`;
  if (field.min !== undefined || field.max !== undefined) parts.push(`${field.min ?? ""}-${field.max ?? ""}`);
  if (field.positive) parts.push("positive");
  if (field.nonnegative) parts.push("0 or more");
  if (field.regex) parts.push(`/${field.regex}/`);
  if (field.trim) parts.push("trimmed");
  if (field.lowercase) parts.push("lowercase");
  if (field.coerce) parts.push("coerced");
  if (field.nullable) parts.push("nullable");
  if (field.default !== undefined) parts.push(`default ${JSON.stringify(field.default)}`);
  else if (field.optional) parts.push("optional");
  return parts.join(", ");
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const literal = (value: string | number | boolean): string => JSON.stringify(value);

const coerces = (field: FieldSpec, ctx: SchemaContext): boolean => {
  if (field.kind === "int" || field.kind === "number" || field.kind === "boolean") {
    return ctx === "query" || ctx === "params" || field.coerce === true;
  }
  if (field.kind === "date" || field.kind === "datetime") return field.coerce === true;
  return false;
};

/** A regex source as a literal, escaping any slash that isn't already escaped. */
const regexLiteral = (source: string): string => `/${source.replace(/(?<!\\)\//g, "\\/")}/`;

function renderBase(field: FieldSpec, ctx: SchemaContext, depth: number): string {
  switch (field.kind) {
    case "string":
      return "z.string()";
    case "uuid":
      return "z.uuid()";
    case "email":
      return "z.email()";
    case "url":
      return "z.url()";
    case "datetime":
      return field.coerce ? "z.coerce.date()" : "z.iso.datetime()";
    case "date":
      return field.coerce ? "z.coerce.date()" : "z.iso.date()";
    case "int":
      return coerces(field, ctx) ? "z.coerce.number().int()" : "z.int()";
    case "number":
      return coerces(field, ctx) ? "z.coerce.number()" : "z.number()";
    case "boolean":
      // z.coerce.boolean() would turn the string "false" into true.
      return coerces(field, ctx) ? "z.stringbool()" : "z.boolean()";
    case "enum":
      return `z.enum([${(field.values ?? []).map(literal).join(", ")}])`;
    case "array": {
      if (!field.items) throw new Error(`"${field.name}" is a list but has no item type`);
      return `z.array(${renderField({ ...field.items, name: "item" }, ctx, depth)})`;
    }
    case "object":
      return renderObjectExpression(field.fields ?? [], ctx, depth);
  }
}

/** The Zod expression for one field, without its key. */
function renderField(field: FieldSpec, ctx: SchemaContext, depth: number): string {
  // Checks run in the order they're written, and a format like z.email() runs
  // its own check first, so z.email().trim() would reject " ann@x.co " before
  // ever trimming it. So when a format is trimmed, clean up a plain string
  // first and pipe the result into the format. Lowercasing doesn't need this:
  // an upper-case address is a valid address, and it's lowercased afterwards.
  const normalizesFormat = (field.kind === "email" || field.kind === "url") && ctx !== "response" && field.trim === true;
  let expr = normalizesFormat ? "z.string()" : renderBase(field, ctx, depth);

  if (supportsModifier(field.kind, "trim", ctx) && field.trim) expr += ".trim()";
  if (supportsModifier(field.kind, "lowercase", ctx) && field.lowercase) expr += ".toLowerCase()";
  if (field.min !== undefined) expr += `.min(${field.min})`;
  if (field.max !== undefined) expr += `.max(${field.max})`;
  if (field.positive) expr += ".positive()";
  if (field.nonnegative) expr += ".nonnegative()";
  if (field.regex !== undefined) expr += `.regex(${regexLiteral(field.regex)})`;
  if (normalizesFormat) expr += `.pipe(${renderBase(field, ctx, depth)})`;

  if (field.nullable && supportsModifier(field.kind, "nullable", ctx)) expr += ".nullable()";
  if (field.default !== undefined) expr += `.default(${literal(field.default)})`;
  else if (field.optional) expr += ".optional()";

  // "?limit=" arrives as an empty string. Left alone, z.coerce.number() would
  // read it as 0 and an optional field would fail its own checks; treating it
  // as missing is what a person typing a URL means.
  if (ctx === "query") expr = `z.preprocess((v) => (v === "" ? undefined : v), ${expr})`;
  return expr;
}

const renderKey = (name: string): string => (IDENTIFIER.test(name) ? name : JSON.stringify(name));

function renderObjectExpression(fields: FieldSpec[], ctx: SchemaContext, depth: number): string {
  if (fields.length === 0) return "z.object({})";
  const inner = "  ".repeat(depth + 1);
  const lines = fields.map((f) => `${inner}${renderKey(f.name)}: ${renderField(f, ctx, depth + 1)},`);
  return `z.object({\n${lines.join("\n")}\n${"  ".repeat(depth)}})`;
}

/** The Zod expression for a whole schema. Throws on an invalid spec, so validate first to show problems nicely. */
export function renderSchema(spec: ObjectSpec, ctx: SchemaContext): string {
  const errors = validateFields(spec.fields, ctx);
  if (errors.length > 0) throw new Error(`Invalid schema:\n  ${errors.join("\n  ")}`);
  const object = renderObjectExpression(spec.fields, ctx, 0);
  return spec.list && ctx === "response" ? `z.array(${object})` : object;
}

/** `export const <name> = z.object({...});` */
export function renderSchemaDeclaration(name: string, spec: ObjectSpec, ctx: SchemaContext): string {
  return `export const ${name} = ${renderSchema(spec, ctx)};`;
}
