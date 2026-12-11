import { NextResponse } from "next/server";
import { activeAdminCount, deleteUser, getUser, publicUser, updateUser, type AppUser } from "@/lib/server/accounts";
import { actorOf, logEvent } from "@/lib/server/audit";
import { hashPassword, tempPassword } from "@/lib/server/crypto";
import { errorResponse, readJson } from "@/lib/server/http";
import { revokeUserConnections } from "@/lib/server/oauth";
import { requireSession, sameOrigin } from "@/lib/server/session";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

// PATCH { displayName?, email?, role?, disabled?, resetPassword? }: admin edits a member.
export async function PATCH(req: Request, { params }: Ctx) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Bad origin" }, { status: 403 });
  const s = await requireSession({ admin: true, fresh: true });
  if (s instanceof NextResponse) return s;
  if (s.kind !== "user") return NextResponse.json({ error: "Set up accounts first." }, { status: 409 });
  const { id } = await params;
  const body = await readJson<{ displayName: string; email: string; role: string; disabled: boolean; resetPassword: boolean }>(req);
  try {
    const target = await getUser(id, true);
    if (!target) return NextResponse.json({ error: "Account not found" }, { status: 404 });
    const patch: Partial<AppUser> = {};
    if (typeof body.displayName === "string") patch.display_name = body.displayName.trim().slice(0, 80) || target.username;
    if (typeof body.email === "string") patch.email = body.email.trim().slice(0, 200);
    if (body.role === "admin" || body.role === "member") patch.role = body.role;
    if (typeof body.disabled === "boolean") {
      if (body.disabled && id === s.user.id) return NextResponse.json({ error: "You cannot disable your own account." }, { status: 400 });
      patch.disabled = body.disabled;
      if (body.disabled) patch.session_version = target.session_version + 1;
    }
    // Never leave the team without an active admin.
    const losesAdmin = target.role === "admin" && !target.disabled && (patch.role === "member" || patch.disabled === true);
    if (losesAdmin && (await activeAdminCount()) <= 1)
      return NextResponse.json({ error: "This is the last active admin. Make someone else admin first." }, { status: 409 });
    let password: string | undefined;
    if (body.resetPassword) {
      password = tempPassword();
      patch.password_hash = await hashPassword(password);
      patch.must_change_password = true;
      patch.session_version = target.session_version + 1;
    }
    const user = await updateUser(id, patch, patch.session_version !== undefined ? { ifSessionVersion: target.session_version } : {});
    if (!user) return NextResponse.json({ error: "The account changed meanwhile. Try again." }, { status: 409 });
    // A reset or a disable is how an admin locks someone out: their AI connections go too.
    if (password || patch.disabled === true) await revokeUserConnections(id);
    const what = [
      patch.role && patch.role !== target.role ? `role → ${patch.role}` : "",
      patch.disabled !== undefined && patch.disabled !== target.disabled ? (patch.disabled ? "disabled" : "enabled") : "",
      password ? "password reset" : "",
      patch.display_name !== undefined || patch.email !== undefined ? "details" : "",
    ].filter(Boolean).join(", ");
    await logEvent({ ...actorOf(s), via: "", action: "user.update", summary: `Updated @${user.username}${what ? `: ${what}` : ""}` });
    return NextResponse.json({ user: publicUser(user), ...(password ? { tempPassword: password } : {}) });
  } catch (e) {
    return errorResponse(e);
  }
}

// DELETE: admin removes a member. Their AI connections are revoked too. Notes they wrote stay.
export async function DELETE(req: Request, { params }: Ctx) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Bad origin" }, { status: 403 });
  const s = await requireSession({ admin: true, fresh: true });
  if (s instanceof NextResponse) return s;
  if (s.kind !== "user") return NextResponse.json({ error: "Set up accounts first." }, { status: 409 });
  const { id } = await params;
  if (id === s.user.id) return NextResponse.json({ error: "You cannot remove your own account." }, { status: 400 });
  try {
    const target = await getUser(id);
    if (!target) return NextResponse.json({ error: "Account not found" }, { status: 404 });
    if (target.role === "admin" && !target.disabled && (await activeAdminCount()) <= 1)
      return NextResponse.json({ error: "This is the last active admin." }, { status: 409 });
    await deleteUser(id);
    await revokeUserConnections(id);
    await logEvent({ ...actorOf(s), via: "", action: "user.delete", summary: `Removed @${target.username}` });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
