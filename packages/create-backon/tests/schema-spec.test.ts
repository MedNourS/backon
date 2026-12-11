import { describe, expect, it } from "bun:test";
import { z } from "zod";
import {
  kindsFor,
  renderSchema,
  renderSchemaDeclaration,
  summarizeField,
  supportsModifier,
  validateFields,
  type FieldSpec,
  type ObjectSpec,
  type SchemaContext,
} from "../src/schema-spec";

/** Renders a spec, then evaluates the generated source against real Zod, so tests check behavior and not just text. */
function build(fields: FieldSpec[], ctx: SchemaContext = "body", extra: Partial<ObjectSpec> = {}) {
  const code = renderSchema({ fields, ...extra }, ctx);
  const schema = new Function("z", `return ${code};`)(z) as z.ZodType;
  return { code, schema, ok: (v: unknown) => schema.safeParse(v).success, parse: (v: unknown) => schema.parse(v) as any };
}

const field = (f: Partial<FieldSpec> & Pick<FieldSpec, "name" | "kind">): FieldSpec => f;

describe("text fields", () => {
  it("applies trim before min/max, so spaces alone don't satisfy a minimum", () => {
    const { ok, parse } = build([field({ name: "name", kind: "string", trim: true, min: 1, max: 5 })]);
    expect(parse({ name: "  ab " }).name).toBe("ab");
    expect(ok({ name: "   " })).toBe(false);
    expect(ok({ name: "abcdef" })).toBe(false);
  });

  it("lowercases, and matches a regex that contains a slash", () => {
    const { ok, parse } = build([
      field({ name: "slug", kind: "string", lowercase: true }),
      field({ name: "path", kind: "string", regex: "^/api/\\d+$" }),
    ]);
    expect(parse({ slug: "Hello", path: "/api/12" }).slug).toBe("hello");
    expect(ok({ slug: "a", path: "/api/x" })).toBe(false);
  });

  // Zod runs checks in order and z.email() checks the format first, so a
  // plain z.email().trim() rejected " ann@x.co " without ever trimming it.
  it("trims and lowercases an email before checking its format", () => {
    const { ok, parse, code } = build([field({ name: "email", kind: "email", trim: true, lowercase: true, max: 255 })]);
    expect(parse({ email: "  Ann@Example.COM " }).email).toBe("ann@example.com");
    expect(ok({ email: "  not an email " })).toBe(false);
    expect(ok({ email: `${"a".repeat(251)}@x.co` })).toBe(false); // max applies to the cleaned-up string
    expect(code).toContain(".pipe(z.email())");
  });

  it("does the same for a url, and leaves a format with nothing to normalize as the plain format", () => {
    expect(build([field({ name: "site", kind: "url", trim: true })]).parse({ site: " https://x.dev " }).site).toBe("https://x.dev");
    expect(build([field({ name: "email", kind: "email" })]).code).toContain("email: z.email()");
    expect(build([field({ name: "email", kind: "email" })]).code).not.toContain("pipe");
    // lowercasing alone is safe after the format check, so it stays the plain, documented format
    expect(build([field({ name: "email", kind: "email", lowercase: true })]).code).toContain("email: z.email().toLowerCase()");
  });

  it.each([
    ["uuid", "123e4567-e89b-42d3-a456-426614174000", "nope"],
    ["email", "a@b.co", "a@"],
    ["url", "https://x.dev", "not a url"],
    ["datetime", "2026-12-06T10:00:00Z", "yesterday"],
    ["date", "2026-12-06", "12/06/2026"],
  ] as const)("%s accepts a real value and rejects a bad one", (kind, good, bad) => {
    const { ok } = build([field({ name: "v", kind })]);
    expect(ok({ v: good })).toBe(true);
    expect(ok({ v: bad })).toBe(false);
  });
});

describe("number fields", () => {
  it("int rejects decimals, and min/max/positive bound the value", () => {
    const { ok } = build([field({ name: "n", kind: "int", min: 1, max: 10 }), field({ name: "p", kind: "number", positive: true })]);
    expect(ok({ n: 5, p: 0.5 })).toBe(true);
    expect(ok({ n: 1.5, p: 1 })).toBe(false);
    expect(ok({ n: 11, p: 1 })).toBe(false);
    expect(ok({ n: 5, p: 0 })).toBe(false);
  });

  it("does not coerce in a body unless asked", () => {
    expect(build([field({ name: "n", kind: "int" })]).ok({ n: "42" })).toBe(false);
    expect(build([field({ name: "n", kind: "int", coerce: true })]).parse({ n: "42" }).n).toBe(42);
  });

  it("coerced booleans read the string 'false' as false, not true", () => {
    const { parse } = build([field({ name: "b", kind: "boolean", coerce: true })]);
    expect(parse({ b: "false" }).b).toBe(false);
    expect(parse({ b: "true" }).b).toBe(true);
  });
});

describe("optional, nullable and default", () => {
  const { ok, parse } = build([
    field({ name: "a", kind: "string", optional: true }),
    field({ name: "b", kind: "string", nullable: true }),
    field({ name: "role", kind: "enum", values: ["admin", "member"], default: "member" }),
  ]);

  it("lets an optional field be absent, and a nullable one be null but not absent", () => {
    expect(ok({ b: null })).toBe(true);
    expect(ok({})).toBe(false);
  });

  it("fills a default when the field is missing", () => {
    expect(parse({ b: "x" }).role).toBe("member");
    expect(ok({ b: "x", role: "owner" })).toBe(false);
  });
});

describe("lists and nested objects", () => {
  const { ok } = build([
    field({ name: "tags", kind: "array", min: 1, max: 3, items: field({ name: "t", kind: "string", min: 1 }) }),
    field({
      name: "address",
      kind: "object",
      fields: [field({ name: "city", kind: "string" }), field({ name: "zip", kind: "string", regex: "^\\d{5}$", optional: true })],
    }),
    field({
      name: "lines",
      kind: "array",
      items: field({ name: "line", kind: "object", fields: [field({ name: "sku", kind: "string" }), field({ name: "qty", kind: "int", min: 1 })] }),
    }),
  ]);
  const valid = { tags: ["a"], address: { city: "Montreal" }, lines: [{ sku: "x", qty: 2 }] };

  it("accepts a valid nested value", () => expect(ok(valid)).toBe(true));
  it("enforces list length", () => {
    expect(ok({ ...valid, tags: [] })).toBe(false);
    expect(ok({ ...valid, tags: ["a", "b", "c", "d"] })).toBe(false);
  });
  it("checks inside nested objects and lists of objects", () => {
    expect(ok({ ...valid, address: { city: "M", zip: "abc" } })).toBe(false);
    expect(ok({ ...valid, lines: [{ sku: "x", qty: 0 }] })).toBe(false);
  });
});

describe("query context", () => {
  const { ok, parse, code } = build(
    [
      field({ name: "limit", kind: "int", min: 1, max: 100, default: 20 }),
      field({ name: "page", kind: "int", min: 1, optional: true }),
      field({ name: "q", kind: "string", min: 1, optional: true }),
      field({ name: "active", kind: "boolean", optional: true }),
      field({ name: "sort", kind: "enum", values: ["asc", "desc"], optional: true }),
    ],
    "query"
  );

  it("coerces numbers and booleans from strings", () => {
    expect(parse({ limit: "50", active: "false" })).toMatchObject({ limit: 50, active: false });
  });
  it("treats an empty value as missing: default applies, optional stays unset", () => {
    expect(parse({ limit: "", page: "", q: "" })).toEqual({ limit: 20 });
    expect(parse({})).toEqual({ limit: 20 });
  });
  it("still rejects bad values", () => {
    expect(ok({ limit: "500" })).toBe(false);
    expect(ok({ limit: "abc" })).toBe(false);
    expect(ok({ sort: "sideways" })).toBe(false);
  });
  it("generates the empty-to-missing wrapper only for query", () => {
    expect(code).toContain('z.preprocess((v) => (v === "" ? undefined : v)');
    expect(renderSchema({ fields: [field({ name: "id", kind: "int" })] }, "params")).not.toContain("preprocess");
  });
});

describe("params context", () => {
  it("coerces a numeric id and checks a uuid one", () => {
    expect(build([field({ name: "id", kind: "int", positive: true })], "params").parse({ id: "42" }).id).toBe(42);
    expect(build([field({ name: "id", kind: "uuid" })], "params").ok({ id: "nope" })).toBe(false);
  });
});

describe("response context", () => {
  it("renders a list as an array of objects and validates each item", () => {
    const { code, ok } = build([field({ name: "id", kind: "uuid" }), field({ name: "name", kind: "string" })], "response", { list: true });
    expect(code.startsWith("z.array(z.object({")).toBe(true);
    expect(ok([{ id: "123e4567-e89b-42d3-a456-426614174000", name: "a" }])).toBe(true);
    expect(ok([{ id: "x", name: "a" }])).toBe(false);
    expect(ok({})).toBe(false);
  });

  it("never coerces: a response number stays a number", () => {
    expect(build([field({ name: "n", kind: "int" })], "response").ok({ n: "5" })).toBe(false);
  });
});

describe("generated source", () => {
  it("quotes keys that aren't valid identifiers", () => {
    const { code, ok } = build([field({ name: "sort-by", kind: "string" })]);
    expect(code).toContain('"sort-by": z.string()');
    expect(ok({ "sort-by": "x" })).toBe(true);
  });

  it("renders a stable, readable declaration", () => {
    const decl = renderSchemaDeclaration(
      "createUserBodySchema",
      {
        fields: [
          field({ name: "email", kind: "email", lowercase: true }),
          field({ name: "name", kind: "string", trim: true, min: 1, max: 80 }),
          field({ name: "age", kind: "int", min: 0, max: 150, optional: true }),
          field({ name: "role", kind: "enum", values: ["admin", "member"], default: "member" }),
          field({ name: "tags", kind: "array", max: 5, items: field({ name: "t", kind: "string" }) }),
        ],
      },
      "body"
    );
    expect(decl).toBe(
      [
        "export const createUserBodySchema = z.object({",
        "  email: z.email().toLowerCase(),",
        "  name: z.string().trim().min(1).max(80),",
        "  age: z.int().min(0).max(150).optional(),",
        '  role: z.enum(["admin", "member"]).default("member"),',
        "  tags: z.array(z.string()).max(5),",
        "});",
      ].join("\n")
    );
  });

  it("renders an empty object for no fields", () => {
    expect(renderSchema({ fields: [] }, "body")).toBe("z.object({})");
  });
});

describe("validateFields", () => {
  const problems = (fields: FieldSpec[], ctx: SchemaContext = "body") => validateFields(fields, ctx).join(" | ");

  it("catches duplicate and missing names", () => {
    expect(problems([field({ name: "a", kind: "string" }), field({ name: "a", kind: "int" })])).toContain("used twice");
    expect(problems([field({ name: " ", kind: "string" })])).toContain("needs a name");
  });
  it("catches contradictory bounds and bad lengths", () => {
    expect(problems([field({ name: "a", kind: "int", min: 5, max: 1 })])).toContain("min is bigger than max");
    expect(problems([field({ name: "a", kind: "string", min: -1 })])).toContain("whole number");
    expect(problems([field({ name: "a", kind: "int", positive: true, nonnegative: true })])).toContain("can't both be set");
  });
  it("catches an invalid regex and a regex on a non-text field", () => {
    expect(problems([field({ name: "a", kind: "string", regex: "(" })])).toContain("isn't a valid regular expression");
    expect(problems([field({ name: "a", kind: "int", regex: "x" })])).toContain("only applies to text");
  });
  it("catches enum and default mistakes", () => {
    expect(problems([field({ name: "a", kind: "enum", values: [] })])).toContain("at least one value");
    expect(problems([field({ name: "a", kind: "enum", values: ["x", "x"] })])).toContain("unique");
    expect(problems([field({ name: "a", kind: "enum", values: ["x"], default: "y" })])).toContain("doesn't fit");
    expect(problems([field({ name: "a", kind: "int", default: 1.5 })])).toContain("doesn't fit");
  });
  it("catches lists and objects that are incomplete", () => {
    expect(problems([field({ name: "a", kind: "array" })])).toContain("needs an item type");
    expect(problems([field({ name: "a", kind: "object", fields: [] })])).toContain("at least one field");
    expect(problems([field({ name: "a", kind: "object", fields: [field({ name: "b", kind: "string", min: 3, max: 1 })] })])).toContain("a.b");
  });
  it("rejects what a query string or URL path can't carry", () => {
    expect(problems([field({ name: "a", kind: "array", items: field({ name: "i", kind: "string" }) })], "query")).toContain("query string");
    expect(problems([field({ name: "a", kind: "string", nullable: true })], "query")).toContain("null");
    expect(problems([field({ name: "id", kind: "int", optional: true })], "params")).toContain("can't be optional");
  });
  it("rejects input-changing options on a response", () => {
    expect(problems([field({ name: "a", kind: "string", trim: true })], "response")).toContain("don't apply to a response");
  });
  it("renderSchema refuses an invalid spec instead of emitting broken code", () => {
    expect(() => renderSchema({ fields: [field({ name: "a", kind: "enum", values: [] })] }, "body")).toThrow("Invalid schema");
  });
});

describe("builder helpers", () => {
  it("offers no lists or nested objects for query and params", () => {
    for (const ctx of ["query", "params"] as const) {
      const kinds = kindsFor(ctx).map((k) => k.kind);
      expect(kinds).not.toContain("array");
      expect(kinds).not.toContain("object");
    }
    expect(kindsFor("body").map((k) => k.kind)).toContain("array");
  });

  it("only offers options that apply", () => {
    expect(supportsModifier("string", "regex", "body")).toBe(true);
    expect(supportsModifier("int", "regex", "body")).toBe(false);
    expect(supportsModifier("int", "coerce", "body")).toBe(true);
    expect(supportsModifier("int", "coerce", "query")).toBe(false); // already automatic
    expect(supportsModifier("string", "optional", "params")).toBe(false);
  });

  it("summarizes a field on one line", () => {
    expect(summarizeField(field({ name: "n", kind: "string", min: 1, max: 80, optional: true }))).toBe("string, 1-80, optional");
    expect(summarizeField(field({ name: "r", kind: "enum", values: ["a", "b"], default: "a" }))).toBe('one of a|b, default "a"');
    expect(summarizeField(field({ name: "t", kind: "array", items: field({ name: "i", kind: "uuid" }) }))).toBe("list of uuid");
  });
});
