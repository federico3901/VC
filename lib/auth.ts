// Sign-in sessions. Runs in the edge middleware and in route handlers, so it only uses Web Crypto.
//
// Two kinds of session cookie:
// - "shared": the team password (APP_PASSWORD). Used until the first admin account exists, and
//   again if every admin is removed (recovery). Its value is an HMAC of the password, so changing
//   the password logs everyone out.
// - "user": a personal account. The cookie carries the user id, the account's session version and
//   an expiry, signed with the server secret. Changing the password or "sign out other devices"
//   raises the version, which invalidates older cookies (checked on the server, lib/server/session.ts).

export const SESSION_COOKIE = "ti_session";
export const SESSION_MAX_AGE = 60 * 60 * 24 * 30; // 30 days

const clean = (v: string | undefined) => v?.trim().replace(/^["']|["']$/g, "") || null;

export function appPassword(): string | null {
  const p = process.env.APP_PASSWORD?.trim();
  return p ? p : null;
}

/** Secret used to sign personal sessions and encrypt stored secrets. */
export function sessionSecret(): string | null {
  return (
    clean(process.env.AUTH_SECRET) ??
    clean(process.env.SUPABASE_SECRET_KEY) ??
    clean(process.env.SUPABASE_SERVICE_ROLE_KEY) ??
    appPassword()
  );
}

function b64url(bytes: Uint8Array) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): string {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

async function hmac(key: string, msg: string) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(msg))));
}

/** Cookie value for the shared team password. */
export function sessionToken(password: string) {
  return hmac(password, "topline-intake-session-v1");
}

/** Constant-time comparison of two strings of possibly different length. */
export function safeEqual(a: string, b: string) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

export interface UserClaims {
  u: string; // user id
  v: number; // session version
  e: number; // expiry, seconds since epoch
}

export type CookieSession = { kind: "shared" } | ({ kind: "user" } & UserClaims);

export async function userSessionToken(userId: string, version: number, maxAge = SESSION_MAX_AGE) {
  const secret = sessionSecret();
  if (!secret) throw new Error("No server secret");
  const claims: UserClaims = { u: userId, v: version, e: Math.floor(Date.now() / 1000) + maxAge };
  const payload = `u1.${b64url(new TextEncoder().encode(JSON.stringify(claims)))}`;
  return `${payload}.${await hmac(`${secret}|user-session`, payload)}`;
}

/** Checks the cookie's signature (and expiry). Whether the account still exists is checked on the server. */
export async function readSessionCookie(cookie: string | undefined): Promise<CookieSession | null> {
  if (!cookie) return null;
  if (cookie.startsWith("u1.")) {
    const secret = sessionSecret();
    const parts = cookie.split(".");
    if (!secret || parts.length !== 3) return null;
    const payload = `${parts[0]}.${parts[1]}`;
    if (!safeEqual(parts[2], await hmac(`${secret}|user-session`, payload))) return null;
    try {
      const c = JSON.parse(fromB64url(parts[1])) as UserClaims;
      if (typeof c.u !== "string" || typeof c.v !== "number" || typeof c.e !== "number") return null;
      if (c.e * 1000 < Date.now()) return null;
      return { kind: "user", ...c };
    } catch {
      return null;
    }
  }
  const pw = appPassword();
  if (pw && safeEqual(cookie, await sessionToken(pw))) return { kind: "shared" };
  return null;
}

export const cookieOptions = (maxAge = SESSION_MAX_AGE) => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "lax" as const,
  path: "/",
  maxAge,
});
