import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { z } from "zod";
import { createApp } from "../src/create-app";
import { defineRoute } from "../src/define-route";
import { logger } from "../src/logger";
import { generateOpenApiSpec } from "../src/openapi";

const userResponse = z.object({ id: z.number(), name: z.string() });

// A route that returns whatever `payload` currently holds, so each test picks the shape.
function appReturning(payload: () => unknown, options: Parameters<typeof createApp>[0] = {}, status = 200) {
  const app = createApp(options);
  app.get("/user", defineRoute({ response: userResponse }, (c) => c.json(payload(), status as 200)));
  return app;
}

const savedEnv = { node: process.env.NODE_ENV, mode: process.env.BACKON_VALIDATE_RESPONSES };
afterEach(() => {
  if (savedEnv.node === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = savedEnv.node;
  if (savedEnv.mode === undefined) delete process.env.BACKON_VALIDATE_RESPONSES;
  else process.env.BACKON_VALIDATE_RESPONSES = savedEnv.mode;
});

describe("strict (the default outside production)", () => {
  it("passes a response that matches untouched", async () => {
    const res = await appReturning(() => ({ id: 1, name: "Ann" })).request("/user");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: 1, name: "Ann" });
  });

  it("fails a response that doesn't match with a 500 invalid_response, naming the problem", async () => {
    const res = await appReturning(() => ({ id: "1" })).request("/user");
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: { code: string; details: { fieldErrors: Record<string, string[]> } } };
    expect(body.error.code).toBe("invalid_response");
    expect(Object.keys(body.error.details.fieldErrors).sort()).toEqual(["id", "name"]);
  });

  it("only looks at successful responses: an error body keeps its own shape", async () => {
    const res = await appReturning(() => ({ error: { code: "not_found" } }), {}, 404).request("/user");
    expect(res.status).toBe(404);
  });

  it("ignores a response with no JSON to check", async () => {
    const app = createApp();
    app.get("/empty", defineRoute({ response: userResponse }, () => new Response(null, { status: 204 })));
    app.get("/text", defineRoute({ response: userResponse }, (c) => c.text("hello")));
    expect((await app.request("/empty")).status).toBe(204);
    expect(await (await app.request("/text")).text()).toBe("hello");
  });

  it("does nothing for a route with no response schema", async () => {
    const app = createApp();
    app.get("/free", defineRoute({}, (c) => c.json({ anything: true })));
    expect((await app.request("/free")).status).toBe(200);
  });
});

describe("warn", () => {
  it("sends the response as it is, and logs what didn't match", async () => {
    const error = spyOn(logger, "error").mockImplementation(() => {});
    try {
      const res = await appReturning(() => ({ id: "1" }), { validateResponses: "warn" }).request("/user");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ id: "1" });
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      error.mockRestore();
    }
  });
});

describe("strip", () => {
  it("sends only the fields the schema lists, so a stray password hash never leaves", async () => {
    const res = await appReturning(() => ({ id: 1, name: "Ann", passwordHash: "secret" }), { validateResponses: "strip" }).request("/user");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: 1, name: "Ann" });
  });

  it("keeps the status and the headers the handler set", async () => {
    const app = createApp({ validateResponses: "strip" });
    app.post(
      "/user",
      defineRoute({ response: userResponse }, (c) => {
        c.header("x-custom", "yes");
        return c.json({ id: 1, name: "Ann", extra: true }, 201);
      })
    );
    const res = await app.request("/user", { method: "POST" });
    expect(res.status).toBe(201);
    expect(res.headers.get("x-custom")).toBe("yes");
    expect(await res.json()).toEqual({ id: 1, name: "Ann" });
  });

  it("still fails a response that is missing what the schema requires", async () => {
    const res = await appReturning(() => ({ id: 1 }), { validateResponses: "strip" }).request("/user");
    expect(res.status).toBe(500);
  });
});

describe("off, and the production default", () => {
  it("off skips the check", async () => {
    const res = await appReturning(() => ({ nope: true }), { validateResponses: "off" }).request("/user");
    expect(res.status).toBe(200);
  });

  it("is off in production unless told otherwise", async () => {
    process.env.NODE_ENV = "production";
    const res = await appReturning(() => ({ nope: true })).request("/user");
    expect(res.status).toBe(200);
  });

  it("can be turned on in production, without leaking what didn't match", async () => {
    process.env.NODE_ENV = "production";
    const error = spyOn(logger, "error").mockImplementation(() => {});
    try {
      const res = await appReturning(() => ({ nope: true }), { validateResponses: "strict" }).request("/user");
      expect(res.status).toBe(500);
      const body = (await res.json()) as { error: { code: string; details?: unknown } };
      expect(body.error.code).toBe("invalid_response");
      expect(body.error.details).toBeUndefined();
      expect(error).toHaveBeenCalledTimes(1); // the server's log still has it
    } finally {
      error.mockRestore();
    }
  });

  it("follows BACKON_VALIDATE_RESPONSES when createApp doesn't say", async () => {
    process.env.BACKON_VALIDATE_RESPONSES = "off";
    expect((await appReturning(() => ({ nope: true })).request("/user")).status).toBe(200);
  });

  it("refuses a mode it doesn't know, instead of quietly not validating", () => {
    expect(() => createApp({ validateResponses: "loud" as never })).toThrow("validateResponses must be");
  });
});

describe("OpenAPI", () => {
  const build = () => {
    const app = createApp();
    app.get(
      "/users",
      defineRoute(
        { query: z.object({ limit: z.coerce.number().int().default(20) }), response: z.array(userResponse) },
        (c) => c.json([])
      )
    );
    app.post("/users", defineRoute({ body: z.object({ name: z.string() }), response: userResponse, responseStatus: 201 }, (c) => c.json({ id: 1, name: "A" }, 201)));
    app.get("/plain", defineRoute({}, (c) => c.json({})));
    return generateOpenApiSpec(app) as any;
  };

  it("documents the response schema under the route's status", () => {
    const spec = build();
    expect(spec.paths["/users"].get.responses["200"].content["application/json"].schema.type).toBe("array");
    expect(spec.paths["/users"].post.responses["201"].content["application/json"].schema.properties.name.type).toBe("string");
    expect(spec.paths["/users"].post.responses["200"]).toBeUndefined();
  });

  it("keeps the bare 'Success' entry for a route without a response schema", () => {
    expect(build().paths["/plain"].get.responses["200"]).toEqual({ description: "Success" });
  });

  it("documents a query parameter that has a default as optional", () => {
    const limit = build().paths["/users"].get.parameters.find((p: { name: string }) => p.name === "limit");
    expect(limit.required).toBe(false);
    expect(limit.schema.type).toBe("integer");
  });
});
