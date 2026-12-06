import { describe, expect, it } from "bun:test";
import { decode } from "hono/jwt";
import { signJwt } from "../src/auth-core";

const SEVEN_DAYS = 7 * 24 * 60 * 60;
const now = () => Math.floor(Date.now() / 1000);

async function expOf(token: string): Promise<number | undefined> {
  return decode(token).payload.exp as number | undefined;
}

describe("signJwt expiry", () => {
  it("expires in 7 days by default", async () => {
    const exp = await expOf(await signJwt({ sub: "1" }, { secret: "s" }));
    expect(exp).toBeGreaterThanOrEqual(now() + SEVEN_DAYS - 5);
    expect(exp).toBeLessThanOrEqual(now() + SEVEN_DAYS + 5);
  });

  it("uses expiresInSeconds when given", async () => {
    const exp = await expOf(await signJwt({ sub: "1" }, { secret: "s", expiresInSeconds: 60 }));
    expect(exp).toBeGreaterThanOrEqual(now() + 55);
    expect(exp).toBeLessThanOrEqual(now() + 65);
  });

  it("issues a token that never expires only when asked with null", async () => {
    expect(await expOf(await signJwt({ sub: "1" }, { secret: "s", expiresInSeconds: null }))).toBeUndefined();
  });

  it("leaves an exp the caller already set alone", async () => {
    expect(await expOf(await signJwt({ sub: "1", exp: 1_900_000_000 }, { secret: "s" }))).toBe(1_900_000_000);
  });
});
