import { describe, expect, it } from "bun:test";
import { createApp } from "../src/create-app";
import { rateLimit } from "../src/rate-limit";
import { RateLimiter } from "../src/rate-limit-core";

describe("rateLimit (Hono)", () => {
  it("allows requests under the limit and blocks once it's exceeded", async () => {
    const app = createApp();
    app.use("/limited", rateLimit({ windowMs: 60_000, max: 2 }));
    app.get("/limited", (c) => c.json({ ok: true }));

    const first = await app.request("/limited");
    const second = await app.request("/limited");
    const third = await app.request("/limited");

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(third.status).toBe(429);

    const body = (await third.json()) as { error: { code: string } };
    expect(body.error.code).toBe("rate_limited");
    expect(third.headers.get("retry-after")).toBeTruthy();
  });

  it("tracks separate keys independently via a custom keyGenerator", async () => {
    const app = createApp();
    app.use("/limited", rateLimit({ windowMs: 60_000, max: 1, keyGenerator: (c) => c.req.header("x-user") ?? "anon" }));
    app.get("/limited", (c) => c.json({ ok: true }));

    const userA1 = await app.request("/limited", { headers: { "x-user": "a" } });
    const userB1 = await app.request("/limited", { headers: { "x-user": "b" } });
    const userA2 = await app.request("/limited", { headers: { "x-user": "a" } });

    expect(userA1.status).toBe(200);
    expect(userB1.status).toBe(200); // different key, unaffected by user A's usage
    expect(userA2.status).toBe(429); // user A's second request within the same window
  });

  it("ignores spoofed X-Forwarded-For unless trustProxy is enabled, and handles blank headers", async () => {
    const untrusted = createApp();
    untrusted.use("/limited", rateLimit({ windowMs: 60_000, max: 1 }));
    untrusted.get("/limited", (c) => c.json({ ok: true }));

    expect((await untrusted.request("/limited", { headers: { "x-forwarded-for": "1.1.1.1" } })).status).toBe(200);
    expect((await untrusted.request("/limited", { headers: { "x-forwarded-for": "2.2.2.2" } })).status).toBe(429);

    const trusted = createApp();
    trusted.use("/limited", rateLimit({ windowMs: 60_000, max: 1, trustProxy: true }));
    trusted.get("/limited", (c) => c.json({ ok: true }));

    expect((await trusted.request("/limited", { headers: { "x-forwarded-for": "1.1.1.1" } })).status).toBe(200);
    expect((await trusted.request("/limited", { headers: { "x-forwarded-for": "2.2.2.2" } })).status).toBe(200);
    expect((await trusted.request("/limited", { headers: { "x-forwarded-for": "" } })).status).toBe(200);
    expect((await trusted.request("/limited")).status).toBe(429);
  });

  it("evicts oldest keys when RateLimiter hits maxKeys", () => {
    const limiter = new RateLimiter(60_000, 1, 2);
    expect(limiter.check("a", 1000).allowed).toBe(true);
    expect(limiter.check("b", 1000).allowed).toBe(true);
    expect(limiter.check("c", 1000).allowed).toBe(true); // evicts "a"
    expect(limiter.check("a", 1000).allowed).toBe(true); // fresh bucket
  });
});
