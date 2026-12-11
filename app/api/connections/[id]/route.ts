import { NextResponse } from "next/server";
import { actorOf, logEvent } from "@/lib/server/audit";
import { errorResponse, readJson } from "@/lib/server/http";
import { getUser } from "@/lib/server/accounts";
import { getConnection, revokeConnection, setConnectionScope } from "@/lib/server/oauth";
import { requireSession, sameOrigin } from "@/lib/server/session";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

async function own(id: string) {
  const s = await requireSession({ fresh: true });
  if (s instanceof NextResponse) return s;
  if (s.kind !== "user") return NextResponse.json({ error: "Sign in with your personal account." }, { status: 400 });
  const c = await getConnection(id);
  if (!c || c.revoked_at) return NextResponse.json({ error: "Connection not found" }, { status: 404 });
  if (c.user_id !== s.user.id && !s.isAdmin) return NextResponse.json({ error: "Only its owner or an admin can change it." }, { status: 403 });
  const owner = c.user_id === s.user.id ? s.user : await getUser(c.user_id);
  return { s, c, who: owner ? owner.display_name || owner.username : "a removed account" };
}

// PATCH { scope: "read" | "write" }: change what the connection may do (applies to its next request).
export async function PATCH(req: Request, { params }: Ctx) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Bad origin" }, { status: 403 });
  const r = await own((await params).id);
  if (r instanceof NextResponse) return r;
  const { scope } = await readJson<{ scope: string }>(req);
  if (scope !== "read" && scope !== "write") return NextResponse.json({ error: "scope must be read or write" }, { status: 400 });
  try {
    await setConnectionScope(r.c.id, scope);
    await logEvent({ ...actorOf(r.s), via: "", action: "connection.scope", summary: `Set ${r.c.client_name} (for ${r.who}) to ${scope === "write" ? "read and change" : "read only"}` });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}

// DELETE: revoke the connection; the AI app has to be connected (and approved) again.
export async function DELETE(req: Request, { params }: Ctx) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Bad origin" }, { status: 403 });
  const r = await own((await params).id);
  if (r instanceof NextResponse) return r;
  try {
    await revokeConnection(r.c.id);
    await logEvent({ ...actorOf(r.s), via: "", action: "connection.revoke", summary: `Disconnected ${r.c.client_name} (for ${r.who})` });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
