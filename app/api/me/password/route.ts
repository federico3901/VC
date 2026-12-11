import { NextResponse } from "next/server";
import { getUser, passwordProblem, updateUser } from "@/lib/server/accounts";
import { actorOf, logEvent } from "@/lib/server/audit";
import { hashPassword, verifyPassword } from "@/lib/server/crypto";
import { errorResponse, readJson, setUserCookie } from "@/lib/server/http";
import { requireSession, sameOrigin } from "@/lib/server/session";

export const dynamic = "force-dynamic";

// POST { current, next }: change your own password. Other devices are signed out; this one stays in.
export async function POST(req: Request) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Bad origin" }, { status: 403 });
  const s = await requireSession({ allowPending: true, fresh: true });
  if (s instanceof NextResponse) return s;
  if (s.kind !== "user") return NextResponse.json({ error: "Sign in with your own account to change a password." }, { status: 400 });
  const body = await readJson<{ current: string; next: string }>(req);
  const fresh = await getUser(s.user.id, true);
  if (!fresh) return NextResponse.json({ error: "Account not found" }, { status: 404 });
  if (typeof body.current !== "string" || !(await verifyPassword(body.current, fresh.password_hash))) {
    await new Promise((r) => setTimeout(r, 600));
    return NextResponse.json({ error: "Your current password is not right." }, { status: 400 });
  }
  const problem = passwordProblem(body.next);
  if (problem) return NextResponse.json({ error: problem }, { status: 400 });
  if (body.next === body.current) return NextResponse.json({ error: "Choose a password different from the current one." }, { status: 400 });
  try {
    const user = await updateUser(
      s.user.id,
      { password_hash: await hashPassword(body.next as string), session_version: fresh.session_version + 1, must_change_password: false },
      { ifSessionVersion: fresh.session_version },
    );
    if (!user) return NextResponse.json({ error: "Your account changed meanwhile. Try again." }, { status: 409 });
    await logEvent({ ...actorOf(s), via: "", action: "password.change", summary: "Changed their password" });
    return setUserCookie(NextResponse.json({ ok: true }), user.id, user.session_version);
  } catch (e) {
    return errorResponse(e);
  }
}
