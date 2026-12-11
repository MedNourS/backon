import { describe, expect, it } from "bun:test";
import { createApp } from "../src/create-app";
import { rateLimit } from "../src/rate-limit";

// A login limiter has to key on something in the request body (the email),
// and reading a body is async. If the limiter ever uses the pending Promise
// itself as the key, every request gets a fresh bucket and nothing is limited.
describe("rateLimit with an async keyGenerator", () => {
  const build = () => {
    const app = createApp();
    app.post(
      "/login",
      rateLimit({
        max: 2,
        keyGenerator: async (c) => {
          const body = (await c.req.raw.clone().json().catch(() => ({}))) as { email?: string };
          return body.email?.trim().toLowerCase() || "unknown";
        },
      }),
      (c) => c.text("ok")
    );
    return (email: string) =>
      app.request("/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email }) });
  };

  it("limits repeated attempts for the same key", async () => {
    const login = build();
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await login("victim@x.co")).status);
    expect(statuses).toEqual([200, 200, 429, 429]);
  });

  it("keeps different keys apart, and treats the same email in another case as the same key", async () => {
    const login = build();
    expect((await login("a@x.co")).status).toBe(200);
    expect((await login("b@x.co")).status).toBe(200);
    expect((await login("A@X.CO")).status).toBe(200);
    expect((await login("a@x.co")).status).toBe(429);
    expect((await login("b@x.co")).status).toBe(200);
  });
});
