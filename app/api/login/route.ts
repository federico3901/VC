import { NextResponse } from "next/server";
import { appPassword, cookieOptions, safeEqual, SESSION_COOKIE, sessionToken, userSessionToken } from "@/lib/auth";
import { accountsEnabled, getUserByUsername } from "@/lib/server/accounts";
import { DUMMY_HASH, verifyPassword } from "@/lib/server/crypto";
import { rateLimited } from "@/lib/server/origin";
import { sameOrigin } from "@/lib/server/session";

export const dynamic = "force-dynamic";

const slow = () => new Promise((r) => setTimeout(r, 600)); // slows down guessing

// GET: which sign-in form to show. "accounts" = username + password, "shared" = team password.
export async function GET() {
  // "unknown" when the database cannot be checked (and accounts may exist): the page offers a retry.
  try {
    return NextResponse.json({ mode: (await accountsEnabled()) ? "accounts" : "shared" });
  } catch (e) {
    return NextResponse.json({ mode: "unknown", error: `Cannot reach the database right now: ${(e as Error).message}` }, { status: 503 });
  }
}

export async function POST(req: Request) {
  // Only this app's own sign-in form (no cross-site form posts), and a limit on guessing.
  if (!sameOrigin(req) || !req.headers.get("content-type")?.includes("application/json"))
    return NextResponse.json({ error: "Bad request" }, { status: 400 });
  if (rateLimited(req, "login", 10)) return NextResponse.json({ error: "Too many attempts. Wait a minute and try again." }, { status: 429 });
  const body = (await req.json().catch(() => ({}))) as { username?: unknown; password?: unknown };
  const password = typeof body.password === "string" ? body.password : "";

  let accounts = false;
  try {
    accounts = await accountsEnabled();
  } catch (e) {
    return NextResponse.json({ error: `Cannot reach the database: ${(e as Error).message}`, mode: "unknown" }, { status: 503 });
  }

  if (accounts) {
    const user = typeof body.username === "string" && body.username.trim() ? await getUserByUsername(body.username) : null;
    // Always run one hash check, so a missing user takes as long as a wrong password.
    const ok = (await verifyPassword(password, user?.password_hash ?? DUMMY_HASH)) && !!user && !user.disabled;
    if (!ok || !user) {
      await slow();
      return NextResponse.json({ error: "Wrong username or password", mode: "accounts" }, { status: 401 });
    }
    const res = NextResponse.json({ ok: true, mustChangePassword: user.must_change_password });
    res.cookies.set(SESSION_COOKIE, await userSessionToken(user.id, user.session_version), cookieOptions());
    return res;
  }

  const pw = appPassword();
  if (!pw) return NextResponse.json({ error: "APP_PASSWORD is not set" }, { status: 503 });
  // Compare HMACs rather than raw strings so timing does not leak the password.
  const ok = safeEqual(await sessionToken(password), await sessionToken(pw));
  if (!ok) {
    await slow();
    return NextResponse.json({ error: "Wrong password", mode: "shared" }, { status: 401 });
  }
  const res = NextResponse.json({ ok: true });
  res.cookies.set(SESSION_COOKIE, await sessionToken(pw), cookieOptions());
  return res;
}

export async function DELETE() {
  const res = NextResponse.json({ ok: true });
  res.cookies.set(SESSION_COOKIE, "", { path: "/", maxAge: 0 });
  return res;
}
