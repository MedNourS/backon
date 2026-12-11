import { describe, expect, it } from "bun:test";
import { buildParamsInTui, buildSchemaInTui } from "../src/schema-builder";
import { renderControllerMethod } from "../src/templates/route";
import { TUI_CANCEL, type TuiPromptUI } from "../src/tui";

type StepAnswer =
  | { kind: "select"; value: string }
  | { kind: "text"; value: string }
  | { kind: "confirm"; value: boolean };

function scriptedUI(steps: StepAnswer[]): { ui: TuiPromptUI; previews: string[] } {
  let idx = 0;
  const previews: string[] = [];
  const next = <K extends StepAnswer["kind"]>(expected: K): Extract<StepAnswer, { kind: K }> => {
    const step = steps[idx++];
    if (!step) throw new Error(`Ran out of scripted UI answers at step ${idx - 1} (expected ${expected})`);
    if (step.kind !== expected) throw new Error(`Expected ${expected} at step ${idx - 1}, got ${step.kind}`);
    return step as Extract<StepAnswer, { kind: K }>;
  };

  const ui: TuiPromptUI = {
    isCancel: (v): v is symbol => v === TUI_CANCEL,
    text: async (opts) => {
      const val = next("text").value;
      const err = opts.validate?.(val);
      if (err) throw new Error(`Validation failed on "${val}": ${err}`);
      return val;
    },
    select: async (opts) => {
      if (opts.preview) previews.push(opts.preview);
      return next("select").value as never;
    },
    confirm: async () => next("confirm").value,
  };
  return { ui, previews };
}

describe("TUI schema builder", () => {
  it("builds a body schema with types, constraints, and live Zod preview", async () => {
    const { ui, previews } = scriptedUI([
      { kind: "select", value: "__add__" },
      { kind: "text", value: "email" },
      { kind: "select", value: "email" },
      { kind: "confirm", value: false }, // optional
      { kind: "confirm", value: false }, // nullable
      { kind: "confirm", value: true }, // configure extra rules
      { kind: "select", value: "lowercase" },
      { kind: "select", value: "__done__" },
      { kind: "select", value: "__add__" },
      { kind: "text", value: "age" },
      { kind: "select", value: "int" },
      { kind: "confirm", value: true }, // optional
      { kind: "confirm", value: false }, // nullable
      { kind: "confirm", value: true }, // configure extra rules
      { kind: "select", value: "min" },
      { kind: "text", value: "18" },
      { kind: "select", value: "coerce" },
      { kind: "select", value: "__done__" },
      { kind: "select", value: "__done__" }, // save schema
    ]);

    const spec = await buildSchemaInTui("body", "createBodySchema", ui);
    expect(spec).not.toBeNull();
    expect(spec!.fields).toEqual([
      { name: "email", kind: "email", lowercase: true },
      { name: "age", kind: "int", optional: true, min: 18, coerce: true },
    ]);
    // Live preview updates as fields are added
    expect(previews[previews.length - 1]).toContain("export const createBodySchema = z.object({");
    expect(previews[previews.length - 1]).toContain("email: z.email().toLowerCase()");
    expect(previews[previews.length - 1]).toContain("age: z.coerce.number().int().min(18).optional()");
  });

  it("supports response array toggle and renders controller with response + responseStatus", async () => {
    const { ui } = scriptedUI([
      { kind: "select", value: "__add__" },
      { kind: "text", value: "id" },
      { kind: "select", value: "uuid" },
      { kind: "confirm", value: false },
      { kind: "confirm", value: false },
      { kind: "confirm", value: false }, // extra rules (default)
      { kind: "select", value: "__list__" },
      { kind: "select", value: "__done__" },
    ]);

    const responseSpec = await buildSchemaInTui("response", "listResponseSchema", ui);
    expect(responseSpec).toEqual({ list: true, fields: [{ name: "id", kind: "uuid" }] });

    const code = renderControllerMethod({
      verb: "post",
      path: "/",
      name: "create",
      needsBody: true,
      needsQuery: false,
      needsResponse: true,
      bodySpec: { fields: [{ name: "title", kind: "string", min: 1 }] },
      responseSpec: { fields: [{ name: "id", kind: "uuid" }] },
    });
    expect(code).toContain("export const createBodySchema = z.object({");
    expect(code).toContain("export const createResponseSchema = z.object({");
    expect(code).toContain("response: createResponseSchema, responseStatus: 201");
  });

  it("picks typed path parameters via buildParamsInTui", async () => {
    const { ui } = scriptedUI([
      { kind: "select", value: "uuid" },
      { kind: "select", value: "int" },
    ]);
    const paramsSpec = await buildParamsInTui(["orgId", "itemId"], ui);
    expect(paramsSpec).toEqual({
      fields: [
        { name: "orgId", kind: "uuid" },
        { name: "itemId", kind: "int", positive: true },
      ],
    });
  });
});
