import { NextResponse } from "next/server";
import { appPassword } from "@/lib/auth";
import { accountsEnabled, publicUser, updateUser } from "@/lib/server/accounts";
import { actorOf, logEvent } from "@/lib/server/audit";
import { schemaStatus } from "@/lib/server/schema";
import { requireSession, sameOrigin } from "@/lib/server/session";
import { PgError } from "@/lib/supabase";

export const dynamic = "force-dynamic";

// GET: who is signed in, and what the app's setup looks like (for Settings and the top bar).
export async function GET() {
  const s = await requireSession({ allowPending: true });
  if (s instanceof NextResponse) return s;
  // Someone signed in with a personal account proves accounts are on (and needs no extra lookup).
  const [schema, accounts] = await Promise.all([schemaStatus(), s.kind === "user" || accountsEnabled().catch(() => false)]);
  return NextResponse.json({
    kind: s.kind,
    name: s.name,
    isAdmin: s.isAdmin,
    user: s.user ? publicUser(s.user) : null,
    accountsEnabled: accounts,
    // Admins are asked to remove the old team password from Vercel once accounts are on.
    ...(s.kind === "user" && s.isAdmin ? { teamPasswordSet: !!appPassword() } : {}),
    schema: { configured: schema.configured, v2: schema.v2, missing: schema.missing, error: schema.error ?? null },
  });
}

// PATCH: edit your own profile (name, username, email).
export async function PATCH(req: Request) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Bad origin" }, { status: 403 });
  const s = await requireSession({ allowPending: true, fresh: true });
  if (s instanceof NextResponse) return s;
  if (s.kind !== "user") return NextResponse.json({ error: "Sign in with your own account to edit a profile." }, { status: 400 });
  const body = (await req.json().catch(() => ({}))) as { displayName?: unknown; username?: unknown; email?: unknown };
  const patch: { display_name?: string; username?: string; email?: string } = {};
  if (typeof body.displayName === "string") patch.display_name = body.displayName.trim().slice(0, 80);
  if (typeof body.username === "string") patch.username = body.username;
  if (typeof body.email === "string") {
    const email = body.email.trim().slice(0, 200);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return NextResponse.json({ error: "That email address does not look right." }, { status: 400 });
    patch.email = email;
  }
  try {
    const user = await updateUser(s.user.id, patch);
    if (!user) return NextResponse.json({ error: "Account not found" }, { status: 404 });
    await logEvent({ ...actorOf(s), via: "", action: "profile.update", summary: "Updated their profile" });
    return NextResponse.json({ user: publicUser(user) });
  } catch (e) {
    const status = e instanceof PgError ? e.status : 500;
    return NextResponse.json({ error: (e as Error).message }, { status: status >= 400 && status < 600 ? status : 500 });
  }
}
