import { describe, expect, it } from "bun:test";
import { createApp } from "../src/create-app";
import { setCookie, getCookie, deleteCookie } from "../src/index";

describe("createApp", () => {
  it("responds 200 on the built-in /health route", async () => {
    const app = createApp();
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("applies secure headers by default", async () => {
    const app = createApp();
    const res = await app.request("/health");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("attaches a request id header", async () => {
    const app = createApp();
    const res = await app.request("/health");
    expect(res.headers.get("x-request-id")).toBeTruthy();
  });

  it("rejects requests over the body size limit", async () => {
    const app = createApp({ bodyLimitBytes: 10 });
    app.post("/echo", async (c) => c.json(await c.req.json()));
    const res = await app.request("/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ payload: "this is definitely more than ten bytes" }),
    });
    expect(res.status).toBe(413);
  });

  it("turns an unhandled error into a generic 500 with the standard shape", async () => {
    const app = createApp();
    app.get("/boom", () => {
      throw new Error("kaboom");
    });
    const res = await app.request("/boom");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: { code: "internal_error", message: "Something went wrong" },
    });
  });

  it("omits Access-Control-Allow-Credentials by default and sends it when credentials: true", async () => {
    const defaultApp = createApp({ allowedOrigins: ["http://localhost:5173"] });
    const defaultRes = await defaultApp.request("/health", {
      headers: { Origin: "http://localhost:5173" },
    });
    expect(defaultRes.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    expect(defaultRes.headers.get("access-control-allow-credentials")).toBeNull();

    const credApp = createApp({ allowedOrigins: ["http://localhost:5173"], credentials: true });
    const credRes = await credApp.request("/health", {
      headers: { Origin: "http://localhost:5173" },
    });
    expect(credRes.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    expect(credRes.headers.get("access-control-allow-credentials")).toBe("true");
  });

  it("re-exports cookie helpers from the root entry", async () => {
    const app = createApp();
    app.post("/login", (c) => {
      setCookie(c, "session", "abc", { httpOnly: true, path: "/" });
      return c.json({ ok: true });
    });
    app.get("/me", (c) => c.json({ session: getCookie(c, "session") ?? null }));
    app.post("/logout", (c) => {
      deleteCookie(c, "session", { path: "/" });
      return c.json({ ok: true });
    });

    const loginRes = await app.request("/login", { method: "POST" });
    expect(loginRes.headers.get("set-cookie")).toContain("session=abc");

    const meRes = await app.request("/me", { headers: { Cookie: "session=abc" } });
    expect(await meRes.json()).toEqual({ session: "abc" });

    const logoutRes = await app.request("/logout", { method: "POST" });
    expect(logoutRes.headers.get("set-cookie")).toContain("session=;");
  });
});
