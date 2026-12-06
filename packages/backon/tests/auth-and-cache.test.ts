import { describe, expect, it } from "bun:test";
import request from "supertest";
import { z } from "zod";
import {
  AppError,
  cacheControl,
  createApp,
  defineRoute,
  requireAuth,
  setCookie,
  setSignedCookie,
  signJwt,
} from "../src/index";
import { extractBearerToken } from "../src/auth-core";
import {
  attachErrorHandler,
  cacheControl as expressCacheControl,
  createApp as createExpressApp,
  defineRoute as expressDefineRoute,
  requireAuth as expressRequireAuth,
  signJwt as expressSignJwt,
} from "../src/express/index";

const SECRET = "test-super-secret-key-at-least-32-chars";
const COOKIE_SECRET = "cookie-hmac-secret-key-for-testing";

describe("signJwt + cookie-aware requireAuth (Hono & Express)", () => {
  it("verifies unsigned cookies and Hono-signed cookies in both Hono and Express", async () => {
    const token = await signJwt({ sub: "user-42", role: "student" }, { secret: SECRET, expiresInSeconds: 3600 });
    const expressToken = await expressSignJwt({ sub: "user-99" }, { secret: SECRET });
    expect(typeof expressToken).toBe("string");

    const honoApp = createApp();
    honoApp.post("/login-plain", (c) => {
      setCookie(c, "authToken", token, { httpOnly: true, path: "/" });
      return c.json({ ok: true });
    });
    honoApp.post("/login-signed", async (c) => {
      await setSignedCookie(c, "authToken", token, COOKIE_SECRET, { httpOnly: true, path: "/" });
      return c.json({ ok: true });
    });
    honoApp.get("/plain-me", requireAuth({ secret: SECRET, cookieName: "authToken" }), (c) =>
      c.json({ auth: c.get("auth") })
    );
    honoApp.get(
      "/signed-me",
      requireAuth({ secret: SECRET, cookieName: "authToken", cookieSecret: COOKIE_SECRET }),
      (c) => c.json({ auth: c.get("auth") })
    );

    const plainLogin = await honoApp.request("/login-plain", { method: "POST" });
    const plainCookieHeader = plainLogin.headers.get("set-cookie")!.split(";")[0]!;
    const honoPlainMe = await honoApp.request("/plain-me", { headers: { Cookie: plainCookieHeader } });
    expect(honoPlainMe.status).toBe(200);
    expect(((await honoPlainMe.json()) as any).auth.sub).toBe("user-42");

    const signedLogin = await honoApp.request("/login-signed", { method: "POST" });
    const signedCookieHeader = signedLogin.headers.get("set-cookie")!.split(";")[0]!;

    const honoSignedMe = await honoApp.request("/signed-me", { headers: { Cookie: signedCookieHeader } });
    expect(honoSignedMe.status).toBe(200);
    expect(((await honoSignedMe.json()) as any).auth.role).toBe("student");

    const tampered = await honoApp.request("/signed-me", {
      headers: { Cookie: signedCookieHeader.replace(token, `${token}x`) },
    });
    expect(tampered.status).toBe(401);

    const expressApp = createExpressApp();
    expressApp.get(
      "/signed-me",
      expressRequireAuth({ secret: SECRET, cookieName: "authToken", cookieSecret: COOKIE_SECRET }),
      expressDefineRoute({}, (c) => c.json({ auth: c.get("auth") }))
    );
    attachErrorHandler(expressApp);

    const expressOk = await request(expressApp).get("/signed-me").set("Cookie", signedCookieHeader);
    expect(expressOk.status).toBe(200);
    expect(expressOk.body.auth.sub).toBe("user-42");

    const expressBad = await request(expressApp)
      .get("/signed-me")
      .set("Cookie", signedCookieHeader.replace(token, `${token}x`));
    expect(expressBad.status).toBe(401);
  });
});

describe("cacheControl middleware (Hono & Express)", () => {
  it("sets public edge caching headers and private headers appropriately", async () => {
    const honoApp = createApp();
    honoApp.get("/public", cacheControl({ sMaxAge: 60, staleWhileRevalidate: 300 }), (c) => c.json({ ok: true }));
    honoApp.get("/private", cacheControl({ private: true, maxAge: 30, sMaxAge: 60 }), (c) => c.json({ ok: true }));
    honoApp.get("/nostore", cacheControl({ noStore: true }), (c) => c.json({ ok: true }));

    const pub = await honoApp.request("/public");
    expect(pub.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=60, stale-while-revalidate=300");

    const priv = await honoApp.request("/private");
    expect(priv.headers.get("cache-control")).toBe("private, max-age=30");

    const nostore = await honoApp.request("/nostore");
    expect(nostore.headers.get("cache-control")).toBe("no-store");

    const expressApp = createExpressApp();
    expressApp.get(
      "/public",
      expressCacheControl({ sMaxAge: 120, staleWhileRevalidate: 600 }),
      (_req, res) => res.json({ ok: true })
    );
    const expPub = await request(expressApp).get("/public");
    expect(expPub.headers["cache-control"]).toBe("public, max-age=0, s-maxage=120, stale-while-revalidate=600");
  });

  it("does not apply caching headers to 4xx/5xx error responses in Hono or Express", async () => {
    const honoApp = createApp();
    honoApp.get("/fail", cacheControl({ sMaxAge: 60 }), () => {
      throw new AppError(404, "not_found", "Missing");
    });
    const honoErr = await honoApp.request("/fail");
    expect(honoErr.status).toBe(404);
    expect(honoErr.headers.get("cache-control")).toBeNull();

    const expressApp = createExpressApp();
    expressApp.get("/fail", expressCacheControl({ sMaxAge: 60 }), () => {
      throw new AppError(404, "not_found", "Missing");
    });
    attachErrorHandler(expressApp);
    const expErr = await request(expressApp).get("/fail");
    expect(expErr.status).toBe(404);
    expect(expErr.headers["cache-control"]).toBeUndefined();
  });

  it("rejects malformed Bearer headers with trailing tokens", () => {
    expect(extractBearerToken("Bearer abc.def.ghi")).toBe("abc.def.ghi");
    expect(extractBearerToken("Bearer abc.def.ghi extra")).toBeUndefined();
  });
});

describe("defineRoute empty-body fast path", () => {
  it("handles POST with Content-Length: 0 cleanly against optional body schemas", async () => {
    const app = createApp();
    app.post(
      "/ping",
      defineRoute({ body: z.object({ tag: z.string().optional() }) }, (c, { body }) => c.json({ tag: body.tag ?? "none" }))
    );

    const res = await app.request("/ping", { method: "POST", headers: { "Content-Length": "0" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tag: "none" });
  });
});
