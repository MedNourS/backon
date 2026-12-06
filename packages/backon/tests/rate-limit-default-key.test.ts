import { describe, expect, it, spyOn } from "bun:test";
import { createApp } from "../src/create-app";
import { logger } from "../src/logger";
import { rateLimit } from "../src/rate-limit";

// What each runtime hands Hono as `c.env`: Bun passes its server, whose
// requestIP() reports the connection's address; @hono/node-server nests the
// Node request under `incoming`.
const bunEnv = (address: string) => ({ requestIP: () => ({ address }) });
const nodeEnv = (address: string) => ({ incoming: { socket: { remoteAddress: address } } });

function loginApp(options: Parameters<typeof rateLimit>[0]) {
  const app = createApp();
  app.post("/login", rateLimit(options), (c) => c.text("ok"));
  return app;
}

const statuses = async (calls: (Response | Promise<Response>)[]) => (await Promise.all(calls)).map((r) => r.status);

describe("rateLimit default key", () => {
  it("keeps distinct clients apart using the connection address (Bun)", async () => {
    const app = loginApp({ max: 2 });
    const calls = ["1.1.1.1", "2.2.2.2", "3.3.3.3", "4.4.4.4", "5.5.5.5"].map((ip) =>
      app.request("/login", { method: "POST" }, bunEnv(ip))
    );
    expect(await statuses(calls)).toEqual([200, 200, 200, 200, 200]);
  });

  it("keeps distinct clients apart using the connection address (Node)", async () => {
    const app = loginApp({ max: 2 });
    const calls = ["1.1.1.1", "2.2.2.2", "3.3.3.3"].map((ip) => app.request("/login", { method: "POST" }, nodeEnv(ip)));
    expect(await statuses(calls)).toEqual([200, 200, 200]);
  });

  it("still limits one client that connects repeatedly", async () => {
    const app = loginApp({ max: 2 });
    const results: number[] = [];
    for (let i = 0; i < 4; i++) results.push((await app.request("/login", { method: "POST" }, bunEnv("9.9.9.9"))).status);
    expect(results).toEqual([200, 200, 429, 429]);
  });

  it("ignores a spoofed X-Forwarded-For when trustProxy is off", async () => {
    const app = loginApp({ max: 2 });
    const results: number[] = [];
    for (let i = 0; i < 4; i++) {
      results.push(
        (await app.request("/login", { method: "POST", headers: { "x-forwarded-for": `7.7.7.${i}` } }, bunEnv("9.9.9.9"))).status
      );
    }
    expect(results).toEqual([200, 200, 429, 429]);
  });

  it("tells clients apart by X-Forwarded-For when trustProxy is on, even with no connection info (Vercel)", async () => {
    const app = loginApp({ max: 1, trustProxy: true });
    const first = await app.request("/login", { method: "POST", headers: { "x-forwarded-for": "1.1.1.1" } });
    const other = await app.request("/login", { method: "POST", headers: { "x-forwarded-for": "2.2.2.2" } });
    const repeat = await app.request("/login", { method: "POST", headers: { "x-forwarded-for": "1.1.1.1" } });
    expect([first.status, other.status, repeat.status]).toEqual([200, 200, 429]);
  });

  it("warns once per limiter when it has nothing to tell clients apart, then shares a bucket", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const app = loginApp({ max: 5 });
      await app.request("/login", { method: "POST" });
      await app.request("/login", { method: "POST" });
      await app.request("/login", { method: "POST" });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain("trustProxy: true");
    } finally {
      warn.mockRestore();
    }
  });

  it("does not warn when a keyGenerator is supplied", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const app = loginApp({ max: 5, keyGenerator: () => "k" });
      await app.request("/login", { method: "POST" });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
