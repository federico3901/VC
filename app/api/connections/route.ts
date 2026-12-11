import { NextResponse } from "next/server";
import { listUsers } from "@/lib/server/accounts";
import { errorResponse } from "@/lib/server/http";
import { listConnections } from "@/lib/server/oauth";
import { schemaStatus } from "@/lib/server/schema";
import { requireSession } from "@/lib/server/session";

export const dynamic = "force-dynamic";

// GET: active AI connections. Members see their own; admins see everyone's.
export async function GET() {
  const s = await requireSession();
  if (s instanceof NextResponse) return s;
  if (s.kind !== "user" || !(await schemaStatus()).v2) return NextResponse.json({ connections: [] });
  try {
    const [list, users] = await Promise.all([listConnections(s.isAdmin ? undefined : s.user.id), listUsers()]);
    const name = new Map(users.map((u) => [u.id, u.display_name || u.username]));
    return NextResponse.json({
      connections: list.map((c) => ({
        id: c.id,
        app: c.client_name,
        scope: c.scope,
        userId: c.user_id,
        userName: name.get(c.user_id) ?? "Removed account",
        mine: c.user_id === s.user.id,
        createdAt: c.created_at,
        lastUsedAt: c.last_used_at,
      })),
    });
  } catch (e) {
    return errorResponse(e);
  }
}
