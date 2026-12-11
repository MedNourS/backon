import {
  kindsFor,
  renderSchemaDeclaration,
  summarizeField,
  supportsModifier,
  validateFields,
  type FieldKind,
  type FieldSpec,
  type Modifier,
  type ObjectSpec,
  type SchemaContext,
} from "./schema-spec";
import type { TuiPromptUI } from "./tui";

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function parseDefaultValue(kind: FieldKind, raw: string, values?: string[]): { ok: true; value: string | number | boolean } | { ok: false; error: string } {
  if (kind === "int") {
    const n = Number(raw);
    return Number.isInteger(n) ? { ok: true, value: n } : { ok: false, error: "Enter a whole number." };
  }
  if (kind === "number") {
    const n = Number(raw);
    return raw.trim() !== "" && Number.isFinite(n) ? { ok: true, value: n } : { ok: false, error: "Enter a finite number." };
  }
  if (kind === "boolean") {
    if (raw === "true") return { ok: true, value: true };
    if (raw === "false") return { ok: true, value: false };
    return { ok: false, error: 'Enter "true" or "false".' };
  }
  if (kind === "enum") {
    return (values ?? []).includes(raw)
      ? { ok: true, value: raw }
      : { ok: false, error: `Must be one of: ${(values ?? []).join(", ")}` };
  }
  return { ok: true, value: raw };
}

async function promptNumber(ui: TuiPromptUI, message: string, integerOnly: boolean, initial?: number): Promise<number | undefined | symbol> {
  const raw = await ui.text({
    message: `${message} (blank to clear)`,
    initialValue: initial !== undefined ? String(initial) : "",
    validate: (v) => {
      if (!v) return undefined;
      const n = Number(v);
      if (!Number.isFinite(n)) return "Enter a number.";
      if (integerOnly && (!Number.isInteger(n) || n < 0)) return "Enter a whole number (0 or more).";
      return undefined;
    },
  });
  if (ui.isCancel(raw)) return raw;
  return raw ? Number(raw) : undefined;
}

async function editModifiersLoop(field: FieldSpec, ctx: SchemaContext, ui: TuiPromptUI): Promise<FieldSpec | null> {
  const working: FieldSpec = { ...field };
  const isLengthBound = working.kind === "string" || working.kind === "email" || working.kind === "url" || working.kind === "array";

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const candidates: Array<{ mod: Modifier; label: string; hint: string }> = [
      { mod: "min", label: isLengthBound ? "Min length" : "Min value", hint: working.min !== undefined ? String(working.min) : "unset" },
      { mod: "max", label: isLengthBound ? "Max length" : "Max value", hint: working.max !== undefined ? String(working.max) : "unset" },
      { mod: "positive", label: "Positive (> 0)", hint: working.positive ? "on" : "off" },
      { mod: "nonnegative", label: "Non-negative (>= 0)", hint: working.nonnegative ? "on" : "off" },
      { mod: "regex", label: "Regex pattern", hint: working.regex ? `/${working.regex}/` : "unset" },
      { mod: "trim", label: "Trim whitespace", hint: working.trim ? "on" : "off" },
      { mod: "lowercase", label: "Lowercase", hint: working.lowercase ? "on" : "off" },
      { mod: "coerce", label: "Coerce from string", hint: working.coerce ? "on" : "off" },
      { mod: "default", label: "Default value", hint: working.default !== undefined ? JSON.stringify(working.default) : "none" },
      { mod: "nullable", label: "Nullable (.nullable())", hint: working.nullable ? "on" : "off" },
      { mod: "optional", label: "Optional (.optional())", hint: working.optional ? "on" : "off" },
    ];
    const available = candidates.filter((c) => supportsModifier(working.kind, c.mod, ctx));
    const choice = await ui.select({
      message: `Rules for "${working.name}" (${summarizeField(working)})`,
      options: [
        { value: "__done__", label: "✓ Done with rules" },
        ...available.map((c) => ({ value: c.mod, label: c.label, hint: c.hint })),
      ],
    });
    if (ui.isCancel(choice)) return null;
    if (choice === "__done__") return working;

    switch (choice) {
      case "min": {
        const val = await promptNumber(ui, isLengthBound ? "Min length" : "Min value", isLengthBound || working.kind === "int", working.min);
        if (ui.isCancel(val)) return null;
        if (val !== undefined && working.max !== undefined && val > working.max) {
          working.max = undefined;
        }
        working.min = val;
        break;
      }
      case "max": {
        const val = await promptNumber(ui, isLengthBound ? "Max length" : "Max value", isLengthBound || working.kind === "int", working.max);
        if (ui.isCancel(val)) return null;
        if (val !== undefined && working.min !== undefined && val < working.min) {
          working.min = undefined;
        }
        working.max = val;
        break;
      }
      case "positive":
        working.positive = !working.positive;
        if (working.positive) working.nonnegative = false;
        break;
      case "nonnegative":
        working.nonnegative = !working.nonnegative;
        if (working.nonnegative) working.positive = false;
        break;
      case "regex": {
        const raw = await ui.text({
          message: "Regular expression (without /slashes/, blank to clear)",
          initialValue: working.regex ?? "",
          validate: (v) => {
            if (!v) return undefined;
            try {
              new RegExp(v);
              return undefined;
            } catch {
              return "Invalid regular expression.";
            }
          },
        });
        if (ui.isCancel(raw)) return null;
        working.regex = raw || undefined;
        break;
      }
      case "trim":
        working.trim = !working.trim;
        break;
      case "lowercase":
        working.lowercase = !working.lowercase;
        break;
      case "coerce":
        working.coerce = !working.coerce;
        break;
      case "nullable":
        working.nullable = !working.nullable;
        break;
      case "optional":
        working.optional = !working.optional;
        break;
      case "default": {
        if (working.kind === "boolean") {
          const picked = await ui.select({
            message: "Default boolean value",
            options: [
              { value: "__none__", label: "None" },
              { value: "true", label: "true" },
              { value: "false", label: "false" },
            ],
          });
          if (ui.isCancel(picked)) return null;
          working.default = picked === "__none__" ? undefined : picked === "true";
        } else if (working.kind === "enum") {
          const picked = await ui.select({
            message: "Default enum value",
            options: [
              { value: "__none__", label: "None" },
              ...(working.values ?? []).map((v) => ({ value: v, label: v })),
            ],
          });
          if (ui.isCancel(picked)) return null;
          working.default = picked === "__none__" ? undefined : picked;
        } else {
          const raw = await ui.text({
            message: "Default value (blank to clear)",
            initialValue: working.default !== undefined ? String(working.default) : "",
            validate: (v) => {
              if (!v) return undefined;
              const parsed = parseDefaultValue(working.kind, v, working.values);
              return parsed.ok ? undefined : parsed.error;
            },
          });
          if (ui.isCancel(raw)) return null;
          if (!raw) {
            working.default = undefined;
          } else {
            const parsed = parseDefaultValue(working.kind, raw, working.values);
            if (parsed.ok) working.default = parsed.value;
          }
        }
        break;
      }
    }
  }
}

async function buildSingleField(
  ctx: SchemaContext,
  existingNames: string[],
  ui: TuiPromptUI,
  fixedName?: string
): Promise<FieldSpec | null> {
  let name = fixedName;
  if (!name) {
    const answer = await ui.text({
      message: "Field name",
      placeholder: "e.g. email",
      validate: (v) => {
        if (!v || !IDENTIFIER_RE.test(v)) return "Enter a valid identifier (e.g. email, createdAt).";
        if (existingNames.includes(v)) return `"${v}" is already on this object.`;
        return undefined;
      },
    });
    if (ui.isCancel(answer)) return null;
    name = answer;
  }

  const kindChoice = await ui.select({
    message: `Type for "${name}"`,
    options: kindsFor(ctx).map((k) => ({ value: k.kind, label: k.label, hint: k.hint })),
  });
  if (ui.isCancel(kindChoice)) return null;

  let field: FieldSpec = { name, kind: kindChoice };

  if (kindChoice === "enum") {
    const rawValues = await ui.text({
      message: "Allowed values (comma-separated)",
      placeholder: "e.g. admin, member, guest",
      validate: (v) => {
        const parts = v.split(",").map((s) => s.trim()).filter(Boolean);
        if (parts.length === 0) return "Enter at least one value.";
        if (new Set(parts).size !== parts.length) return "Values must be unique.";
        return undefined;
      },
    });
    if (ui.isCancel(rawValues)) return null;
    field.values = rawValues.split(",").map((s) => s.trim()).filter(Boolean);
  } else if (kindChoice === "array") {
    const itemField = await buildSingleField(ctx, [], ui, "item");
    if (!itemField) return null;
    field.items = itemField;
  } else if (kindChoice === "object") {
    const nested = await buildObjectFieldsLoop(ctx, `${name} (nested object)`, ui, []);
    if (!nested || nested.length === 0) return null;
    field.fields = nested;
  }

  if (supportsModifier(kindChoice, "optional", ctx)) {
    const opt = await ui.confirm({ message: `Is "${name}" optional?`, initialValue: false });
    if (ui.isCancel(opt)) return null;
    if (opt) field.optional = true;
  }

  if (supportsModifier(kindChoice, "nullable", ctx)) {
    const nul = await ui.confirm({ message: `Can "${name}" be null?`, initialValue: false });
    if (ui.isCancel(nul)) return null;
    if (nul) field.nullable = true;
  }

  const hasExtraModifiers = (["min", "max", "positive", "nonnegative", "regex", "trim", "lowercase", "coerce", "default"] as Modifier[])
    .some((m) => supportsModifier(kindChoice, m, ctx));
  if (hasExtraModifiers) {
    const configureRules = await ui.confirm({
      message: `Configure rules/defaults for "${name}" (min, max, coerce, regex, default...)?`,
      initialValue: false,
    });
    if (ui.isCancel(configureRules)) return null;
    if (configureRules) {
      const updated = await editModifiersLoop(field, ctx, ui);
      if (!updated) return null;
      field = updated;
    }
  }

  return field;
}

async function buildObjectFieldsLoop(
  ctx: SchemaContext,
  label: string,
  ui: TuiPromptUI,
  initialFields: FieldSpec[],
  allowListToggle?: { list: boolean; onToggle: () => void },
  schemaName?: string
): Promise<FieldSpec[] | null> {
  const fields: FieldSpec[] = [...initialFields];

  // eslint-disable-next-line no-constant-condition
  while (true) {
    let preview: string | undefined;
    try {
      const spec: ObjectSpec = { fields, list: allowListToggle?.list };
      preview = schemaName ? renderSchemaDeclaration(schemaName, spec, ctx) : undefined;
    } catch {
      preview = undefined;
    }

    const options = [
      { value: "__add__", label: "+ Add field" },
      ...(fields.length > 0 ? [{ value: "__edit__", label: "✎ Edit or remove a field", hint: `${fields.length} field(s)` }] : []),
      ...(allowListToggle
        ? [{ value: "__list__", label: "⇄ Toggle single vs array response", hint: allowListToggle.list ? "currently array" : "currently single object" }]
        : []),
      { value: "__done__", label: "✓ Save schema" },
      { value: "__cancel__", label: "✕ Cancel (skip)" },
    ];

    const action = await ui.select({
      message: label,
      options,
      preview,
    });
    if (ui.isCancel(action) || action === "__cancel__") return null;

    if (action === "__list__" && allowListToggle) {
      allowListToggle.onToggle();
      continue;
    }

    if (action === "__done__") {
      const errs = validateFields(fields, ctx);
      if (errs.length > 0) {
        throw new Error(`Invalid schema:\n${errs.join("\n")}`);
      }
      return fields;
    }

    if (action === "__add__") {
      const added = await buildSingleField(ctx, fields.map((f) => f.name), ui);
      if (added) fields.push(added);
      continue;
    }

    if (action === "__edit__" && fields.length > 0) {
      const pickedName = await ui.select({
        message: "Select field to edit or remove",
        options: [
          ...fields.map((f) => ({ value: f.name, label: f.name, hint: summarizeField(f) })),
          { value: "__back__", label: "← Back" },
        ],
      });
      if (ui.isCancel(pickedName) || pickedName === "__back__") continue;
      const idx = fields.findIndex((f) => f.name === pickedName);
      if (idx === -1) continue;

      const op = await ui.select({
        message: `Field "${pickedName}"`,
        options: [
          { value: "rules", label: "Edit rules / modifiers" },
          { value: "remove", label: "Remove field" },
          { value: "back", label: "← Back" },
        ],
      });
      if (ui.isCancel(op) || op === "back") continue;
      if (op === "remove") {
        fields.splice(idx, 1);
      } else {
        const updated = await editModifiersLoop(fields[idx]!, ctx, ui);
        if (updated) fields[idx] = updated;
      }
    }
  }
}

/** Interactive Zod schema builder for `body`, `query`, or `response` inside `server-config` TUI. */
export async function buildSchemaInTui(
  ctx: Exclude<SchemaContext, "params">,
  schemaName: string,
  ui: TuiPromptUI,
  initialSpec?: ObjectSpec
): Promise<ObjectSpec | null> {
  let list = initialSpec?.list ?? false;
  const fields = await buildObjectFieldsLoop(
    ctx,
    `Build ${ctx} schema (${schemaName})`,
    ui,
    initialSpec?.fields ?? [],
    ctx === "response"
      ? {
          get list() {
            return list;
          },
          onToggle: () => {
            list = !list;
          },
        }
      : undefined,
    schemaName
  );
  if (!fields) return null;
  return ctx === "response" ? { fields, list } : { fields };
}

/** Interactive type picker for URL `:param` segments (`string`, `uuid`, or `int`). */
export async function buildParamsInTui(paramNames: string[], ui: TuiPromptUI): Promise<ObjectSpec | null> {
  const fields: FieldSpec[] = [];
  for (const name of paramNames) {
    const choice = await ui.select({
      message: `Type for path parameter ":${name}"`,
      options: [
        { value: "string", label: "Text", hint: "z.string()" },
        { value: "uuid", label: "UUID", hint: "z.uuid()" },
        { value: "int", label: "Whole number (positive int)", hint: "z.coerce.number().int().positive()" },
      ],
    });
    if (ui.isCancel(choice)) return null;
    fields.push(choice === "int" ? { name, kind: "int", positive: true } : { name, kind: choice });
  }
  return { fields };
}
