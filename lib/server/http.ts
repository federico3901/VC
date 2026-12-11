import "server-only";
import { NextResponse } from "next/server";
import { cookieOptions, SESSION_COOKIE, userSessionToken } from "@/lib/auth";
import { PgError } from "@/lib/supabase";

/** JSON error response, keeping 4xx statuses from PgError (e.g. "username taken" → 409). */
export function errorResponse(e: unknown) {
  const status = e instanceof PgError && e.status >= 400 && e.status < 600 ? e.status : 500;
  return NextResponse.json({ error: (e as Error).message }, { status });
}

export async function readJson<T>(req: Request): Promise<Partial<T>> {
  return ((await req.json().catch(() => ({}))) ?? {}) as Partial<T>;
}

/** Signs this browser in as the given account (after setup, a password change, …). */
export async function setUserCookie(res: NextResponse, userId: string, version: number) {
  res.cookies.set(SESSION_COOKIE, await userSessionToken(userId, version), cookieOptions());
  return res;
}
