import { NextResponse } from "next/server";
import { listEvents } from "@/lib/server/audit";
import { errorResponse } from "@/lib/server/http";
import { schemaStatus } from "@/lib/server/schema";
import { requireSession } from "@/lib/server/session";

export const dynamic = "force-dynamic";

// GET ?before=<id>&company=<id>: the activity log, newest first, 50 at a time.
export async function GET(req: Request) {
  const s = await requireSession();
  if (s instanceof NextResponse) return s;
  if (!(await schemaStatus()).v2) return NextResponse.json({ events: [] });
  const p = new URL(req.url).searchParams;
  try {
    const events = await listEvents({ limit: 50, before: Number(p.get("before")) || undefined, dossierId: p.get("company") ?? undefined });
    return NextResponse.json({ events });
  } catch (e) {
    return errorResponse(e);
  }
}
