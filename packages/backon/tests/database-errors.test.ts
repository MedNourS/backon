import { describe, expect, it } from "bun:test";
import request from "supertest";
import { attachErrorHandler, createApp as createExpressApp } from "../src/express/create-app";
import { createApp } from "../src/create-app";
import { appErrorFromDatabase } from "../src/error";

// What drivers throw when a constraint is violated: an Error with the SQLSTATE on `code`.
const dbError = (code: string) => Object.assign(new Error('duplicate key value violates unique constraint "users_email_key"'), { code, detail: "Key (email)=(a@x.co) already exists." });

describe("appErrorFromDatabase", () => {
  it("reads a duplicate value as a 409 conflict", () => {
    expect(appErrorFromDatabase(dbError("23505"))).toMatchObject({ statusCode: 409, code: "conflict" });
  });

  it("reads a dangling reference as a 409 invalid_reference", () => {
    expect(appErrorFromDatabase(dbError("23503"))).toMatchObject({ statusCode: 409, code: "invalid_reference" });
  });

  it("looks through `cause`, where newer Drizzle versions put the driver's error", () => {
    const wrapped = new Error("Failed query", { cause: dbError("23505") });
    expect(appErrorFromDatabase(wrapped)).toMatchObject({ code: "conflict" });
  });

  it("leaves every other error alone, so real bugs stay 500s", () => {
    expect(appErrorFromDatabase(dbError("42P01"))).toBeUndefined(); // table doesn't exist
    expect(appErrorFromDatabase(dbError("23502"))).toBeUndefined(); // not-null: a bug in the code
    expect(appErrorFromDatabase(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBeUndefined();
    expect(appErrorFromDatabase(new Error("plain"))).toBeUndefined();
    expect(appErrorFromDatabase(null)).toBeUndefined();
    expect(appErrorFromDatabase("23505")).toBeUndefined();
  });

  it("never repeats the driver's message, which names tables, columns and values", () => {
    const message = appErrorFromDatabase(dbError("23505"))!.message;
    expect(message).not.toContain("users_email_key");
    expect(message).not.toContain("a@x.co");
  });
});

describe("the central error handlers", () => {
  it("Hono answers a unique violation with a 409 in the standard shape", async () => {
    const app = createApp();
    app.post("/signup", () => {
      throw dbError("23505");
    });
    const res = await app.request("/signup", { method: "POST" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: { code: "conflict", message: "That value is already in use" } });
  });

  it("Hono still answers an unrelated database error with a generic 500", async () => {
    const app = createApp();
    app.get("/x", () => {
      throw dbError("42P01");
    });
    const res = await app.request("/x");
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("users_email_key");
  });

  it("Express answers a foreign-key violation with a 409 in the standard shape", async () => {
    const app = createExpressApp();
    app.post("/posts", () => {
      throw dbError("23503");
    });
    attachErrorHandler(app);
    const res = await request(app).post("/posts");
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("invalid_reference");
  });
});
