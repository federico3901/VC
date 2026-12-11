import { NextResponse } from "next/server";
import { accountsEnabled, activeAdminCount, clearAccountCache, createUser, passwordProblem, publicUser } from "@/lib/server/accounts";
import { logEvent } from "@/lib/server/audit";
import { errorResponse, readJson, setUserCookie } from "@/lib/server/http";
import { schemaStatus } from "@/lib/server/schema";
import { requireSession, sameOrigin } from "@/lib/server/session";

export const dynamic = "force-dynamic";

// POST { username, displayName, email, password }: creates the first admin account.
// Allowed only while no active admin exists, for someone signed in with the team password.
// From then on everyone signs in with a personal account (this browser is switched over at once).
export async function POST(req: Request) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Bad origin" }, { status: 403 });
  const s = await requireSession();
  if (s instanceof NextResponse) return s;
  if (s.kind !== "shared") return NextResponse.json({ error: "Accounts are already set up." }, { status: 409 });
  const schema = await schemaStatus(true);
  if (schema.error) return NextResponse.json({ error: `Cannot reach the database: ${schema.error}` }, { status: 503 });
  if (!schema.v2) return NextResponse.json({ error: "Run the setup SQL in Supabase first.", missing: schema.missing }, { status: 409 });
  try {
    // Fresh and strict: any doubt means no new admin.
    clearAccountCache();
    if ((await accountsEnabled()) || (await activeAdminCount()) > 0) return NextResponse.json({ error: "Accounts are already set up." }, { status: 409 });
  } catch (e) {
    return NextResponse.json({ error: `Cannot reach the database: ${(e as Error).message}` }, { status: 503 });
  }

  const body = await readJson<{ username: string; displayName: string; email: string; password: string }>(req);
  const problem = passwordProblem(body.password);
  if (problem) return NextResponse.json({ error: problem }, { status: 400 });
  try {
    const user = await createUser({
      username: String(body.username ?? ""),
      displayName: String(body.displayName ?? ""),
      email: typeof body.email === "string" ? body.email : "",
      role: "admin",
      password: body.password as string,
      mustChange: false,
    });
    await logEvent({ actor_type: "user", actor_id: user.id, actor_name: user.display_name, via: "", action: "accounts.setup", summary: `Set up accounts; first admin @${user.username}` });
    return setUserCookie(NextResponse.json({ user: publicUser(user) }), user.id, user.session_version);
  } catch (e) {
    return errorResponse(e);
  }
}
