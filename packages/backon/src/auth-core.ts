import { sign, verify } from "hono/jwt";
import type { JWTPayload } from "hono/utils/jwt/types";
import type { SignatureAlgorithm } from "hono/utils/jwt/jwa";

/**
 * Shared by the Hono and Express auth helpers — JWT signing/verification
 * and cookie token extraction are identical across frameworks, built on
 * hono/jwt and Web Crypto so no extra dependencies are needed.
 */
export interface VerifyJwtOptions {
  /** Secret used to verify the token's signature. */
  secret: string;
  /**
   * Algorithm to verify with. Defaults to HS256. Deliberately not inferred
   * from the token's own header — trusting that is how "alg: none" and
   * algorithm-confusion attacks work, so backon always verifies against an
   * algorithm the server chose, never one the token claims for itself.
   */
  alg?: SignatureAlgorithm;
  /**
   * Optional cookie name to fall back to when no `Authorization: Bearer`
   * header is present (e.g. `"authToken"`).
   */
  cookieName?: string;
  /**
   * When set alongside `cookieName`, verifies Hono-style signed cookies
   * (`<value>.<base64-hmac-sha256>`) using this secret before verifying the JWT.
   */
  cookieSecret?: string;
}

export interface SignJwtOptions {
  /** Secret used to sign the token. */
  secret: string;
  /** Algorithm to sign with. Defaults to HS256. */
  alg?: SignatureAlgorithm;
  /**
   * Token lifetime in seconds. When `payload.exp` is omitted, sets
   * `exp = Math.floor(Date.now() / 1000) + expiresInSeconds`. Defaults to
   * 7 days so a leaked token can't be used forever; pass `null` to issue a
   * token that never expires.
   */
  expiresInSeconds?: number | null;
}

const DEFAULT_ALG: SignatureAlgorithm = "HS256";
const DEFAULT_EXPIRES_IN_SECONDS = 7 * 24 * 60 * 60; // 7 days
const textEncoder = new TextEncoder();

/** Signs a JWT payload using HS256 by default (matching requireAuth's default). */
export function signJwt(payload: JWTPayload, options: SignJwtOptions): Promise<string> {
  const lifetime = options.expiresInSeconds === undefined ? DEFAULT_EXPIRES_IN_SECONDS : options.expiresInSeconds;
  const finalPayload: JWTPayload =
    lifetime !== null && payload.exp === undefined
      ? { ...payload, exp: Math.floor(Date.now() / 1000) + lifetime }
      : payload;
  return sign(finalPayload, options.secret, options.alg ?? DEFAULT_ALG);
}

/** Verifies a JWT's signature and standard claims (exp/nbf/iat), returns its payload. Throws on any failure. */
export function verifyJwt(token: string, options: VerifyJwtOptions): Promise<JWTPayload> {
  return verify(token, options.secret, options.alg ?? DEFAULT_ALG);
}

/** Pulls the token out of a `Bearer <token>` Authorization header, or undefined if it's missing/malformed. */
export function extractBearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = header.trim().match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : undefined;
}

/** Parses one named cookie from a raw `Cookie` request header, decoding percent-encoding. */
export function parseCookieHeader(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    if (key !== name) continue;
    const raw = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return undefined;
}

/** Verifies a Hono-compatible signed cookie (`<value>.<base64-hmac-sha256>`) using Web Crypto. */
export async function verifySignedCookieValue(signedValue: string, secret: string): Promise<string | undefined> {
  const dot = signedValue.lastIndexOf(".");
  if (dot <= 0) return undefined;

  const value = signedValue.slice(0, dot);
  const sigB64 = signedValue.slice(dot + 1);
  if (sigB64.length !== 44 || !sigB64.endsWith("=")) return undefined;

  let sigBytes: Uint8Array<ArrayBuffer>;
  try {
    const binary = atob(sigB64);
    sigBytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i++) sigBytes[i] = binary.charCodeAt(i);
  } catch {
    return undefined;
  }

  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const valid = await crypto.subtle.verify("HMAC", key, sigBytes, textEncoder.encode(value));
  return valid ? value : undefined;
}

/**
 * Extracts a JWT from `Authorization: Bearer <token>`, or falls back to
 * `options.cookieName` (verifying its HMAC signature if `options.cookieSecret`
 * is configured).
 */
export async function extractAuthToken(
  authHeader: string | undefined,
  cookieHeader: string | undefined,
  options: VerifyJwtOptions
): Promise<string | undefined> {
  const bearer = extractBearerToken(authHeader);
  if (bearer) return bearer;
  if (!options.cookieName) return undefined;

  const rawCookie = parseCookieHeader(cookieHeader, options.cookieName);
  if (!rawCookie) return undefined;

  if (options.cookieSecret) {
    return verifySignedCookieValue(rawCookie, options.cookieSecret);
  }
  return rawCookie;
}
