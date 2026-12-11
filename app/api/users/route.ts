import { NextResponse } from "next/server";
import { createUser, listUsers, publicUser, type Role } from "@/lib/server/accounts";
import { actorOf, logEvent } from "@/lib/server/audit";
import { tempPassword } from "@/lib/server/crypto";
import { errorResponse, readJson } from "@/lib/server/http";
import { requireSession, sameOrigin } from "@/lib/server/session";

export const dynamic = "force-dynamic";

// GET: the team. Everyone signed in can see who is on it.
export async function GET() {
  const s = await requireSession();
  if (s instanceof NextResponse) return s;
  if (s.kind !== "user") return NextResponse.json({ users: [] });
  try {
    return NextResponse.json({ users: (await listUsers()).map(publicUser) });
  } catch (e) {
    return errorResponse(e);
  }
}

// POST { username, displayName, email, role }: admin adds a member. Returns a temporary password,
// shown once, that the member changes at first sign-in.
export async function POST(req: Request) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Bad origin" }, { status: 403 });
  const s = await requireSession({ admin: true, fresh: true });
  if (s instanceof NextResponse) return s;
  if (s.kind !== "user") return NextResponse.json({ error: "Set up accounts first." }, { status: 409 });
  const body = await readJson<{ username: string; displayName: string; email: string; role: Role }>(req);
  const password = tempPassword();
  try {
    const user = await createUser({
      username: String(body.username ?? ""),
      displayName: String(body.displayName ?? ""),
      email: typeof body.email === "string" ? body.email : "",
      role: body.role === "admin" ? "admin" : "member",
      password,
      mustChange: true,
    });
    await logEvent({ ...actorOf(s), via: "", action: "user.create", summary: `Added @${user.username} (${user.role})` });
    return NextResponse.json({ user: publicUser(user), tempPassword: password });
  } catch (e) {
    return errorResponse(e);
  }
}
