import { NextResponse } from "next/server";
import { updateUser } from "@/lib/server/accounts";
import { actorOf, logEvent } from "@/lib/server/audit";
import { errorResponse, setUserCookie } from "@/lib/server/http";
import { revokeUserConnections } from "@/lib/server/oauth";
import { requireSession, sameOrigin } from "@/lib/server/session";

export const dynamic = "force-dynamic";

// DELETE: sign out every other device and disconnect AI apps (this browser stays signed in). Used
// when an account may have been compromised, so an AI connection approved by someone else ends too.
export async function DELETE(req: Request) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Bad origin" }, { status: 403 });
  const s = await requireSession({ allowPending: true, fresh: true });
  if (s instanceof NextResponse) return s;
  if (s.kind !== "user") return NextResponse.json({ error: "Only for personal accounts." }, { status: 400 });
  try {
    // Other sessions end first, so none of them can approve a new AI app meanwhile (codes approved
    // before this are refused at the token endpoint: they carry the old session version).
    const user = await updateUser(s.user.id, { session_version: s.user.session_version + 1 }, { ifSessionVersion: s.user.session_version });
    if (!user) return NextResponse.json({ error: "Your account changed meanwhile. Try again." }, { status: 409 });
    try {
      await revokeUserConnections(s.user.id);
      await revokeUserConnections(s.user.id); // anything approved by a request already under way
    } catch (e) {
      // This browser stays signed in (new cookie) and can try again.
      return setUserCookie(
        NextResponse.json({ error: `Other devices are signed out, but AI apps could not all be disconnected: ${(e as Error).message}. Try again.` }, { status: 502 }),
        user.id,
        user.session_version,
      );
    }
    await logEvent({ ...actorOf(s), via: "", action: "sessions.revoke", summary: "Signed out their other devices and disconnected their AI apps" });
    return setUserCookie(NextResponse.json({ ok: true }), user.id, user.session_version);
  } catch (e) {
    return errorResponse(e);
  }
}
