// Who is making this request. Every API route checks it (the middleware only checks the cookie's
// signature): an account that was disabled, deleted or signed out elsewhere stops working within
// seconds (each server instance keeps an account row for up to 15 s; the instance that made the change
// at once).
import "server-only";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { appPassword, readSessionCookie, SESSION_COOKIE } from "@/lib/auth";
import { PgError } from "@/lib/supabase";
import { accountsEnabled, getUser, noteAccountsInUse, type AppUser } from "./accounts";
import { schemaStatus } from "./schema";

export type Session =
  | { kind: "shared"; isAdmin: true; user: null; name: string }
  | { kind: "user"; isAdmin: boolean; user: AppUser; name: string };

const SHARED: Session = { kind: "shared", isAdmin: true, user: null, name: "Team" };

export async function getSession(): Promise<Session | null> {
  const cookie = (await cookies()).get(SESSION_COOKIE)?.value;
  const s = await readSessionCookie(cookie);
  if (!s) {
    // Local development without APP_PASSWORD stays open, as before (never in production).
    if (!appPassword() && process.env.NODE_ENV !== "production" && !(await accountsEnabled())) return SHARED;
    return null;
  }
  if (s.kind === "shared") return (await accountsEnabled()) ? null : SHARED;
  // A validly signed personal cookie means accounts are in use: never fall back to the team password.
  noteAccountsInUse();
  const st = await schemaStatus();
  // A database error is not "signed out": answer 503 so the browser keeps its session and retries.
  if (st.error) throw new PgError(st.error, 503);
  if (!st.v2) return null;
  let user = await getUser(s.u);
  // The short cache may predate a password change made on another server instance: re-read
  // before turning someone away or sending them to change their password.
  if (user && (user.session_version !== s.v || user.must_change_password)) user = await getUser(s.u, true);
  if (!user || user.disabled || user.session_version !== s.v) return null;
  return { kind: "user", isAdmin: user.role === "admin", user, name: user.display_name || user.username };
}

/**
 * The session, or the error response to return (401 signed out, 403 not admin or temporary
 * password not changed yet, 503 database down). `allowPending` lets someone who still has a
 * temporary password reach their profile to change it. `fresh` re-reads the account instead of
 * trusting the 15 s cache: used for security changes (passwords, accounts, sign-outs, AI approvals),
 * so a session ended on another server instance cannot make them meanwhile.
 */
export async function requireSession(opts: { admin?: boolean; allowPending?: boolean; fresh?: boolean } = {}): Promise<Session | NextResponse> {
  let s: Session | null;
  try {
    s = await getSession();
    if (s?.kind === "user" && opts.fresh) {
      const u = await getUser(s.user.id, true);
      s = u && !u.disabled && u.session_version === s.user.session_version ? { ...s, user: u, isAdmin: u.role === "admin" } : null;
    }
  } catch (e) {
    return NextResponse.json({ error: `Cannot check your sign-in: ${(e as Error).message}` }, { status: 503 });
  }
  if (!s) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (s.kind === "user" && s.user.must_change_password && !opts.allowPending)
    return NextResponse.json({ error: "Choose your own password first (Settings → Profile).", mustChangePassword: true }, { status: 403 });
  if (opts.admin && !s.isAdmin) return NextResponse.json({ error: "Only an admin can do this." }, { status: 403 });
  return s;
}

/** Rejects cross-site form posts: state-changing requests must come from this app's own pages. */
export function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true; // same-origin fetches from older browsers / server-side calls
  try {
    const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}
