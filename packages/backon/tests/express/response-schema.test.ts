import { afterEach, describe, expect, it, spyOn } from "bun:test";
import request from "supertest";
import { z } from "zod";
import { attachErrorHandler, createApp } from "../../src/express/create-app";
import { defineRoute } from "../../src/express/define-route";
import { logger } from "../../src/logger";

const userResponse = z.object({ id: z.number(), name: z.string() });

function appReturning(payload: () => unknown, options: Parameters<typeof createApp>[0] = {}, status = 200) {
  const app = createApp(options);
  app.get("/user", defineRoute({ response: userResponse }, async (c) => c.json(payload(), status)));
  attachErrorHandler(app);
  return app;
}

const savedEnv = process.env.NODE_ENV;
afterEach(() => {
  if (savedEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = savedEnv;
});

describe("express defineRoute response schema", () => {
  it("passes a matching response untouched", async () => {
    const res = await request(appReturning(() => ({ id: 1, name: "Ann" }))).get("/user");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: 1, name: "Ann" });
  });

  it("fails a response that doesn't match with a 500 invalid_response", async () => {
    const res = await request(appReturning(() => ({ id: "1" }))).get("/user");
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe("invalid_response");
    expect(Object.keys(res.body.error.details.fieldErrors).sort()).toEqual(["id", "name"]);
  });

  it("only checks successful responses", async () => {
    const res = await request(appReturning(() => ({ error: { code: "not_found" } }), {}, 404)).get("/user");
    expect(res.status).toBe(404);
  });

  it("warn logs and sends the response anyway", async () => {
    const error = spyOn(logger, "error").mockImplementation(() => {});
    try {
      const res = await request(appReturning(() => ({ id: "1" }), { validateResponses: "warn" })).get("/user");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ id: "1" });
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      error.mockRestore();
    }
  });

  it("strip sends only the listed fields, keeping the status", async () => {
    const app = createApp({ validateResponses: "strip" });
    app.post("/user", defineRoute({ response: userResponse }, async (c) => c.json({ id: 1, name: "Ann", passwordHash: "secret" }, 201)));
    attachErrorHandler(app);
    const res = await request(app).post("/user");
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ id: 1, name: "Ann" });
  });

  it("is off in production by default, and off when asked", async () => {
    process.env.NODE_ENV = "production";
    expect((await request(appReturning(() => ({ nope: true }))).get("/user")).status).toBe(200);
    process.env.NODE_ENV = "test";
    expect((await request(appReturning(() => ({ nope: true }), { validateResponses: "off" })).get("/user")).status).toBe(200);
  });

  it("refuses a mode it doesn't know", () => {
    expect(() => createApp({ validateResponses: "loud" as never })).toThrow("validateResponses must be");
  });
});
